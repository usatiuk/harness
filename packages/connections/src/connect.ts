import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import type { RpcConnection } from "@harness/client";
import { readGlobalSettings } from "@harness/config";
import { defaultHostTimeouts } from "@harness/protocol";
import { compareVersions } from "@harness/release";
import { createNdjsonMessageConnection } from "@harness/client/node";
import { startupProgressSchema, type StartupProgress, type ServerIdentity } from "./contracts.ts";
import { stopConnection } from "./control.ts";
import { forwardBridgeInput } from "./bridge-input.ts";
import { withServerLifecycle } from "./lifecycle.ts";
import { selectInitialServer, serverReleaseVersion } from "./selection.ts";
import {
  AuthenticationClosed,
  canonicalHome,
  connectDiscovered,
  privateRuntimeDirectory,
  readDiscovery,
  sameHome,
  type ServerDiscovery,
} from "./local.ts";

/** Execute the owner directly: its process PID is the published identity PID. */
export interface ServerLaunch {
  progress?: (event: StartupProgress) => void;
  executable: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Captured immutable payload protected by the initiating bootstrap. */
  selection?: string;
  /** Protect startup until the child confirms its own use guards or physically closes. */
  retainUse?: () => { close(): void };
}
export interface HostConnection {
  connection: RpcConnection;
  identity: ServerIdentity;
  socket: Socket;
  close(): void;
}

async function attachDiscovered(
  home: string,
  discovery: ServerDiscovery,
  signal?: AbortSignal,
): Promise<HostConnection> {
  const { socket, identity } = await connectDiscovered(home, discovery, signal);
  const connection = createNdjsonMessageConnection(socket, socket);
  return {
    identity,
    socket,
    connection,
    close: () => {
      connection.dispose();
      socket.destroy();
    },
  };
}

export async function attachLocalServer(
  requestedHome: string,
  signal?: AbortSignal,
): Promise<HostConnection> {
  signal?.throwIfAborted();
  const home = await canonicalHome(requestedHome);
  const discovery = await readDiscovery(home);
  if (discovery === null) throw new Error("Server discovery is unavailable; reconnect explicitly");
  return attachDiscovered(home, discovery, signal);
}

const unavailable = (error: unknown): boolean =>
  ["ECONNREFUSED", "ENOENT", "ECONNRESET"].includes((error as NodeJS.ErrnoException).code ?? "");

/** A reset is not proof of retirement: reattach before deciding whether to upgrade. */
async function existingOwner(home: string, signal?: AbortSignal): Promise<HostConnection | null> {
  for (let retry = true; ; retry = false) {
    const discovery = await readDiscovery(home);
    if (!discovery) return null;
    try {
      return await attachDiscovered(home, discovery, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNRESET" && retry) continue;
      if (code === "ECONNREFUSED" || code === "ENOENT") return null;
      // The retiring owner withdraws discovery before closing pending peers.
      // A live owner can also reject admission (capacity, invalid token).
      if (error instanceof AuthenticationClosed && !(await readDiscovery(home))) return null;
      throw error;
    }
  }
}

/** SQLite arbitrates ownership; only its classified contention exit permits another attempt. */
export async function ensureLocalServer(
  requestedHome: string,
  launch: ServerLaunch,
  signal?: AbortSignal,
): Promise<HostConnection> {
  const settings = await readGlobalSettings(requestedHome);
  const seconds = (settings.timeouts ?? defaultHostTimeouts).hostStartupSeconds;
  return withServerLifecycle(
    requestedHome,
    (home) => ensureOwnedServer(home, launch, seconds, signal),
    signal,
    seconds * 1000,
  );
}

async function ensureOwnedServer(
  home: string,
  launch: ServerLaunch,
  seconds: number,
  signal?: AbortSignal,
): Promise<HostConnection> {
  signal?.throwIfAborted();
  const directory = await privateRuntimeDirectory(home);
  const existing = await existingOwner(home, signal);
  if (existing) {
    const incoming =
      launch.selection === undefined ? undefined : serverReleaseVersion(launch.selection);
    if (incoming === undefined || compareVersions(existing.identity.productVersion, incoming) >= 0)
      return existing;
    try {
      await stopConnection(existing.connection, existing.identity, signal, true);
      signal?.throwIfAborted();
    } finally {
      existing.close();
    }
  }
  if (launch.selection !== undefined) await selectInitialServer(home, launch.selection);
  let exited: number | null | undefined;
  let childError: Error | undefined;
  let candidate: { child: ChildProcess; closed: Promise<void> } | undefined;
  let attempts = 0;
  let logStart = 0;
  const startupFailure = async (message: string): Promise<Error> => {
    const path = join(directory, "startup.log");
    const log = await open(path, "r");
    try {
      const { size } = await log.stat();
      const start = Math.max(logStart, size - 8192);
      const buffer = Buffer.alloc(Math.max(0, size - start));
      const { bytesRead } = await log.read(buffer, 0, buffer.length, start);
      const diagnostics = buffer.subarray(0, bytesRead).toString("utf8").trim();
      return new Error(`${message}; see ${path}${diagnostics ? `\n${diagnostics}` : ""}`);
    } finally {
      await log.close();
    }
  };
  const start = async () => {
    signal?.throwIfAborted();
    const log = await open(join(directory, "startup.log"), "a", 0o600);
    exited = undefined;
    attempts++;
    try {
      logStart = (await log.stat()).size;
      signal?.throwIfAborted();
      const usage = launch.retainUse?.();
      let child: ChildProcess;
      try {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...launch.env,
          HARNESS_HOME: home,
          HARNESS_STARTUP_PROGRESS: launch.progress ? (usage ? "managed" : "source") : undefined,
          HARNESS_SERVER_SELECTION: launch.selection,
        };
        // Quiet MXC pipe reads occupy Windows libuv workers (microsoft/mxc#1709).
        if (
          process.platform === "win32" &&
          !Object.entries(env).some(
            ([key, value]) => key.toUpperCase() === "UV_THREADPOOL_SIZE" && value !== undefined,
          )
        )
          env.UV_THREADPOOL_SIZE = "32";
        child = spawn(launch.executable, launch.args, {
          env,
          stdio:
            usage === undefined && !launch.progress
              ? ["ignore", log.fd, log.fd]
              : ["ignore", log.fd, log.fd, "ipc"],
          detached: true,
          windowsHide: true,
        });
      } catch (error) {
        usage?.close();
        throw error;
      }
      candidate = {
        child,
        closed: new Promise<void>((resolve) =>
          child.once("close", () => {
            usage?.close();
            resolve();
          }),
        ),
      };
      if (launch.progress) {
        child.on("message", (message: unknown) => {
          const result = startupProgressSchema.safeParse(message);
          if (result.success && !signal?.aborted) launch.progress?.(result.data);
        });
        if (!usage) child.channel?.unref();
      }
      if (usage !== undefined) {
        // Before the cache handoff this is only our candidate: it cannot
        // have opened SQLite or admitted other clients. Keep the borrowed
        // lease until it exits; never kill a shared owner on cancellation.
        const cancel = () => child.kill("SIGKILL");
        const expiry = setTimeout(cancel, 20_000);
        signal?.addEventListener("abort", cancel, { once: true });
        const finishHandoff = () => {
          clearTimeout(expiry);
          signal?.removeEventListener("abort", cancel);
        };
        const held = (message: unknown) => {
          if (child.killed) return;
          if (JSON.stringify(message) !== '{"type":"cache-use-held"}') {
            childError = new Error("Invalid server cache-use handoff");
            child.kill("SIGKILL");
            return;
          }
          child.off("message", held);
          finishHandoff();
          usage.close();
          child.send({ type: "cache-use-accepted" }, (error: Error | null) => {
            child.channel?.unref();
            if (error) {
              childError = error;
              child.kill("SIGKILL");
            }
          });
        };
        child.on("message", held);
        child.once("close", finishHandoff);
      }
      child.once("error", (error) => {
        childError = error;
      });
      child.once("exit", (code) => {
        exited = code;
      });
      child.unref();
    } finally {
      await log.close();
    }
  };
  const deadline = Date.now() + seconds * 1000;
  await start();
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (childError !== undefined) throw childError;
    if (exited !== undefined && exited !== 76)
      throw await startupFailure(`Server startup failed (exit ${String(exited)})`);
    const discovery = await readDiscovery(home);
    if (discovery !== null) {
      try {
        const host = await attachDiscovered(home, discovery, signal);
        try {
          signal?.throwIfAborted();
          if (candidate !== undefined && candidate.child.pid !== host.identity.pid) {
            // Successful owner selection supersedes our own pending launch. Join
            // it before returning, so it cannot claim SQLite after that owner stops.
            if (exited === undefined) candidate.child.kill("SIGKILL");
            if (childError !== undefined)
              throw new Error("Failed to retire superseded Local startup candidate", {
                cause: childError,
              });
            const completed = new AbortController();
            try {
              await Promise.race([
                candidate.closed,
                delay(20_000, undefined, {
                  signal:
                    signal === undefined
                      ? completed.signal
                      : AbortSignal.any([signal, completed.signal]),
                  ref: false,
                }).then(() => {
                  throw new Error(
                    "Superseded Local startup candidate did not exit within startup window",
                  );
                }),
              ]);
            } finally {
              completed.abort();
            }
            if (childError !== undefined)
              throw new Error("Failed to retire superseded Local startup candidate", {
                cause: childError,
              });
          }
          signal?.throwIfAborted();
          return host;
        } catch (error) {
          host.close();
          throw error;
        }
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
    // Discovery retires before SQLite is released. Back off while the old
    // owner drains. Don't repeatedly launch processes throughout a potentially
    // long host startup window when an unrelated owner holds the database.
    if (exited === 76) {
      if (attempts === 8) throw await startupFailure("Server database is still in use");
      const backoff = 50 * 2 ** (attempts - 1);
      await delay(randomInt(backoff, backoff * 2), undefined, { signal });
      if (Date.now() >= deadline) break;
      await start();
    }
    await delay(50, undefined, { signal });
  }
  throw await startupFailure(
    `Host startup timed out after ${seconds} seconds. Adjust timeouts.hostStartupSeconds in ${join(home, "settings.json")}`,
  );
}

/** A bridge has no execution ownership. EOF only closes its authenticated socket. */
export async function runLocalBridge(
  home: string,
  launch?: ServerLaunch,
  onConnected?: () => void,
): Promise<void> {
  const attempt = new AbortController();
  let host: HostConnection | undefined;
  let inputEnded = false;
  // Start observing EOF before readiness. A tiny high-water mark holds early
  // protocol input behind the existing bounded writer queue until attachment.
  const input = new PassThrough({ highWaterMark: 1 });
  const disposeInput = forwardBridgeInput(
    input,
    () => {
      inputEnded = true;
      attempt.abort();
      host?.close();
    },
    (error) => {
      attempt.abort(error);
      host?.socket.destroy(error);
    },
  );
  if (process.stdin.readableEnded) {
    inputEnded = true;
    attempt.abort();
  }
  try {
    host = launch
      ? await ensureLocalServer(home, launch, attempt.signal)
      : await attachLocalServer(home, attempt.signal);
    attempt.signal.throwIfAborted();
    onConnected?.();
    const socket = host.socket;
    socket.pipe(process.stdout);
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", failed);
      process.stdout.once("error", failed);
      socket.once("close", () => resolve());
      // EOF abandons unacknowledged transport delivery; accepted work belongs to
      // the server. Never wait for a frozen owner to flush or acknowledge bytes.
      input.pipe(socket);
    });
  } catch (error) {
    if (!inputEnded) throw error;
  } finally {
    disposeInput();
    input.destroy();
    host?.socket.unpipe(process.stdout);
    host?.close();
  }
}

/** Use an independent control connection, so an initialized GUI/TUI peer is untouched. */
export function stopServer(identity: ServerIdentity, signal?: AbortSignal): Promise<void> {
  return withServerLifecycle(
    identity.home,
    async (home) => {
      if (!sameHome(identity.home, home)) throw new Error("Server belongs to another Harness home");
      const discovery = await readDiscovery(home);
      if (discovery === null)
        throw new Error("Server discovery is unavailable; shutdown outcome is unknown");
      if (discovery.instanceId !== identity.instanceId || discovery.serverId !== identity.serverId)
        throw new Error("Server instance changed; reconnect before stopping it");
      const host = await attachDiscovered(home, discovery, signal);
      try {
        await stopConnection(host.connection, identity, signal);
      } finally {
        host.close();
      }
    },
    signal,
  );
}
