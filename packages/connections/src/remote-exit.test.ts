import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { HarnessClient } from "@harness/client";
import { createNdjsonMessageConnection } from "@harness/client/node";
import { serverInfoRequest } from "./contracts.ts";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ensureLocalServer, stopServer } from "./connect.ts";
import { canonicalHome, readDiscovery } from "./local.ts";
import { stopRemoteServer } from "./commands.ts";
import { shellQuote } from "./remote.ts";

// Substitute SSH execution only: run the actual generated remote command, source
// bridge, authentication and management RPC against an isolated execution account.
it.skipIf(process.platform === "win32")(
  "remote desktop forwards readiness and last bridge exit shuts down the owner without a control",
  async () => {
    const root = join(tmpdir(), `harness-remote-exit-${randomUUID()}`);
    const home = await canonicalHome(join(root, "home"));
    const bin = join(root, "bin");
    const directory = join(root, "cached-server");
    await mkdir(bin, { recursive: true });
    await mkdir(directory);
    const q = shellQuote;
    await writeFile(join(bin, "ssh"), '#!/bin/sh\nfor last do :; done\nexec sh -c "$last"\n');
    await chmod(join(bin, "ssh"), 0o700);
    await writeFile(
      join(directory, "harness-bootstrap"),
      `#!/bin/sh
set -eu
test "$1" = --run-cached-server
test "$2" = cached-server
exec ${q(process.execPath)} --conditions=development --import=tsx ${q(resolve("packages/server/src/bin.ts"))} "$3"
`,
    );
    await chmod(join(directory, "harness-bootstrap"), 0o700);
    const env = {
      ...process.env,
      HOME: root,
      SHELL: "/bin/bash",
      HARNESS_SERVER_SELECTION: undefined,
      HARNESS_HOME: home,
      PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    };
    const host = {
      kind: "ssh",
      id: "alias",
      label: "Alias",
      destination: "isolated-fixture",
    } as const;
    const runtime = {
      node: process.execPath,
      home,
      directory,
      buildId: "a".repeat(64),
      transferred: false,
    };
    const launch = {
      executable: process.execPath,
      args: [
        "--conditions=development",
        "--import=tsx",
        resolve("packages/server/src/bin.ts"),
        "--background",
      ],
      env,
    };
    let owner: Awaited<ReturnType<typeof ensureLocalServer>> | undefined;
    try {
      owner = await ensureLocalServer(home, launch);
      const identity = owner.identity;
      const bridge = spawn(
        process.execPath,
        [
          "--conditions=development",
          "--import=tsx",
          resolve("packages/server/src/bin.ts"),
          "--host-bridge",
          JSON.stringify({ host, runtime }),
        ],
        { env, stdio: "pipe" },
      );
      const bridgeClosed = once(bridge, "close");
      let diagnostics = "";
      bridge.stderr.on("data", (chunk: Buffer) => (diagnostics += chunk.toString()));
      const client = new HarnessClient({
        connection: createNdjsonMessageConnection(bridge.stdout, bridge.stdin),
        client: { name: "desktop-forwarding", version: "1" },
      });
      try {
        await client.start();
        owner.close();
        owner = undefined;
        // A stale explicit Stop cannot interrupt the active bridge.
        await expect(
          stopRemoteServer(host, runtime, { ...identity, instanceId: randomUUID() }, { env }),
        ).rejects.toThrow("Server instance changed");
        expect(await client.peer.request(serverInfoRequest, {})).toEqual(identity);
      } finally {
        bridge.stdin.end();
        await bridgeClosed;
        client.closeConnection();
      }
      expect(JSON.parse(diagnostics)).toEqual({ type: "ownerReady" });
      await expect.poll(() => readDiscovery(home), { timeout: 10_000 }).toBeNull();
      // Even a missing owner must not be restarted by explicit Stop.
      await expect(stopRemoteServer(host, runtime, identity, { env })).rejects.toThrow();
      expect(await readDiscovery(home)).toBeNull();
    } finally {
      const discovery = await readDiscovery(home);
      if (discovery) await stopServer(discovery);
      owner?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
