import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessClient, createInProcessMessageConnectionPair } from "@harness/client";
import { initializeUserShellEnvironment } from "@harness/execution";
import { nativeSandboxAvailable, sandboxWorkspaceRequest } from "@harness/sandbox";
import { SqliteStore } from "@harness/store-sqlite";
import * as devcontainer from "../../sandbox/src/devcontainer.ts";
import { DockerGuardian } from "../../sandbox/src/docker-guardian.ts";
import { buildServerComposition, buildServerHarness } from "./index.ts";
import { appSettingsRequest } from "./client-protocol.ts";

vi.mock("@harness/execution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@harness/execution")>()),
  initializeUserShellEnvironment: vi.fn(async () => {}),
}));
vi.mock("@microsoft/mxc-sdk/v1", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@microsoft/mxc-sdk/v1")>()),
  getPlatformSupport: () => ({
    availableMethods: process.env["OWNER_ENV_READY"] === "yes" ? ["bubblewrap"] : [],
  }),
  run: async () => ({ exitCode: 0, timedOut: false }),
}));

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-owner-environment-")));
  roots.push(root);
  const home = join(root, ".harness");
  await mkdir(home, { mode: 0o700 });
  vi.stubEnv("HARNESS_HOME", home);
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY"])
    vi.stubEnv(key, "");
  return { root, home };
}

it.skipIf(process.platform !== "linux")(
  "selects the native default from the initialized owner environment, not the GUI launch PATH",
  async () => {
    const { root } = await fixture();
    const bin = join(root, "bin");
    await mkdir(bin);
    vi.stubEnv("PATH", "");
    vi.stubEnv("OWNER_ENV_READY", "no");
    expect(await nativeSandboxAvailable()).toBe(false);
    vi.mocked(initializeUserShellEnvironment).mockImplementationOnce(async () => {
      process.env["PATH"] = bin;
      process.env["OWNER_ENV_READY"] = "yes";
    });
    const pair = createInProcessMessageConnectionPair();
    const harness = await buildServerHarness(pair.right);
    const client = new HarnessClient({
      connection: pair.left,
      client: { name: "probe-test", version: "1" },
    });
    try {
      await client.start();
      expect((await client.peer.request(appSettingsRequest, {})).settings.sandbox).toBe("native");
      expect((await client.create({})).config.plugins?.["sandbox"]).toMatchObject({
        backend: "native",
      });
    } finally {
      client.closeConnection();
      await harness.close();
    }
  },
);

it("keeps the original resolved home when startup changes HOME without an explicit HARNESS_HOME", async () => {
  const { root, home } = await fixture();
  const other = join(root, "different-home");
  await mkdir(join(other, ".harness"), { recursive: true });
  await writeFile(
    join(home, "settings.json"),
    JSON.stringify({ version: 1, instructions: "ORIGINAL SETTINGS" }),
  );
  await writeFile(
    join(other, ".harness", "settings.json"),
    JSON.stringify({ version: 1, instructions: "WRONG SETTINGS" }),
  );
  vi.stubEnv("HOME", root);
  // Node's native home comes from USERPROFILE on Windows, not HOME.
  if (process.platform === "win32") vi.stubEnv("USERPROFILE", root);
  expect(homedir()).toBe(root);
  vi.stubEnv("HARNESS_HOME", undefined);
  vi.mocked(initializeUserShellEnvironment).mockImplementationOnce(async () => {
    process.env["HOME"] = other;
    if (process.platform === "win32") process.env["USERPROFILE"] = other;
  });
  const pair = createInProcessMessageConnectionPair();
  const harness = await buildServerHarness(pair.right);
  const client = new HarnessClient({
    connection: pair.left,
    client: { name: "home-test", version: "1" },
  });
  try {
    expect(homedir()).toBe(other);
    await client.start();
    const settings = await client.peer.request(appSettingsRequest, {});
    expect(settings.home).toBe(home);
    expect((await client.create({})).config.instructions).toBe("ORIGINAL SETTINGS");
  } finally {
    client.closeConnection();
    await harness.close();
  }
});

it("releases database ownership when environment initialization fails before sandbox construction", async () => {
  const { home } = await fixture();
  vi.mocked(initializeUserShellEnvironment).mockRejectedValueOnce(
    new Error("startup fixture failed"),
  );
  await expect(buildServerComposition()).rejects.toThrow("startup fixture failed");
  const reopened = new SqliteStore(join(home, "store.db"), undefined, undefined, {
    exclusive: true,
  });
  reopened.close();
});

it("cancels a detached peer's pending Docker start on server shutdown and releases SQLite", async () => {
  const { root, home } = await fixture();
  vi.spyOn(DockerGuardian.prototype, "ensure").mockResolvedValue();
  const stop = vi.spyOn(devcontainer, "stopSandbox").mockResolvedValue(0);
  let started!: (signal: AbortSignal) => void;
  const provisioning = new Promise<AbortSignal>((resolve) => (started = resolve));
  let rejectStart!: (error: Error) => void;
  vi.spyOn(devcontainer, "provisionDevcontainer").mockImplementation(
    (_, { signal }) =>
      new Promise((_, reject) => {
        rejectStart = reject;
        signal!.addEventListener("abort", () => reject(new Error("devcontainer up aborted")));
        started(signal!);
      }),
  );
  const pair = createInProcessMessageConnectionPair();
  const harness = await buildServerHarness(pair.right);
  const client = new HarnessClient({
    connection: pair.left,
    client: { name: "sandbox-test", version: "1" },
  });
  try {
    await client.start();
    const detached = new Promise<void>((resolve) => pair.right.onClose(() => resolve()));
    const request = client.peer.request(sandboxWorkspaceRequest, { path: root, action: "start" });
    const rejected = expect(request).rejects.toThrow();
    const signal = await provisioning;
    client.closeConnection();
    await Promise.all([detached, rejected]);
    expect(signal.aborted).toBe(false);
    const closing = harness.close();
    expect(signal.aborted).toBe(true);
    await closing;
    expect(stop).toHaveBeenCalledOnce();
    const reopened = new SqliteStore(join(home, "store.db"), undefined, undefined, {
      exclusive: true,
    });
    reopened.close();
  } finally {
    rejectStart?.(new Error("test cleanup"));
    await harness.close();
  }
});
