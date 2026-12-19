import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ApprovalClient, APPROVAL_CLIENT_CONTRACT_VERSION } from "@harness/approval";
import { HarnessClient } from "@harness/client";
import { attachLocalServer, stopServer } from "@harness/connections/node";
import { canonicalHome, readDiscovery } from "@harness/connections/local";
import { serverInfoRequest } from "@harness/connections";
import { textOf } from "@harness/protocol";
import { appSettingsUpdateRequest } from "./client-protocol.ts";
import { runBackgroundServer } from "./background.ts";

afterEach(() => vi.unstubAllEnvs());

async function fixture(existingHome?: string) {
  const home =
    existingHome ?? (await canonicalHome(join(tmpdir(), `harness-lifetime-${randomUUID()}`)));
  vi.stubEnv("HARNESS_HOME", home);
  vi.stubEnv("HARNESS_SERVER_SELECTION", undefined);
  if (process.platform !== "win32") {
    vi.stubEnv("HOME", home);
    vi.stubEnv("SHELL", "/bin/bash");
  }
  let published!: () => void;
  const ready = new Promise<void>((resolve) => (published = resolve));
  const running = runBackgroundServer(published);
  const peers: Awaited<ReturnType<typeof attachLocalServer>>[] = [];
  onTestFinished(async () => {
    const owner = await readDiscovery(home);
    if (owner) await stopServer(owner);
    for (const peer of peers) peer.close();
    await running.catch(() => undefined); // Tests assert the shutdown outcome.
    if (!existingHome) await rm(home, { recursive: true, force: true });
  });
  await Promise.race([ready, running]);
  const connect = async () => {
    const peer = await attachLocalServer(home);
    peers.push(peer);
    const client = new HarnessClient({
      connection: peer.connection,
      client: { name: "lifetime", version: "1" },
      plugins: [{ id: "approval", version: APPROVAL_CLIENT_CONTRACT_VERSION }],
    });
    await client.start();
    return { client, ...peer };
  };
  return { home, connect, running };
}

it("applies the current host setting at each last disconnect, even with pending authentication", async () => {
  const { home, connect, running } = await fixture();
  const first = await connect();
  await first.client.peer.request(appSettingsUpdateRequest, { keepServerRunning: true });
  first.close();
  const second = await connect();
  expect(second.identity).toEqual(first.identity);
  const other = await connect();
  await second.client.peer.request(appSettingsUpdateRequest, { keepServerRunning: false });
  second.close();
  expect(await other.client.peer.request(serverInfoRequest, {})).toEqual(first.identity);
  const discovery = await readDiscovery(home);
  const pending = createConnection(discovery!.endpoint.path);
  await once(pending, "connect");
  const closed = once(pending, "close");
  other.close();
  await running;
  await closed;
  expect(await readDiscovery(home)).toBeNull();
});

it("explicit Stop overrides keep-alive", async () => {
  const { connect, running } = await fixture();
  const peer = await connect();
  await peer.client.peer.request(appSettingsUpdateRequest, { keepServerRunning: true });
  await stopServer(peer.identity);
  await running;
  expect(peer.client.peer.ready).toBe(false);
});

it("reports an unreadable lifetime policy and still releases the owner", async () => {
  const { home, connect, running } = await fixture();
  const peer = await connect();
  await writeFile(join(home, "settings.json"), "{");
  peer.close();
  await expect(running).rejects.toThrow(/settings/);
  expect(await readDiscovery(home)).toBeNull();
});

it("interrupts a turn waiting on approval and saves queued input on last disconnect", async () => {
  const { home, connect, running } = await fixture();
  const peer = await connect();
  const { client } = peer;
  const cwd = join(home, "workspace");
  await mkdir(join(cwd, ".harness"), { recursive: true });
  const conversation = await client.create({
    cwd,
    overrides: {
      model: { provider: "demo", model: "demo-1" },
      plugins: { sandbox: { backend: "none" } },
    },
  });
  await client.attach(conversation.id);
  const approvals = new ApprovalClient(client);
  const pending = new Promise<void>((resolve) =>
    approvals.subscribe(conversation.id, (event) => {
      if (event.type === "created") resolve();
    }),
  );
  await client.deliver(conversation.id, "wait for approval", "send");
  await pending;
  await client.deliver(conversation.id, "saved while waiting", "queue");
  peer.close();
  await running;

  const reopened = await fixture(home);
  const fresh = await reopened.connect();
  await fresh.client.attach(conversation.id);
  const { entries } = await fresh.client.history({ conversationId: conversation.id });
  const messages = entries.flatMap((entry) =>
    entry.kind === "item" && entry.item.type === "message" && entry.item.role === "user"
      ? [textOf(entry.item.content)]
      : [],
  );
  // History walks the immutable head newest first.
  expect(messages).toEqual(["saved while waiting", "wait for approval"]);
  fresh.close();
  await reopened.running;
});
