import { z } from "zod";
import { HarnessRpcHost } from "@harness/service";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  conversationAttachRequest,
  conversationDeliverRequest,
  conversationEventNotification,
  isKernelEvent,
  REQUEST_CANCELLED_ERROR_CODE,
  type ConversationId,
  type PluginEntry,
  type ModelProvider,
  type ModelRequest,
  type ToolMiddlewareContext,
  type WireConversationEvent,
  TransientModelFailure,
} from "@harness/protocol";
import { modelRetryPlugin } from "@harness/model-retry";
import {
  HarnessClient,
  HarnessDomainClient,
  createInProcessMessageConnectionPair,
} from "@harness/client";
import { InMemoryStore } from "@harness/store";
import {
  unusedCodeEvaluator,
  FakeProvider,
  GateProvider,
  GateTool,
  fakeCompaction,
  toolStep,
  counterIdGenerator,
  fixedClock,
  textStep,
} from "@harness/testkit";
import { HarnessService } from "./service.ts";
import { HarnessRpcSession } from "./rpc-session.ts";

const fixtures: Array<{ host: HarnessRpcHost; session: HarnessRpcSession }> = [];
const expectedCleanupFailures = new Set<HarnessRpcHost>();
afterEach(async () => {
  try {
    for (const { host, session } of fixtures.splice(0)) {
      await session.shutdown();
      try {
        await host.shutdown();
      } catch (error) {
        if (!expectedCleanupFailures.delete(host)) throw error;
      }
    }
  } finally {
    vi.restoreAllMocks();
  }
});

const createHarness = (
  steps: ConstructorParameters<typeof FakeProvider>[0] | ModelProvider = [textStep("done")],
  plugins: PluginEntry[] = [],
  onError?: (error: unknown, method?: string) => void,
) => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [
      { id: "fake", providers: () => [Array.isArray(steps) ? new FakeProvider(steps) : steps] },
      ...plugins,
    ],
  });
  const host = new HarnessRpcHost(service);
  const { session, client } = createObserver(host, onError);
  fixtures.push({ host, session });
  return { store, service, host, session, client };
};

function createObserver(host: HarnessRpcHost, onError?: (error: unknown, method?: string) => void) {
  const connections = createInProcessMessageConnectionPair();
  const session = new HarnessRpcSession({
    connection: connections.right,
    host,
    server: { name: "harness", version: "0.0.0" },
    ...(onError ? { onError } : {}),
  });
  const client = new HarnessClient({
    connection: connections.left,
    client: { name: "test", version: "1" },
  });
  session.start();
  return { session, client };
}

const createConversation = (client: HarnessClient) =>
  client.create({
    overrides: {
      instructions: "be helpful",
      model: { provider: "fake", model: "fake-1" },
    },
  });

async function expectCompletedExchange(
  client: HarnessClient,
  conversationId: string,
  user: string,
  reply: string,
) {
  const { entries } = await client.history({ conversationId });
  expect(
    entries.flatMap((entry) =>
      entry.kind === "item" && entry.item.type === "message" ? [entry.item] : [],
    ),
  ).toMatchObject([
    { role: "assistant", content: [{ type: "text", text: reply }] },
    { role: "user", content: [{ type: "text", text: user }] },
    { role: "system" },
  ]);
}

function latch() {
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (open = resolve));
  return { open, reached };
}

describe("HarnessRpcSession", () => {
  it("does not admit a delivery cancelled over RPC while interrupting workspace preparation", async () => {
    const preparing = latch(),
      interrupted = latch(),
      cleaned = latch();
    let hold = false;
    const { client, service, store } = createHarness(
      [],
      [
        {
          id: "workspace",
          services: () => [
            {
              key: "execution",
              for: () => ({
                async prepare(signal: AbortSignal) {
                  if (!hold) return;
                  signal.addEventListener("abort", interrupted.open, { once: true });
                  preparing.open();
                  await cleaned.reached;
                },
              }),
            },
          ],
        },
      ],
    );
    await client.start();
    const { id } = await createConversation(client);
    await client.attach(id);
    hold = true;
    const preparation = service.prepare(id as ConversationId);
    const cancel = new AbortController();
    await preparing.reached;
    const request = client.peer.request(
      conversationDeliverRequest,
      {
        conversationId: id,
        text: "Cancelled before admission",
        images: [],
        intent: "interrupt",
      },
      { signal: cancel.signal },
    );
    await interrupted.reached;
    cancel.abort();
    try {
      // A round trip on this connection drains the preceding cancellation notification.
      await client.get(id);
    } finally {
      cleaned.open();
    }
    await preparation;
    await expect(request).rejects.toMatchObject({ code: REQUEST_CANCELLED_ERROR_CODE });
    await service.whenIdle(id as ConversationId);
    expect(await store.listActiveItems(id as ConversationId)).toEqual([]);
    expect(await store.getLatestTurn(id as ConversationId)).toBeUndefined();
  });

  it("acknowledges an admitted RPC delivery even if forced close cancels its caller before response", async () => {
    const model = new GateProvider("Working");
    const { client, service, host } = createHarness(model);
    await client.start();
    const { id } = await createConversation(client);
    await client.attach(id);
    await client.deliver(id, "Start", "send");
    await model.started;
    const closing = new Promise<void>((resolve, reject) => {
      const off = service.subscribe(id as ConversationId, (event) => {
        if (
          !isKernelEvent(event) ||
          event.type !== "inbox" ||
          !event.pending.some((input) => input.text === "Accepted")
        )
          return;
        off();
        queueMicrotask(
          () => void host.deactivate(id as ConversationId, true).then(() => resolve(), reject),
        );
      });
    });
    await expect(client.deliver(id, "Accepted", "queue")).resolves.toBeNull();
    await closing;
    await client.attach(id);
    expect(
      (await client.history({ conversationId: id })).entries.flatMap((entry) =>
        entry.kind === "item" &&
        entry.item.type === "message" &&
        entry.item.role === "user" &&
        entry.item.content.some((block) => block.type === "text" && block.text === "Accepted")
          ? [entry.item]
          : [],
      ),
    ).toMatchObject([{ turnId: null }]);
  });
  it("attaches closed history without starting its runtime again", async () => {
    const { client, service } = createHarness();
    await client.start();
    const root = await createConversation(client);
    await client.attach(root.id);
    await client.deliver(root.id, "keep this history", "send");
    await service.whenIdle(root.id as ConversationId);
    await service.closeThread(root.id as ConversationId);
    const snapshot = await client.attach(root.id);
    expect(snapshot.members.find((member) => member.conversation.id === root.id)?.live.status).toBe(
      "idle",
    );
    expect(service.conversationTreeState(root.id as ConversationId)).toEqual([]);
    expect((await client.history({ conversationId: root.id })).entries.length).toBeGreaterThan(0);
    await expect(client.deliver(root.id, "do not restart", "send")).rejects.toThrow(/closed/i);
  });

  it("carries plugin origin through pending attachment, live events and history without changing content", async () => {
    const gate = new GateTool();
    let deliver!: ToolMiddlewareContext["deliver"];
    const requests: ModelRequest[] = [];
    const fake = new FakeProvider([toolStep("call", "gate", {}), textStep("done")]);
    const { client, service } = createHarness(
      {
        provider: fake.provider,
        capabilities: () => fake.capabilities(),
        listModels: () => fake.listModels(),
        validateConfig: () => {},
        stream: (request) => {
          requests.push(request);
          return fake.stream();
        },
      },
      [
        {
          id: "activity",
          tools: () => [gate],
          toolMiddleware: () => [
            {
              id: "capture-delivery",
              wrap: (call, context, next) => {
                deliver = (content) => context.deliver(content);
                return next(call);
              },
            },
          ],
        },
      ],
    );
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    const observed: WireConversationEvent[] = [];
    client.subscribe((event) => {
      if (event.type === "conversation") observed.push(event.event);
    });
    await client.deliver(conversation.id, "go", "send");
    await gate.started;
    const content = [{ type: "text" as const, text: "Background result" }];
    deliver(content);
    const source = { kind: "plugin", pluginId: "gate" };
    const attachment = await client.attach(conversation.id);
    expect(attachment.members[0]?.live.pendingInput).toEqual([
      { intent: "steer", text: "Background result", source },
    ]);
    gate.release();
    await service.whenIdle(conversation.id as ConversationId);
    const history = await client.history({ conversationId: conversation.id });
    const background = history.entries.find(
      (entry) =>
        entry.kind === "item" &&
        entry.item.type === "message" &&
        entry.item.role === "user" &&
        entry.item.source?.kind === "plugin",
    );
    expect(background).toMatchObject({
      kind: "item",
      item: { type: "message", role: "user", source, content },
    });
    expect(
      observed.find((event) => event.type === "input.changed" && event.pending.length > 0),
    ).toEqual({
      type: "input.changed",
      pending: [{ intent: "steer", text: "Background result", source }],
    });
    expect(
      observed.find(
        (event) =>
          event.type === "item.appended" &&
          event.item.type === "message" &&
          event.item.role === "user" &&
          event.item.source?.kind === "plugin",
      ),
    ).toMatchObject({ item: { source, content } });
    const modelInput = requests[1]!.items
      .map(({ item }) => item)
      .find(
        (item) => item.type === "message" && item.role === "user" && item.source?.kind === "plugin",
      );
    expect(modelInput).toMatchObject({ type: "message", role: "user", content });
  });

  it("streams scheduled model retries to the client for conversation turns", async () => {
    let calls = 0;
    const usage = { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 0 };
    const fake = new FakeProvider([textStep("recovered", undefined, usage)]);
    const { client, service } = createHarness(
      {
        provider: fake.provider,
        capabilities: () => fake.capabilities(),
        listModels: () => [
          { provider: fake.provider, model: "fake-1", pricing: { input: 1, output: 2 } },
        ],
        validateConfig: () => {},
        stream: () => {
          if (calls++ === 0)
            // Fails before yielding anything; a throw-only generator trips `require-yield`.
            return {
              [Symbol.asyncIterator]: () => ({
                next: () =>
                  Promise.reject(new TransientModelFailure("rate_limit", { retryAfterMs: 5 })),
              }),
            };
          return fake.stream();
        },
      },
      [modelRetryPlugin],
    );
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    const observed: WireConversationEvent[] = [];
    const settled = new Promise<void>((resolve) => {
      client.subscribe((event) => {
        if (event.type !== "conversation") return;
        observed.push(event.event);
        if (event.event.type === "turn.changed" && event.event.status !== "running") resolve();
      });
    });
    await client.deliver(conversation.id, "go", "send");
    await service.whenIdle(conversation.id as ConversationId);
    await settled;
    expect(calls).toBe(2);
    expect(observed.filter((event) => event.type === "model.retry")).toMatchObject([
      { purpose: "agent", attempt: 2, maxAttempts: 5, reason: "rate_limit" },
    ]);
    expect(observed.filter((event) => event.type === "usage.changed").at(-1)).toMatchObject({
      summary: {
        usage,
        cost: 0.0011,
        incomplete: true,
        costIncomplete: true,
        agentContext: { usage },
        lastTurn: { usage, cost: 0.0011, incomplete: true, costIncomplete: true },
      },
    });
  });

  it.each(["compaction", "title", "auto-approval", "plugin"])(
    "projects retries for %s through the actual RPC audience boundary",
    async (purpose) => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      let calls = 0;
      const fake = new FakeProvider([textStep("auxiliary result"), textStep("agent result")]);
      const { client, service } = createHarness(
        {
          provider: fake.provider,
          capabilities: () => fake.capabilities(),
          listModels: () => fake.listModels(),
          validateConfig: () => {},
          async *stream() {
            if (++calls === 1) throw new TransientModelFailure("overloaded");
            yield* fake.stream();
          },
        },
        [
          modelRetryPlugin,
          {
            id: "auxiliary-invocation",
            services: () => [
              {
                key: "auxiliary-invocation",
                for: () => null,
                async onInput(_service, context) {
                  await context.model(context.signal).invoke({ items: [] }, { purpose });
                },
              },
            ],
          },
        ],
      );
      await client.start();
      const conversation = await createConversation(client);
      await client.attach(conversation.id);
      const observed: WireConversationEvent[] = [];
      const settled = new Promise<void>((resolve) => {
        client.subscribe((event) => {
          if (event.type !== "conversation") return;
          observed.push(event.event);
          if (event.event.type === "turn.changed" && event.event.status !== "running") resolve();
        });
      });
      await client.deliver(conversation.id, "go", "send");
      await service.whenIdle(conversation.id as ConversationId);
      await settled;
      expect(calls).toBe(3);
      expect(
        observed.filter((event) => event.type === "model.retry").map((event) => event.purpose),
      ).toEqual(purpose === "compaction" ? ["compaction"] : []);
    },
  );

  it("forks through real RPC, reads an inherited prefix and sends only the edited draft in a new root", async () => {
    const requests: ModelRequest[] = [];
    const fake = new FakeProvider([
      textStep("first answer"),
      textStep("second answer"),
      textStep("fork answer"),
    ]);
    const { client, service, store } = createHarness({
      provider: fake.provider,
      capabilities: () => fake.capabilities(),
      listModels: () => fake.listModels(),
      validateConfig: () => {},
      stream: (request) => {
        requests.push(request);
        return fake.stream();
      },
    });
    await client.start();
    const source = await createConversation(client);
    await client.attach(source.id);
    await client.deliver(source.id, "first", "send");
    await service.whenIdle(source.id as ConversationId);
    const prefix = await store.listActiveItems(source.id as ConversationId);
    const assistant = prefix.at(-1)!;
    if (assistant.type !== "message" || assistant.role !== "assistant")
      throw new Error("Expected the first turn's assistant response");
    const payload = {
      itemId: assistant.id,
      provider: "fake",
      model: "fake-1",
      type: "opaque-test",
      version: 1,
      payload: { native: "unchanged" },
    };
    await store.putProviderPayload(payload);
    const ref = await store.putBlob(new TextEncoder().encode("complete output"));
    await store.appendItem({
      conversationId: assistant.conversationId,
      turnId: assistant.turnId,
      type: "tool_call",
      callId: "prefix",
      name: "echo",
      args: {},
    });
    const result = await store.appendItem({
      conversationId: assistant.conversationId,
      turnId: assistant.turnId,
      type: "tool_result",
      callId: "prefix",
      status: "ok",
      content: [{ type: "text", text: "preview" }],
      full: ref,
    });
    await client.deliver(source.id, "second\nfull draft", "send");
    await service.whenIdle(source.id as ConversationId);
    const history = await store.listActiveItems(source.id as ConversationId);
    const user = history.findLast((item) => item.type === "message" && item.role === "user")!;
    const domain = new HarnessDomainClient(client);
    const fork = await domain.forkBefore(source.id as ConversationId, user.id);
    expect(fork.draft).toEqual([{ type: "text", text: "second\nfull draft" }]);
    expect(fork.conversation.head).toBe(user.parent);
    expect(service.rootConversationOf(fork.conversation.id)).toBe(fork.conversation.id);
    await client.attach(fork.conversation.id);
    const inherited = history.slice(0, history.indexOf(user));
    expect(
      (await client.history({ conversationId: fork.conversation.id })).entries.map((entry) =>
        entry.kind === "item" ? entry.item.id : entry.itemId,
      ),
    ).toEqual(inherited.map((item) => item.id).reverse());
    expect((await client.usage(fork.conversation.id)).usage.inputTokens).toBe(0);
    await client.deliver(fork.conversation.id, "edited", "send");
    await service.whenIdle(fork.conversation.id);
    const active = await store.listActiveItems(fork.conversation.id);
    expect(active.slice(0, inherited.length)).toEqual(inherited);
    expect(active[inherited.length]!.parent).toBe(user.parent);
    expect(active[inherited.length]!.conversationId).toBe(fork.conversation.id);
    expect(requests[2]!.items.find(({ item }) => item.id === assistant.id)?.payload).toEqual(
      payload,
    );
    expect(requests[2]!.items.find(({ item }) => item.id === result.id)?.item).toMatchObject({
      id: result.id,
      content: [{ type: "text", text: "preview" }],
    });
    expect(active.find((item) => item.id === result.id)).toEqual(result);
    expect(new TextDecoder().decode(await store.getBlob(ref))).toBe("complete output");
    expect(requests[2]!.items.some(({ item }) => item.id === user.id)).toBe(false);
    expect(await store.listActiveItems(source.id as ConversationId)).toEqual(history);
  });

  it("forks before a steered user message after its tool batch completes", async () => {
    const gate = new GateTool();
    const { client, service, store } = createHarness(
      [toolStep("call", "gate", {}), textStep("done")],
      [{ id: "gate", tools: () => [gate] }],
    );
    await client.start();
    const source = await createConversation(client);
    await client.attach(source.id);
    await client.deliver(source.id, "first", "send");
    await gate.started;
    await client.deliver(source.id, "steered draft", "steer");
    gate.release();
    await service.whenIdle(source.id as ConversationId);
    const items = await store.listActiveItems(source.id as ConversationId);
    const steer = items.find(
      (item) =>
        item.type === "message" &&
        item.role === "user" &&
        item.content.some((part) => part.type === "text" && part.text === "steered draft"),
    )!;
    const fork = await service.forkBefore(source.id as ConversationId, steer.id);
    expect((await store.listActiveItems(fork.conversation.id)).at(-1)).toMatchObject({
      type: "tool_result",
      callId: "call",
    });
    expect(fork.draft).toEqual([{ type: "text", text: "steered draft" }]);
    await client.attach(fork.conversation.id);
    expect(fork.conversation.config.tools?.allow).toEqual(["gate", "wait"]);
  });
  it("snapshots effective settings and compacts inherited history independently", async () => {
    const { client, service, store } = createHarness(
      [textStep("answer")],
      [
        {
          id: "local",
          configSchema: z.object({ choice: z.string().default("default") }),
          create: () => ({ id: "local" }),
        },
        {
          id: "host",
          configScope: "global",
          configSchema: z.object({ choice: z.string().default("host") }),
          create: () => ({ id: "host" }),
        },
        { id: "compact", policies: () => ({ compaction: fakeCompaction({ over: 0 }) }) },
      ],
    );
    await client.start();
    const source = await client.create({
      overrides: {
        instructions: "snapshot me",
        model: { provider: "fake", model: "fake-1" },
        tools: { mode: "hybrid", allow: [] },
        plugins: { local: { choice: "chosen" } },
      },
    });
    await client.attach(source.id);
    await client.deliver(source.id, "first", "send");
    await service.whenIdle(source.id as ConversationId);
    const turn = await store.createTurn(source.id as ConversationId);
    const user = await store.appendItem({
      conversationId: source.id as ConversationId,
      turnId: turn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "draft" }],
    });
    await store.updateTurn(turn.id, "completed");
    const before = await store.listActiveItems(source.id as ConversationId);
    const { conversation: fork } = await service.forkBefore(source.id as ConversationId, user.id);
    expect(fork.config.instructions).toBe("snapshot me");
    expect(fork.config.model).toEqual({ provider: "fake", model: "fake-1" });
    expect(fork.config.tools).toEqual({ mode: "hybrid", allow: [] });
    expect(fork.config.plugins?.local).toEqual({ choice: "chosen" });
    expect(fork.overrides.plugins).toEqual({ local: { choice: "chosen" } });
    await service.compact(fork.id);
    expect((await store.listOwnedItems(fork.id)).at(-1)).toMatchObject({
      type: "compaction",
      conversationId: fork.id,
    });
    expect(await store.listActiveItems(source.id as ConversationId)).toEqual(before);
  });
  it("forks while the source is running without inheriting or cancelling its turn", async () => {
    const provider = new GateProvider("source done");
    const { client, service, store } = createHarness(provider);
    await client.start();
    const source = await createConversation(client);
    await client.attach(source.id);
    await client.deliver(source.id, "source task", "send");
    await provider.started;
    const user = (await store.listActiveItems(source.id as ConversationId)).find(
      (item) => item.type === "message" && item.role === "user",
    )!;
    const { conversation } = await service.forkBefore(source.id as ConversationId, user.id);
    expect(await store.getActiveTurn(conversation.id)).toBeUndefined();
    expect(await store.getActiveTurn(source.id as ConversationId)).toBeDefined();
    await client.attach(conversation.id);
    await client.deliver(conversation.id, "", "interrupt");
    expect(await store.getActiveTurn(source.id as ConversationId)).toBeDefined();
    provider.release();
    await service.whenIdle(source.id as ConversationId);
  });
  it("renames an attached conversation durably and rejects empty titles", async () => {
    const { client, store } = createHarness();
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    const changed: string[] = [];
    client.subscribe((event) => {
      if (event.type === "conversation" && event.event.type === "title.changed")
        changed.push(event.event.title);
    });
    await client.setTitle(conversation.id, "  Renamed chat  ");
    expect((await store.getConversation(conversation.id as ConversationId))?.title).toBe(
      "Renamed chat",
    );
    expect((await client.get(conversation.id))?.title).toBe("Renamed chat");
    expect(changed).toEqual(["Renamed chat"]);
    await expect(client.setTitle(conversation.id, "   ")).rejects.toThrow();
    await expect(client.setTitle(conversation.id, "x".repeat(201))).rejects.toThrow();
    expect((await client.get(conversation.id))?.title).toBe("Renamed chat");
    await client.close(conversation.id);
    await client.attach(conversation.id);
    expect((await client.get(conversation.id))?.title).toBe("Renamed chat");
  });
  it("protects turns and plugin-owned work, then closes admission once idle", async () => {
    const provider = new GateProvider("complete me");
    const resource = { busy: true, disposed: false };
    const { client, service, host } = createHarness(provider, [
      {
        id: "owned-work",
        services: () => [
          {
            key: "owned",
            for: () => resource,
            blocksDeactivation: () => resource.busy,
            dispose: () => {
              resource.disposed = true;
            },
          },
        ],
      },
    ]);
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    service.service(conversation.id as ConversationId, "owned");
    await client.deliver(conversation.id, "work", "send");
    await provider.started;
    expect(host.beginShutdownIfIdle()).toBe(false);
    provider.release();
    await service.whenIdle(conversation.id as ConversationId);
    await expectCompletedExchange(client, conversation.id, "work", "complete me");
    expect(host.beginShutdownIfIdle()).toBe(false);
    expect(resource.disposed).toBe(false);
    resource.busy = false;
    expect(host.beginShutdownIfIdle()).toBe(true);
    await expect(host.request(() => "new work")).rejects.toThrow("server is stopping");
  });
  it("reports failed attachment method and retains no shutdown ownership for missing roots", async () => {
    const errors = vi.fn();
    const { client, service, host } = createHarness([], [], errors);
    await client.start();
    const stop = vi.spyOn(service, "stopSessions");
    await expect(client.attach("missing-first")).rejects.toThrow();
    await expect(client.attach("missing-second")).rejects.toThrow();
    expect(errors.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      conversationAttachRequest.method,
      conversationAttachRequest.method,
    ]);
    await host.shutdown();
    expect(stop.mock.calls.flatMap(([roots]) => roots)).toEqual([]);
  });
  it("saves independently prepared roots and fences an admitted operation that has not loaded its root", async () => {
    const model = new GateProvider("Working");
    const { client, service, store, host } = createHarness(model);
    await client.start();
    const prepared = (await createConversation(client)).id as ConversationId;
    const cold = (await createConversation(client)).id as ConversationId;
    await service.prepareForInspection(prepared);
    await service.deliver(prepared, "Work", "send");
    await model.started;
    await service.deliver(prepared, "Retain without starting a turn", "queue");
    expect(host.beginShutdownIfIdle()).toBe(false);

    const admitted = host.run(cold, async (signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await service.prepare(cold);
    });
    const interrupted = expect(admitted).rejects.toThrow(/deactivation/);
    await host.shutdown();
    await interrupted;
    expect(await store.listActiveItems(prepared)).toContainEqual(
      expect.objectContaining({
        type: "message",
        role: "user",
        turnId: null,
        content: [{ type: "text", text: "Retain without starting a turn" }],
      }),
    );
    expect(service.activeRoots()).toEqual([]);
  });

  it("does not claim idle replacement while an independent first load is still in progress", async () => {
    const { client, store, service, host } = createHarness();
    await client.start();
    const root = (await createConversation(client)).id as ConversationId;
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const list = store.listPendingQuestions.bind(store);
    vi.spyOn(store, "listPendingQuestions").mockImplementationOnce(async (id) => {
      enter();
      await gate;
      return list(id);
    });
    const loading = service.prepare(root);
    await started;
    try {
      expect(host.beginShutdownIfIdle()).toBe(false);
    } finally {
      release();
    }
    await loading;
    expect(host.beginShutdownIfIdle()).toBe(true);
    await host.shutdown();
    expect(service.activeRoots()).toEqual([]);
  });

  it("joins a graceful root close already disposing resources when server shutdown starts", async () => {
    let enter!: () => void, release!: () => void;
    const disposing = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const disposed: string[] = [];
    const { client, service, host } = createHarness(
      [],
      [
        {
          id: "resource",
          services: () => [
            {
              key: "resource",
              for: (conversation) => conversation.id,
              dispose: async (id) => {
                if (id === a.id) {
                  enter();
                  await gate;
                }
                disposed.push(String(id));
              },
            },
          ],
        },
      ],
    );
    await client.start();
    const a = await createConversation(client),
      b = await createConversation(client);
    for (const { id } of [a, b]) {
      await client.attach(id);
      service.service(id as ConversationId, "resource");
    }
    const closing = client.close(a.id, false);
    await disposing;
    const stopping = host.shutdown();
    try {
      await expect(client.deliver(b.id, "too late", "send")).rejects.toThrow();
    } finally {
      release();
    }
    await expect(closing).resolves.toEqual({ status: "closed" });
    await stopping;
    expect(disposed.toSorted()).toEqual([a.id, b.id].toSorted());
  });

  it("fails shutdown after draining every root when a real plugin disposer fails", async () => {
    const { client, service, host, session } = createHarness(
      [textStep("done")],
      [
        {
          id: "broken-resource",
          services: () => [
            {
              key: "broken",
              for: () => ({}),
              dispose: () => {
                throw new Error("cleanup failed");
              },
            },
          ],
        },
      ],
    );
    await client.start();
    const root = await createConversation(client);
    await client.attach(root.id);
    service.service(root.id as ConversationId, "broken");
    expectedCleanupFailures.add(host);
    await expect(host.shutdown()).rejects.toThrow("Conversation shutdown failed");
    await session.shutdown();
    expect(service.conversationTreeState(root.id as ConversationId)).toEqual([]);
    expect(session.isAttached(root.id as ConversationId)).toBe(false);
  });
  it("preserves attachment and buffered events when reload fails before teardown", async () => {
    const { client, service, session } = createHarness();
    await client.start();
    const a = await createConversation(client);
    await client.attach(a.id);
    const received: string[] = [];
    client.subscribe((event) => {
      received.push(event.type === "conversation" ? event.event.type : event.type);
    });
    vi.spyOn(service, "stopSessions").mockImplementationOnce(async () => {
      await session.server.peer.notify(conversationEventNotification, {
        rootConversationId: a.id,
        conversationId: a.id,
        event: { type: "head.changed", head: null },
      });
      throw new Error("teardown not started");
    });
    await expect(client.reload(a.id)).rejects.toThrow("internal error");
    expect(received).toEqual(["head.changed"]);
    expect(session.isAttached(a.id as ConversationId)).toBe(true);
    await client.deliver(a.id, "still attached", "send");
    await service.whenIdle(a.id as ConversationId);
    await expectCompletedExchange(client, a.id, "still attached", "done");
    await session.shutdown();
  });
  it("reports detachment on failed replacement and permits a clean retry without affecting B", async () => {
    const { client, service, session } = createHarness([
      textStep("B completed"),
      textStep("A retried"),
    ]);
    await client.start();
    const a = await createConversation(client),
      b = await createConversation(client);
    await client.attach(a.id);
    await client.attach(b.id);
    const detached: string[] = [];
    client.subscribe((event) => {
      if (event.type === "detached") detached.push(event.rootConversationId);
    });
    vi.spyOn(service, "prepare").mockRejectedValueOnce(new Error("replacement failed"));
    await expect(client.reload(a.id)).rejects.toThrow("internal error");
    expect(detached).toEqual([a.id]);
    expect(session.isAttached(a.id as ConversationId)).toBe(false);
    expect(service.conversationTreeState(a.id as ConversationId)).toEqual([]);
    expect(session.isAttached(b.id as ConversationId)).toBe(true);
    await client.deliver(b.id, "continue B", "send");
    await service.whenIdle(b.id as ConversationId);
    await expectCompletedExchange(client, b.id, "continue B", "B completed");
    await client.attach(a.id);
    await client.deliver(a.id, "retry A", "send");
    await service.whenIdle(a.id as ConversationId);
    await expectCompletedExchange(client, a.id, "retry A", "A retried");
    await session.shutdown();
  });

  it("reports actual detachment despite disposer failure and leaves B usable", async () => {
    const { client, service, session } = createHarness(
      [textStep("B survived")],
      [
        {
          id: "broken-resource",
          services: () => [
            {
              key: "broken",
              for: () => ({}),
              dispose: () => {
                throw new Error("cleanup failed");
              },
            },
          ],
        },
      ],
    );
    await client.start();
    const a = await createConversation(client),
      b = await createConversation(client);
    await client.attach(a.id);
    await client.attach(b.id);
    service.service(a.id as ConversationId, "broken");
    const detached: string[][] = [];
    client.subscribe((event) => {
      if (event.type === "detached") detached.push(event.conversationIds);
    });
    await expect(client.close(a.id)).rejects.toThrow("internal error");
    expect(detached).toEqual([[a.id]]);
    expect(session.isAttached(a.id as ConversationId)).toBe(false);
    expect(service.conversationTreeState(a.id as ConversationId)).toEqual([]);
    await client.deliver(b.id, "continue", "send");
    await service.whenIdle(b.id as ConversationId);
    await expectCompletedExchange(client, b.id, "continue", "B survived");
    await client.attach(a.id);
    await expect(client.close(a.id)).resolves.toEqual({ status: "closed" });
    await session.shutdown();
  });
  it("drives core conversation work through the in-process public contract", async () => {
    const { client, service } = createHarness();
    await client.start();
    const models = await client.models();
    expect(models.models).toEqual([]);

    const conversation = await createConversation(client);
    const observed: string[] = [];
    const appended: string[] = [];
    client.subscribe((event) => {
      if (
        event.type === "conversation" &&
        event.conversationId === conversation.id &&
        event.event.type === "item.appended"
      )
        appended.push(event.event.item.id);
      observed.push(event.type === "conversation" ? event.event.type : event.type);
    });
    const attachment = await client.attach(conversation.id);
    expect(attachment.root.id).toBe(conversation.id);
    expect(observed).toEqual(["attached"]);

    await client.deliver(conversation.id, "hello", "send");
    await service.whenIdle(conversation.id as ConversationId);

    const page = await client.history({ conversationId: conversation.id });
    expect(page.anchor).not.toBeNull();
    await vi.waitFor(() =>
      expect(appended).toEqual(
        page.entries
          .map((entry) => (entry.kind === "item" ? entry.item.id : entry.itemId))
          .reverse(),
      ),
    );
    expect(
      page.entries.map((entry) => (entry.kind === "item" ? entry.item.type : entry.kind)),
    ).toEqual(["message", "message", "context", "message"]);
    expect(
      page.entries.flatMap((entry) =>
        entry.kind === "item" && entry.item.type === "message" ? [entry.item.role] : [],
      ),
    ).toEqual(["assistant", "user", "system"]);

    const listed = await client.list();
    expect(listed.conversations.map((entry) => entry.id)).toEqual([conversation.id]);
    expect((await client.get(conversation.id))?.id).toBe(conversation.id);
  });

  it("keeps a second attached root alive when the first closes", async () => {
    const { client, service } = createHarness([textStep("second root")]);
    await client.start();
    const first = await createConversation(client);
    const second = await createConversation(client);
    await client.attach(first.id);
    await client.attach(second.id);

    await expect(client.close(first.id)).resolves.toEqual({ status: "closed" });
    await client.deliver(second.id, "continue", "send");
    await service.whenIdle(second.id as ConversationId);

    await expectCompletedExchange(client, second.id, "continue", "second root");
    expect((await client.get(first.id))?.id).toBe(first.id);
  });

  it("rejects runtime work before attachment", async () => {
    const { client, service, session } = createHarness();
    await client.start();
    const conversation = await createConversation(client);
    await expect(client.deliver(conversation.id, "must attach", "send")).rejects.toThrow(
      "internal error",
    );
    expect(service.conversationTreeState(conversation.id as ConversationId)).toEqual([]);
    client.closeConnection();
    await session.shutdown(false);
  });

  it("stops operation admission before root-scope teardown", async () => {
    const { client, session } = createHarness([]);
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const active = session.runAttached(conversation.id as ConversationId, () => blocked);
    const closing = client.close(conversation.id, true);
    await vi.waitFor(() =>
      expect(session.isAttached(conversation.id as ConversationId)).toBe(false),
    );
    await expect(
      session.runAttached(conversation.id as ConversationId, async () => undefined),
    ).rejects.toThrow("not attached");
    release();
    await expect(active).resolves.toBeUndefined();
    await expect(closing).resolves.toEqual({ status: "closed" });
  });

  it("references and reconstructs an item larger than a history page", async () => {
    const { client, store } = createHarness([]);
    await client.start();
    const conversation = await createConversation(client);
    const turn = await store.createTurn(conversation.id as ConversationId);
    const item = await store.appendItem({
      conversationId: conversation.id as ConversationId,
      turnId: turn.id,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(8_000) }],
    });
    await client.attach(conversation.id);

    const page = await client.history({ conversationId: conversation.id, maxBytes: 1024 });
    expect(page.entries).toHaveLength(1);
    const entry = page.entries[0];
    if (entry?.kind !== "itemRef") throw new Error("expected an item reference");
    const reconstructed = await client.readItem(conversation.id, entry);
    expect(entry.itemId).toBe(item.id);
    expect(entry.byteLength).toBeGreaterThan(8_000);
    expect(reconstructed.id).toBe(item.id);
    expect(
      reconstructed.type === "message" &&
        reconstructed.content[0]?.type === "text" &&
        reconstructed.content[0].text,
    ).toHaveLength(8_000);
  });

  it("detaches only the observer when an authoritative attachment exceeds its bound", async () => {
    const { client, service, host, session } = createHarness([]);
    session.registerSnapshot("huge", () => ({ value: "x".repeat(2 * 1024 * 1024) }));
    await client.start();
    const conversation = await createConversation(client);

    await expect(client.attach(conversation.id)).rejects.toThrow();
    await session.shutdown(false);
    expect(session.isAttached(conversation.id as ConversationId)).toBe(false);
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(1);
    await host.shutdown();
  });

  it("reports resource cleanup failure only on explicit server shutdown", async () => {
    const errors: unknown[] = [];
    const { client, service, host, session } = createHarness(
      [],
      [
        {
          id: "broken-resource",
          services: () => [
            {
              key: "broken",
              for: () => ({}),
              dispose: () => {
                throw new Error("cleanup failed");
              },
            },
          ],
        },
      ],
      (error) => errors.push(error),
    );
    session.registerSnapshot("huge", (root) => {
      service.service(root, "broken");
      return { value: "x".repeat(2 * 1024 * 1024) };
    });
    await client.start();
    const conversation = await createConversation(client);
    await expect(client.attach(conversation.id)).rejects.toThrow();
    expect(errors.some((error) => error instanceof AggregateError)).toBe(false);
    expectedCleanupFailures.add(host);
    await expect(host.shutdown()).rejects.toThrow("Conversation shutdown failed");
    expect(service.conversationTreeState(conversation.id as ConversationId)).toEqual([]);
  });

  it("preserves shared preparation while a disconnected observer loses its in-flight attachment", async () => {
    const { client, service, host, session } = createHarness([]);
    await client.start();
    const conversation = await createConversation(client);
    const prepare = service.prepare.bind(service);
    let entered!: () => void;
    let release!: () => void;
    let finished!: () => void;
    const prepared = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const preparing = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(service, "prepare").mockImplementation(async (id) => {
      entered();
      await blocked;
      await prepare(id);
      finished();
    });

    const attaching = client.attach(conversation.id);
    await preparing;
    client.closeConnection();
    const shutdown = session.shutdown(false);
    release();

    await expect(attaching).rejects.toThrow();
    await shutdown;
    await prepared;
    expect(session.isAttached(conversation.id as ConversationId)).toBe(false);
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(1);
    await host.shutdown();
    expect(service.conversationTreeState(conversation.id as ConversationId)).toEqual([]);
  });

  it("leaves shared preparation intact when attachment is cancelled", async () => {
    const { client, service, host, session } = createHarness([]);
    const controller = new AbortController();
    session.registerSnapshot("cancel", () => {
      controller.abort();
      return null;
    });
    await client.start();
    const conversation = await createConversation(client);

    await expect(
      client.peer.request(
        conversationAttachRequest,
        { conversationId: conversation.id },
        { signal: controller.signal },
      ),
    ).rejects.toThrow("request cancelled");
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(1);
    expect(session.isAttached(conversation.id as ConversationId)).toBe(false);
    await session.shutdown(false);
    await host.shutdown();
  });

  it("cancels a long semantic handler on explicit host shutdown", async () => {
    const { client, service, host, session } = createHarness([]);
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    let entered!: () => void;
    const compacting = new Promise<void>((resolve) => (entered = resolve));
    let operationSignal: AbortSignal | undefined;
    vi.spyOn(service, "compact").mockImplementation(async (_id, signal) => {
      operationSignal = signal;
      entered();
      return new Promise<"noop">((_resolve, reject) => {
        const cancel = () => reject(new Error("cancelled"));
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel, { once: true });
      });
    });

    const request = client.compact(conversation.id);
    const outcome = request.then(
      () => null,
      (error: unknown) => error,
    );
    await compacting;
    client.closeConnection();
    await session.shutdown(false);

    expect(operationSignal?.aborted).toBe(false);
    await host.shutdown();
    expect(operationSignal?.aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
    expect(service.conversationTreeState(conversation.id as ConversationId)).toEqual([]);
  });

  it("preserves root scopes when the observer connection closes", async () => {
    const { client, service, host, session } = createHarness([]);
    await client.start();
    const conversation = await createConversation(client);
    await client.attach(conversation.id);
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(1);

    client.closeConnection();
    await session.shutdown(false);
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(1);
    await host.shutdown();
    expect(service.conversationTreeState(conversation.id as ConversationId)).toHaveLength(0);
  });

  it("reattaches at current root and child heads and continues live without replay", async () => {
    const { client, service, store, session, host } = createHarness([
      textStep("existing history"),
      textStep("root reply"),
      textStep("child reply"),
      textStep("live reply"),
    ]);
    await client.start();
    const root = (await createConversation(client)).id as ConversationId;
    await client.attach(root);
    await client.deliver(root, "first", "send");
    await service.whenIdle(root);
    await expect(client.close(root)).resolves.toEqual({ status: "closed" });
    const seed = (await store.getConversation(root))!.head!;
    await client.attach(root);
    const child = await service.createConversation({ parentId: root, initialHead: seed });
    client.closeConnection();
    await session.shutdown(false);
    for (const id of [root, child.id]) {
      await service.send(id, "continue");
      await service.whenIdle(id);
    }

    const next = createObserver(host);
    try {
      await next.client.start();
      const appended: string[] = [];
      next.client.subscribe((event) => {
        if (event.type === "conversation" && event.event.type === "item.appended")
          appended.push(event.event.item.id);
      });
      const attachment = await next.client.attach(root);
      for (const id of [root, child.id]) {
        const head = attachment.members.find((m) => m.conversation.id === id)!.conversation.head!;
        expect(head).toBe((await store.getConversation(id))!.head);
        if (id === root) expect(attachment.root.head).toBe(head);
        const page = await next.client.history({ conversationId: id, anchor: head });
        expect(page.entries[0]).toMatchObject({
          kind: "item",
          item: { content: [{ text: id === root ? "root reply" : "child reply" }] },
        });
      }
      const before = (await store.listActiveItems(root)).length;
      await next.client.deliver(root, "one more", "send");
      await service.whenIdle(root);
      await next.client.get(root);
      expect(appended).toEqual(
        (await store.listActiveItems(root)).slice(before).map((item) => item.id),
      );
    } finally {
      await next.session.shutdown();
    }
  });

  it("walks every bounded history and conversation-list page", async () => {
    const { client, store } = createHarness([]);
    const domain = new HarnessDomainClient(client);
    await domain.start();
    const conversations = [];
    for (let index = 0; index < 101; index++) {
      conversations.push(
        await domain.createConversation({
          overrides: { instructions: "", model: { provider: "fake", model: "fake-1" } },
        }),
      );
    }
    expect(await domain.listConversations()).toHaveLength(101);

    const target = conversations[0]!;
    const turn = await store.createTurn(target.id);
    for (let index = 0; index < 205; index++) {
      await store.appendItem({
        conversationId: target.id,
        turnId: turn.id,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: String(index) }],
      });
    }
    await domain.attachedConversation(target.id);
    const items = await domain.getItems(target.id);
    expect(items).toHaveLength(205);
    expect(items[0]).toMatchObject({ type: "message", content: [{ text: "0" }] });
    expect(items.at(-1)).toMatchObject({ type: "message", content: [{ text: "204" }] });
    domain.closeConnection();
  });
});
