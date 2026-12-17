import { auxiliaryPrompt, requestGuidance } from "@harness/testkit";
import { inlineMessage } from "@harness/protocol";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  addUsage,
  ContextWindowExceededError,
  TransientModelFailure,
  conversationOf,
  isKernelEvent,
} from "@harness/protocol";
import type {
  ContentBlock,
  DeliveryInput,
  HarnessEvent,
  Item,
  ModelConfig,
  ModelIdentityChange,
  ModelMiddleware,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  ToolMiddlewareContext,
  RequestMiddlewareContext,
  NewContextBuild,
  Plugin,
  Tool,
  ToolMiddleware,
  Usage,
} from "@harness/protocol";
import { modelRetryPlugin } from "@harness/model-retry";
import { contextNoticesPlugin } from "@harness/context-notices";
import { InMemoryStore } from "@harness/store";
import {
  unusedCodeEvaluator,
  approvalMiddleware,
  counterIdGenerator,
  EchoTool,
  fakeCompaction,
  FakeProvider,
  type FakeStep,
  fixedClock,
  GateProvider,
  GateTool,
  interleavedStep,
  newConversationInput,
  reasoningStep,
  testConfigResolver,
  textStep,
  toolStep,
} from "@harness/testkit";
import { PluginHost } from "./plugin-host.ts";
import { Engine } from "./engine.ts";
import { okResult } from "@harness/protocol";
import { reconcileConversation } from "./reconcile.ts";
import { compactedWindow, fallbackCompaction, modelCompaction } from "./policies.ts";

const CONFIG = {
  instructions: "be helpful",
  model: { provider: "fake", model: "fake-1" },
};

it("notifies plugins for acquired ordinary and compaction turns, not each admitted message", async () => {
  const store = new InMemoryStore();
  const gate = new GateProvider("done");
  const acquired: string[] = [];
  const engine = new Engine(
    store,
    new PluginHost([
      {
        id: "fixture",
        providers: () => [gate],
        onTurnStart: ({ turnId }) => {
          acquired.push(turnId);
        },
      },
    ]),
    testConfigResolver(),
    unusedCodeEvaluator,
  );
  const conversation = await store.createConversation(newConversationInput(CONFIG));
  await engine.deliver(conversation.id, userInput("assignment"));
  await gate.started;
  const first = (await store.getLatestTurn(conversation.id))!;
  await engine.deliver(conversation.id, userInput("followup"), "queue");
  expect(acquired).toEqual([first.id]);
  gate.release();
  await engine.whenIdle(conversation.id);
  const second = (await store.getLatestTurn(conversation.id))!;
  await engine.compact(conversation.id);
  const compact = (await store.getLatestTurn(conversation.id))!;
  expect(new Set([first.id, second.id, compact.id]).size).toBe(3);
  expect(acquired).toEqual([first.id, second.id, compact.id]);
});

it("looks up the current activation without retargeting handles captured before reopen", async () => {
  const { engine, store, events } = setup([textStep("done")], {
    services: () => [{ key: "reports", for: () => ({}) }],
  });
  const { id } = await store.createConversation(newConversationInput(CONFIG));
  const old = await engine.scope(id, "reporter");
  const reports = old.service("reports");
  await engine.deactivate(id);
  await engine.prepare(id);
  const current = await engine.scope(id, "reporter");
  expect(current.service("reports")).not.toBe(reports);
  expect(() => old.service("reports")).toThrow(/inactive runtime/);
  old.deliver([{ type: "text", text: "stale" }]);
  old.emit({ type: "report.stale" });
  current.emit({ type: "report.ready", conversationId: "wrong-recipient" });
  current.deliver([{ type: "text", text: "ready" }]);
  await engine.whenIdle(id);
  expect(events.some((e) => e.type === "report.stale")).toBe(false);
  expect(events).toContainEqual({ type: "report.ready", conversationId: id });
  const history = await store.listActiveItems(id);
  expect(userTexts(history)).toEqual(["ready"]);
  expect(history.find((item) => item.type === "message" && item.role === "user")).toMatchObject({
    source: { kind: "plugin", pluginId: "reporter" },
  });
});

it("finishes teardown when a completion reaches an idle parent during cancellation", async () => {
  let complete!: () => void;
  const { engine, store } = setup([textStep("done"), textStep("parent reply")], {
    ...contextNoticesPlugin,
    services: () => [{ key: "background", for: () => ({}), cancel: () => complete() }],
    onTurnStart: async ({ conversation }) => {
      if (!conversation.parentId) return;
      const parent = await engine.scope(conversation.parentId, "background");
      parent.service("background");
      complete = () => parent.deliver([{ type: "text", text: "child completed" }]);
    },
  });
  const input = newConversationInput(CONFIG);
  const root = await store.createConversation(input);
  const child = await store.createConversation({ ...input, parentId: root.id });
  await engine.prepare(root.id);
  engine.registerChild(root.id, child.id);
  await engine.deliver(child.id, userInput("start"));
  await engine.whenIdle(child.id);

  await expect(engine.deactivate(root.id, { force: true })).resolves.toEqual({
    status: "deactivated",
  });
  expect(await store.getLatestTurn(root.id)).toBeUndefined();
  // Shutdown saves the input and base prompt only; the clock is sampled on the first real request.
  expect((await store.listOwnedItems(root.id)).map((item) => item.type)).toEqual([
    "message",
    "message",
  ]);
  await engine.prepare(root.id);
  await engine.whenIdle(root.id);
  expect(await store.getLatestTurn(root.id)).toBeUndefined();
  await engine.deliver(root.id, userInput("continue"));
  await engine.whenIdle(root.id);
  const history = await store.listOwnedItems(root.id);
  expect(history[0]).toMatchObject({ type: "message", role: "system", turnId: null });
  const snapshot = history.find(
    (item) => item.type === "context" && item.key === contextNoticesPlugin.id,
  );
  expect(snapshot).toBeDefined();
  expect(history).toContainEqual(
    expect.objectContaining({ type: "plugin_data", parent: snapshot!.id }),
  );
  expect(userTexts(history)).toEqual(["child completed", "continue"]);
  expect(history.at(-1)).toMatchObject({ type: "message", role: "assistant" });
});

it("reports an unsuccessful final write and retries only the unsaved inbox without running a turn", async () => {
  const { store, engine } = setup([]);
  const input = newConversationInput(CONFIG);
  const parent = await store.createConversation(input);
  const { id } = await store.createConversation({ ...input, parentId: parent.id });
  await engine.prepare(parent.id);
  // Inspected independently before the parent adopts its historical child.
  await engine.prepare(id);
  const append = store.appendItem.bind(store);
  const failure = vi.spyOn(store, "appendItem").mockImplementation(async (item) => {
    if (
      item.type === "message" &&
      item.content.some((block) => block.type === "text" && block.text === "second")
    )
      throw new Error("disk full");
    return append(item);
  });
  // Both calls have entered admission; stop claims the group before either can wake a turn.
  const sends = Promise.all(["first", "second"].map((text) => engine.deliver(id, userInput(text))));
  await expect(
    engine.stopSessions([id], async () => {
      await sends;
    }),
  ).rejects.toThrow("disk full");
  expect(userTexts(await store.listOwnedItems(id))).toEqual(["first"]);
  await expect(engine.prepare(id)).rejects.toThrow(/retry.*close/i);
  expect(() => engine.registerChild(parent.id, id)).toThrow(/retry.*close/i);
  failure.mockRestore();
  await engine.deactivate(id, { force: true });
  engine.registerChild(parent.id, id);
  await engine.prepare(id);
  expect(userTexts(await store.listOwnedItems(id))).toEqual(["first", "second"]);
  expect(await store.getLatestTurn(id)).toBeUndefined();
});

it("seals executing descendants, discards queued wakes, and leaves siblings usable", async () => {
  const store = new InMemoryStore();
  const gate = new GateProvider("partial");
  const engine = new Engine(
    store,
    new PluginHost([{ id: "fake", providers: () => [gate] }]),
    testConfigResolver(),
    unusedCodeEvaluator,
  );
  const input = newConversationInput(CONFIG);
  const root = await store.createConversation(input);
  const child = await store.createConversation({ ...input, parentId: root.id });
  const nested = await store.createConversation({ ...input, parentId: child.id });
  const sibling = await store.createConversation({ ...input, parentId: root.id });
  await engine.prepare(root.id);
  engine.registerChild(root.id, child.id);
  engine.registerChild(child.id, nested.id);
  engine.registerChild(root.id, sibling.id);
  await engine.deliver(nested.id, userInput("running"));
  await gate.started;
  await engine.deliver(nested.id, userInput("queued"), "queue");
  const closing = engine.closeThread(child.id);
  await expect(engine.deliver(nested.id, userInput("racing"))).rejects.toThrow(/closed/i);
  await closing;
  expect((await store.getLatestTurn(nested.id))?.status).toBe("aborted");
  expect(userTexts(await store.listOwnedItems(nested.id))).toEqual(["running"]);
  await expect(engine.deliver(nested.id, userInput("after close"))).rejects.toThrow(/closed/i);
  gate.release();
  await engine.deliver(sibling.id, userInput("unaffected"));
  await engine.whenIdle(sibling.id);
  expect((await store.getLatestTurn(sibling.id))?.status).toBe("completed");
});

it("closes an activation loading an accepted answer before the answer can wake a turn", async () => {
  const store = new InMemoryStore();
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const resume = new Promise<void>((resolve) => (release = resolve));
  const engine = new Engine(
    store,
    new PluginHost([]),
    async () => {
      markStarted();
      await resume;
      return CONFIG;
    },
    unusedCodeEvaluator,
  );
  const { id } = await store.createConversation(newConversationInput(CONFIG));
  await store.createQuestion({
    id: "q",
    conversationId: id,
    callId: "ask",
    createdAt: 1,
    response: null,
    questions: [{ id: "one", prompt: "Question?", options: null, selection: "single" }],
  });
  await store.resolveQuestion(id, "q", { status: "dismissed" });
  const loading = engine.prepare(id);
  await started;
  const closing = engine.closeThread(id);
  release();
  await expect(loading).rejects.toThrow(/closed/i);
  await closing;
  expect(await store.getLatestTurn(id)).toBeUndefined();
  expect(engine.conversationTreeState(id)).toEqual([]);
});

it("a failed first load does not become a parent but registered children retain their root", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const engine = new Engine(store, new PluginHost([]), testConfigResolver(), unusedCodeEvaluator);
  const missing = "missing" as import("@harness/protocol").ConversationId;
  const child = "child" as import("@harness/protocol").ConversationId;
  await expect(engine.prepare(missing)).rejects.toThrow("unknown conversation");
  expect(() => engine.registerChild(missing, child)).toThrow("inactive parent");
  const root = await store.createConversation(newConversationInput(CONFIG));
  await engine.prepare(root.id);
  engine.registerChild(root.id, child);
  await expect(engine.prepare(child)).rejects.toThrow("unknown conversation");
  expect(engine.rootConversationOf(child)).toBe(root.id);
  await engine.deactivate(root.id, { force: true });
});

it("does not adopt an independently inspected child while its old root is closing", async () => {
  const store = new InMemoryStore();
  const engine = new Engine(store, new PluginHost([]), testConfigResolver(), unusedCodeEvaluator);
  const root = await store.createConversation(newConversationInput(CONFIG));
  const child = await store.createConversation(newConversationInput(CONFIG));
  await engine.prepare(root.id);
  await engine.prepare(child.id);
  const closing = engine.deactivate(child.id, { force: true });
  expect(() => engine.registerChild(root.id, child.id)).toThrow("during conversation deactivation");
  await closing;
  expect(engine.conversationTreeState(root.id).map((member) => member.conversation.id)).toEqual([
    root.id,
  ]);
  engine.registerChild(root.id, child.id);
  await engine.prepare(child.id);
  expect(engine.rootConversationOf(child.id)).toBe(root.id);
  await engine.deactivate(root.id, { force: true });
  expect(engine.conversationTreeState(root.id)).toEqual([]);
});

it("refreshes defaults captured by an activation still loading", async () => {
  const store = new InMemoryStore();
  const record = await store.createConversation({ workspaceRoot: null, overrides: {} });
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let enabled = true;
  let initialLoad = true;
  const engine = new Engine(
    store,
    new PluginHost([{ id: "fake", providers: () => [new FakeProvider([])] }]),
    async () => {
      const config = { ...CONFIG, plugins: { policy: { enabled } } };
      if (initialLoad) {
        initialLoad = false;
        markStarted();
        await gate;
      }
      return config;
    },
    unusedCodeEvaluator,
  );
  const preparing = engine.prepare(record.id);
  await started;
  enabled = false;
  const refreshing = engine.refreshPluginDefaults(["policy"]);
  release();
  await Promise.all([preparing, refreshing]);
  expect(engine.configFor(record.id)?.plugins?.policy).toEqual({ enabled: false });
});

const userInput = (text: string): DeliveryInput => ({
  source: { kind: "user" },
  content: [{ type: "text", text }],
});

/** A pure interrupt carries no content. */
const noContent: DeliveryInput = { source: { kind: "user" }, content: [] };

const textOf = (content: ContentBlock[]): string =>
  content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

const toolCalls = (items: Item[]) =>
  items.filter((i): i is Extract<Item, { type: "tool_call" }> => i.type === "tool_call");
const toolResults = (items: Item[]) =>
  items.filter((i): i is Extract<Item, { type: "tool_result" }> => i.type === "tool_result");

/** A compact, order-preserving fingerprint of the item log for assertions. */
const shapeOf = (items: (Item | import("@harness/protocol").InlineMessage)[]): string[] =>
  items
    .filter(
      (i) =>
        (i.type !== "message" || i.role !== "system") &&
        (i.type !== "context" || i.key !== "workspace:"),
    )
    .map((i) => {
      if (i.type === "message") return `${i.role}:${textOf(i.content)}`;
      if (i.type === "reasoning") return `reasoning:${textOf(i.content)}`;
      if (i.type === "provider_output") return `provider:${textOf(i.content)}`;
      if (i.type === "tool_call") return `call:${i.callId}`;
      if (i.type === "compaction") return `compaction:${textOf(i.content)}`;
      if (i.type === "plugin_data") return "plugin_data";
      if (i.type === "context") return `context:${i.key}`;
      return `result:${i.callId}`;
    });

const userTexts = (items: (Item | import("@harness/protocol").InlineMessage)[]): string[] =>
  items
    .filter(
      (i): i is Extract<Item, { type: "message" }> => i.type === "message" && i.role === "user",
    )
    .map((i) => textOf(i.content));

const turnStatuses = (events: HarnessEvent[]) =>
  events
    .filter(isKernelEvent)
    .filter((e) => e.type === "turn.status")
    .map((e) => (e.type === "turn.status" ? e.status : ""));

function setup(steps: FakeStep[], plugin?: Partial<Plugin>, existingStore?: InMemoryStore) {
  const store = existingStore ?? new InMemoryStore(counterIdGenerator(), fixedClock());
  const host = new PluginHost([
    {
      id: "fake",
      providers: () => [new FakeProvider(steps)],
      tools: () => [new EchoTool()],
      ...plugin,
    },
  ]);
  const engine = new Engine(store, host, testConfigResolver(), unusedCodeEvaluator);
  const events: HarnessEvent[] = [];
  engine.subscribe({ onEvent: (e) => events.push(e) });
  return { store, engine, events };
}

describe("conversation wait", () => {
  it("runs siblings first, coalesces wait requests, and leaves queued input for the next turn", async () => {
    vi.useFakeTimers();
    try {
      const { store, engine, events } = setup([
        [
          { type: "tool_call", callId: "long", name: "wait", args: { timeout_seconds: 300 } },
          { type: "tool_call", callId: "short", name: "wait", args: { timeout_seconds: 3 } },
          { type: "tool_call", callId: "also-long", name: "wait", args: { timeout_seconds: 200 } },
          ...toolStep("sibling", "echo", { text: "ready" }),
        ],
        textStep("after timeout"),
        textStep("handled follow-up"),
      ]);
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("go"));
      await vi.advanceTimersByTimeAsync(0);
      expect(toolResults(await store.listOwnedItems(conv.id)).map((item) => item.status)).toEqual([
        "ok",
        "ok",
        "ok",
        "ok",
      ]);
      await engine.deliver(conv.id, userInput("follow-up"), "queue");
      await vi.advanceTimersByTimeAsync(2999);
      expect(userTexts(await store.listOwnedItems(conv.id))).toEqual(["go"]);
      expect(turnStatuses(events)).toEqual(["running"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(turnStatuses(events)).toEqual(["running", "completed", "running", "completed"]);
      expect(userTexts(await store.listOwnedItems(conv.id))).toEqual(["go", "follow-up"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes on an existing or arriving steer and releases a parked turn on interrupt", async () => {
    const notify: Tool = {
      name: "notify",
      essential: true,
      description: "deliver a steer",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async (_, ctx) => {
        ctx.deliver([{ type: "text", text: "already available" }]);
        return okResult("sent");
      },
    };
    vi.useFakeTimers();
    try {
      const { store, engine, events } = setup(
        [
          [
            { type: "tool_call", callId: "first", name: "wait", args: {} },
            ...toolStep("notify", "notify", {}),
          ],
          toolStep("second", "wait", {}),
          toolStep("third", "wait", {}),
        ],
        { tools: () => [notify] },
      );
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("go"));
      await vi.advanceTimersByTimeAsync(0);
      expect(toolResults(await store.listOwnedItems(conv.id)).map((item) => item.callId)).toEqual([
        "first",
        "notify",
        "second",
      ]);
      await engine.deliver(conv.id, userInput("arrived"), "steer");
      await vi.advanceTimersByTimeAsync(0);
      expect(toolResults(await store.listOwnedItems(conv.id)).at(-1)?.callId).toBe("third");
      await engine.deliver(conv.id, noContent, "interrupt");
      await engine.whenIdle(conv.id);
      expect(turnStatuses(events)).toEqual(["running", "aborted"]);
      expect(userTexts(await store.listOwnedItems(conv.id))).toEqual([
        "go",
        "already available",
        "arrived",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Engine — turn cycle", () => {
  it("rejects a second completion without executing calls or overwriting first accounting", async () => {
    let executions = 0;
    const firstUsage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0 };
    const { store, engine, events } = setup(
      [
        [
          { type: "tool_call", callId: "call", name: "echo", args: {} },
          { type: "completed", usage: firstUsage, error: "first terminal failure" },
          { type: "completed", usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0 } },
        ],
      ],
      {
        tools: () => [
          {
            essential: true,
            name: "echo",
            description: "echo",
            input: { kind: "function", schema: z.object({}) },
            async execute() {
              executions++;
              return okResult("executed");
            },
          },
        ],
      },
    );
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await engine.whenIdle(conversation.id);
    expect(executions).toBe(0);
    expect(turnStatuses(events)).toEqual(["running", "failed"]);
    expect(toolResults(await store.listOwnedItems(conversation.id))).toMatchObject([
      { callId: "call", status: "error" },
    ]);
    expect((await store.listModelUsage(conversation.id)).map((row) => row.usage)).toEqual([
      firstUsage,
    ]);
  });

  it("pairs a recorded local call with interruption when its provider throws on abort", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let executed = false;
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [],
      async *stream(_request, signal) {
        yield { type: "tool_call", callId: "call", name: "echo", args: {} };
        entered();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        signal.throwIfAborted();
      },
    };
    const tool: Tool = {
      essential: true,
      name: "echo",
      description: "echo",
      input: { kind: "function", schema: z.object({}) },
      async execute() {
        executed = true;
        return okResult("ran");
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      tools: () => [tool],
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await started;
    await engine.deliver(conversation.id, noContent, "interrupt");
    await engine.whenIdle(conversation.id);
    expect(executed).toBe(false);
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
    expect(toolResults(await store.listOwnedItems(conversation.id))).toMatchObject([
      {
        callId: "call",
        status: "error",
        content: [{ type: "text", text: "interrupted: turn aborted by new input" }],
      },
    ]);
  });

  it("keeps a low cache warning in work history and out of later requests", async () => {
    const requests = [
      [20000, 8000],
      [20000, 16000],
      [16000, 1000],
      [20000, 0],
    ] as const;
    const provider = new RecordingProvider(
      requests.map(([inputTokens, cachedReadTokens]) => [
        { type: "message", content: [{ type: "text", text: "done" }] },
        {
          type: "completed",
          usage: { inputTokens, outputTokens: 1, cachedReadTokens },
        },
      ]),
    );
    const { store, engine } = setup([], { providers: () => [provider] });
    const { id } = await store.createConversation(newConversationInput(CONFIG));
    for (let i = 0; i < requests.length; i++) {
      await engine.deliver(id, userInput("go"));
      await engine.whenIdle(id);
    }
    const warnings = (await store.listActiveItems(id)).filter(
      (item) => item.type === "provider_output",
    );
    expect(warnings.map((item) => textOf(item.content))).toEqual([expect.stringContaining("40%")]);
    expect(provider.requests).toHaveLength(requests.length);
    expect(JSON.stringify(provider.requests)).not.toContain("40%");
  });

  it("persists display-only search hints without replay or extra model steps across reload, switching and compaction", async () => {
    const provider = Object.assign(
      new RecordingProvider([
        [
          { type: "text_delta", text: "preview", phase: "commentary" },
          { type: "provider_output", content: [{ type: "text", text: "Searched SECRET" }] },
          { type: "message", content: [{ type: "text", text: "finalized" }], phase: "commentary" },
          { type: "completed", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0 } },
        ],
        textStep("next"),
        textStep("summary"),
      ]),
      { providerOptions: Object.freeze({ webSearch: true }) },
    );
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await engine.whenIdle(conversation.id);
    expect(provider.requests).toHaveLength(1);
    expect(turnStatuses(events)).toEqual(["running", "completed"]);
    const items = await store.listOwnedItems(conversation.id);
    expect(shapeOf(items)).toEqual(["user:go", "provider:Searched SECRET", "assistant:finalized"]);
    expect(items.at(-1)).toMatchObject({ phase: "commentary" });
    const hint = items.find((item) => item.type === "provider_output")!;
    expect(await store.getProviderPayloads([hint.id])).toEqual([]);
    expect(
      textOf(
        fallbackCompaction({
          conversationId: conversation.id,
          purpose: "agent",

          tools: [],
          items: items
            .filter((item) => item.type !== "plugin_data" && item.type !== "provider_output")
            .map((item) => ({ item })),
        }),
      ),
    ).not.toContain("SECRET");
    await engine.deactivate(conversation.id);
    await engine.prepare(conversation.id);
    await engine.setModel(conversation.id, { provider: "fake", model: "fake-2" });
    await engine.deliver(conversation.id, userInput("again"));
    await engine.whenIdle(conversation.id);
    await expect(engine.compact(conversation.id)).resolves.toBe("compacted");
    expect(provider.requests).toHaveLength(3);
    for (const request of provider.requests) {
      expect(request.items.map(({ item }) => item.type)).not.toContain("provider_output");
      expect(JSON.stringify(request)).not.toContain("SECRET");
      expect(request.providerOptions).toEqual({ webSearch: true });
    }
    expect(provider.requests.at(-1)?.toolChoice).toBe("none");
    for (const row of await store.listModelUsage(conversation.id)) {
      expect((await store.getContextBuild(row.contextBuildId!))?.providerOptions).toEqual({
        webSearch: true,
      });
    }
  });

  it("drains received finalized output and accounting after cancellation without executing tools", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let executed = false;
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [],
      async *stream(_request, signal) {
        yield { type: "text_delta", text: "preview A" };
        entered();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "message", content: [{ type: "text", text: "A" }] };
        yield { type: "message", content: [{ type: "text", text: "B" }] };
        yield { type: "tool_call", callId: "call", name: "echo", args: {} };
        yield {
          type: "completed",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0 },
        };
      },
    };
    const tool: Tool = {
      essential: true,
      name: "echo",
      description: "echo",
      input: { kind: "function", schema: z.object({}) },
      async execute() {
        executed = true;
        return okResult("ran");
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      tools: () => [tool],
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await started;
    await engine.deliver(conversation.id, noContent, "interrupt");
    await engine.whenIdle(conversation.id);
    expect(executed).toBe(false);
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
    const items = await store.listOwnedItems(conversation.id);
    expect(
      items
        .filter((item) => item.type === "message" && item.role === "assistant")
        .map((item) => textOf(item.content)),
    ).toEqual(["A", "B"]);
    expect(toolResults(items)).toMatchObject([
      {
        callId: "call",
        status: "error",
        content: [{ type: "text", text: "interrupted: turn aborted by new input" }],
      },
    ]);
    expect(await store.listModelUsage(conversation.id)).toMatchObject([
      { usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
  });

  it("fails unfinished native search once without trying to resume it", async () => {
    const provider = new RecordingProvider([
      [
        { type: "provider_output", content: [{ type: "text", text: "Searching the web…" }] },
        {
          type: "completed",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0 },
          error: "native search incomplete",
        },
      ],
    ]);
    const { store, engine, events } = setup([], { providers: () => [provider] });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await engine.whenIdle(conversation.id);
    expect(provider.requests).toHaveLength(1);
    expect(turnStatuses(events)).toEqual(["running", "failed"]);
    expect(await store.listModelUsage(conversation.id)).toMatchObject([
      { usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    expect(
      await store.getProviderPayloads(
        (await store.listOwnedItems(conversation.id)).map((item) => item.id),
      ),
    ).toEqual([]);
  });

  it("keeps generic request history compacted by default and follows rewind when including older items", async () => {
    const snapshots: { current: readonly Item[]; full: readonly Item[] }[] = [];
    const { store, engine } = setup(
      [
        toolStep("first-request", "echo", {}),
        textStep("done"),
        toolStep("second-request", "echo", {}),
        textStep("done"),
      ],
      {
        toolMiddleware: () => [
          {
            id: "interaction",
            wrap: async (call, ctx, next) => {
              await ctx.request({ kind: "history-inspection" });
              return next(call);
            },
          },
        ],
        requestMiddleware: () => [
          {
            id: "inspect",
            wrap: async (_request, ctx) => {
              snapshots.push({
                current: await ctx.active(),
                full: await ctx.active({ includeCompacted: true }),
              });
              return {};
            },
          },
        ],
      },
    );
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    const turn = await store.createTurn(conversation.id);
    await store.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "old history" }],
    });
    const firstFold = await store.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "compaction",
      content: [{ type: "text", text: "first summary" }],
    });
    const secondFold = await store.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "compaction",
      content: [{ type: "text", text: "second summary" }],
    });
    await store.updateTurn(turn.id, "completed");
    await engine.deliver(conversation.id, userInput("inspect"));
    await engine.whenIdle(conversation.id);
    expect(snapshots[0]!.current[0]!.id).toBe(secondFold.id);
    expect(snapshots[0]!.full.map((item) => item.type)).toEqual([
      "message",
      "compaction",
      "compaction",
      "context",
      "message",
      "tool_call",
    ]);
    await engine.rewind(conversation.id, firstFold.id);
    await engine.deliver(conversation.id, userInput("inspect selected branch"));
    await engine.whenIdle(conversation.id);
    expect(snapshots[1]!.current[0]!.id).toBe(firstFold.id);
    expect(snapshots[1]!.full.map((item) => item.type)).toEqual([
      "message",
      "compaction",
      "context",
      "message",
      "tool_call",
    ]);
    expect(snapshots[1]!.full.some((item) => item.id === secondFold.id)).toBe(false);
    expect(JSON.stringify(snapshots[1]!.full)).not.toContain("first-request");
  });

  it("records forced context-assembly teardown as cancellation without constructing services", async () => {
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let constructed = false;
    const { store, engine, events } = setup([textStep("unused")], {
      services: () => [
        {
          key: "owned",
          for: () => {
            constructed = true;
            return {};
          },
        },
      ],
      contextItems: async (ctx) => {
        entered();
        await gate;
        ctx.service("owned");
        return [];
      },
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("go"));
    await waiting;
    const closing = engine.deactivate(conversation.id, { force: true });
    release();
    await closing;
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
    expect(constructed).toBe(false);
    expect(engine.conversationTreeState(conversation.id)).toEqual([]);
  });

  it("validates model config before capability-dependent tool construction", async () => {
    let capabilitiesCalled = false;
    const provider: ModelProvider = {
      provider: "fake",
      validateConfig: () => {
        throw new Error("invalid model selection");
      },
      capabilities: () => {
        capabilitiesCalled = true;
        return {
          contentTypes: ["text"],
          toolCalling: true,
          customToolInput: { supported: false, grammars: [] },
          preferredEditTool: "replace",
        };
      },
      listModels: () => [],
      stream() {
        throw new Error("unreachable");
      },
    };
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const engine = new Engine(
      store,
      new PluginHost([{ id: "fake", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const events: HarnessEvent[] = [];
    engine.subscribe({ onEvent: (event) => events.push(event) });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(capabilitiesCalled).toBe(false);
    expect(turnStatuses(events)).toContain("failed");
  });

  it("refuses idle-required deactivation while the root turn is running", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const provider = new GateProvider("partial");
    const engine = new Engine(
      store,
      new PluginHost([{ id: "fake", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("hello"));
    await provider.started;
    await expect(engine.deactivate(conv.id)).resolves.toEqual({ status: "busy" });

    provider.release();
    await engine.whenIdle(conv.id);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:hello",
      "assistant:partial",
    ]);
  });

  it("force-deactivates a running conversation tree and saves queued input without a turn", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const provider = new GateProvider("partial");
    const engine = new Engine(
      store,
      new PluginHost([{ id: "fake", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("first"));
    await provider.started;
    await engine.deliver(conv.id, userInput("queued"), "queue");
    await expect(engine.deactivate(conv.id, { force: true })).resolves.toEqual({
      status: "deactivated",
    });

    const history = await store.listOwnedItems(conv.id);
    expect(userTexts(history)).toEqual(["first", "queued"]);
    expect(history.at(-1)).toMatchObject({ type: "message", role: "user", turnId: null });
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
  });

  it("requires force to deactivate a conversation tree with a running descendant", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const provider = new GateProvider("child partial");
    const engine = new Engine(
      store,
      new PluginHost([{ id: "fake", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const root = await store.createConversation(newConversationInput(CONFIG));
    const child = await store.createConversation(newConversationInput(CONFIG));
    await engine.prepare(root.id);
    engine.registerChild(root.id, child.id);
    await engine.deliver(child.id, userInput("work"));
    await provider.started;

    await expect(engine.deactivate(root.id)).resolves.toEqual({ status: "busy" });
    await expect(engine.deactivate(root.id, { force: true })).resolves.toEqual({
      status: "deactivated",
    });

    expect(await store.getActiveTurn(child.id)).toBeUndefined();
  });

  it("uses plugin blockers only for graceful refusal and leaves cleanup to dispose", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const state = { blocked: true, disposed: false };
    const engine = new Engine(
      store,
      new PluginHost([
        {
          id: "lifecycle",
          providers: () => [new FakeProvider([])],
          services: () => [
            {
              key: "owned",
              for: () => state,
              blocksDeactivation: (service) => (service as typeof state).blocked,
              dispose: (service) => {
                (service as typeof state).disposed = true;
              },
            },
          ],
        },
      ]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.prepare(conversation.id);
    expect(engine.serviceFor(conversation.id, "owned")).toBe(state);

    await expect(engine.deactivate(conversation.id)).resolves.toEqual({ status: "busy" });
    expect(state.disposed).toBe(false);

    state.blocked = false;
    await expect(engine.deactivate(conversation.id)).resolves.toEqual({ status: "deactivated" });
    expect(state.disposed).toBe(true);
  });

  it("rejects explicit input regardless of origin while teardown is in progress", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    let release!: () => void;
    let started!: () => void;
    const disposing = new Promise<void>((resolve) => (release = resolve));
    const disposalStarted = new Promise<void>((resolve) => (started = resolve));
    const engine = new Engine(
      store,
      new PluginHost([
        {
          id: "fake",
          providers: () => [new FakeProvider([])],
          services: () => [
            {
              key: "execution",
              for: () => ({}),
              dispose: async () => {
                started();
                await disposing;
              },
            },
          ],
        },
      ]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.prepare(conv.id);

    const closing = engine.deactivate(conv.id);
    await disposalStarted;
    await expect(engine.deliver(conv.id, userInput("late"))).rejects.toThrow(
      "cannot deliver input during conversation deactivation",
    );
    await expect(
      engine.deliver(conv.id, {
        source: { kind: "plugin", pluginId: "subagent_send" },
        content: [{ type: "text", text: "message to parent" }],
      }),
    ).rejects.toThrow("cannot deliver input during conversation deactivation");
    release();
    await expect(closing).resolves.toEqual({ status: "deactivated" });
  });

  it("does not admit input cancelled while acquiring the runtime", async () => {
    const { engine, store } = setup([]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const controller = new AbortController();
    const delivery = engine.deliver(conv.id, userInput("assignment"), "send", controller.signal);
    controller.abort(new Error("caller interrupted"));
    await expect(delivery).rejects.toThrow("caller interrupted");
    await engine.whenIdle(conv.id);
    expect(await store.getLatestTurn(conv.id)).toBeUndefined();
    expect((await store.getConversation(conv.id))?.lastUsedAt).toBe(conv.createdAt);
  });

  it("ignores callbacks from a disposed activation after the same root reopens", async () => {
    let oldContext!: ToolMiddlewareContext;
    let oldRequestContext!: RequestMiddlewareContext;
    const { engine, store, events } = setup(
      [
        toolStep("capture", "capture", {}),
        textStep("first completed"),
        textStep("reopened completed"),
      ],
      {
        toolMiddleware: () => [
          {
            id: "capture-context",
            wrap: async (call, ctx, next) => {
              oldContext = ctx;
              await ctx.request({ kind: "audit.capture" });
              return next(call);
            },
          },
        ],
        requestMiddleware: () => [
          {
            id: "capture-request",
            wrap: async (_request, ctx) => {
              oldRequestContext = ctx;
              return {};
            },
          },
        ],
        tools: () => [
          {
            essential: true,
            name: "capture",
            description: "capture context",
            input: { kind: "function", schema: z.strictObject({}) },
            execute: async () => {
              return okResult("captured");
            },
          },
        ],
      },
    );
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("first"));
    await engine.whenIdle(conversation.id);
    await engine.deactivate(conversation.id);
    await engine.prepare(conversation.id);
    oldContext.deliver([{ type: "text", text: "stale completion" }]);
    oldContext.emit({ type: "audit.stale" });
    oldRequestContext.emit({ type: "audit.stale-request" });
    await expect(oldContext.request({ kind: "audit.stale-request" })).rejects.toThrow(
      "inactive runtime",
    );
    await engine.deliver(conversation.id, userInput("reopened"));
    await engine.whenIdle(conversation.id);
    expect(userTexts(await store.listActiveItems(conversation.id))).toEqual(["first", "reopened"]);
    expect(events.some((event) => event.type === "audit.stale")).toBe(false);
    expect(events.some((event) => event.type === "audit.stale-request")).toBe(false);
  });

  it("closes one root while another foreground turn remains running", async () => {
    const a = new GateProvider("A"),
      b = new GateProvider("B");
    const store = new InMemoryStore();
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => a.capabilities(),
      validateConfig: () => {},
      listModels: () => [],
      stream: (request, signal) =>
        (request.modelConfig.model === "a" ? a : b).stream(request, signal),
    };
    const engine = new Engine(
      store,
      new PluginHost([{ id: "fake", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const first = await store.createConversation(
      newConversationInput({ ...CONFIG, model: { provider: "fake", model: "a" } }),
    );
    const second = await store.createConversation(
      newConversationInput({ ...CONFIG, model: { provider: "fake", model: "b" } }),
    );
    await Promise.all([
      engine.deliver(first.id, userInput("A input")),
      engine.deliver(second.id, userInput("B input")),
    ]);
    await Promise.all([a.started, b.started]);
    await engine.deactivate(first.id, { force: true });
    expect(engine.conversationTreeState(second.id)[0]?.status).toBe("running");
    b.release();
    await engine.whenIdle(second.id);
    expect(shapeOf(await store.listActiveItems(second.id))).toEqual([
      "user:B input",
      "assistant:B",
    ]);
    await engine.deactivate(second.id);
  });

  it("deactivates one root without disturbing another loaded root", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const disposed: string[] = [];
    const engine = new Engine(
      store,
      new PluginHost([
        {
          id: "fake",
          providers: () => [new FakeProvider([textStep("still running")])],
          services: () => [
            {
              key: "owned",
              for: (conversation) => ({ conversationId: conversation.id }),
              dispose: (service) => {
                disposed.push((service as { conversationId: string }).conversationId);
              },
            },
          ],
        },
      ]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    const first = await store.createConversation(newConversationInput(CONFIG));
    const second = await store.createConversation(newConversationInput(CONFIG));
    await engine.prepare(first.id);
    await engine.prepare(second.id);
    const firstService = engine.serviceFor(first.id, "owned");
    const secondService = engine.serviceFor(second.id, "owned");

    await expect(engine.deactivate(first.id)).resolves.toEqual({ status: "deactivated" });
    expect(disposed).toEqual([first.id]);
    expect(engine.serviceFor(first.id, "owned")).toBeUndefined();
    expect(engine.serviceFor(second.id, "owned")).toBe(secondService);
    expect(secondService).not.toBe(firstService);

    await engine.deliver(second.id, userInput("continue"));
    await engine.whenIdle(second.id);
    expect(shapeOf(await store.listActiveItems(second.id))).toEqual([
      "user:continue",
      "assistant:still running",
    ]);
  });

  it("runs a tool-shaped turn end to end", async () => {
    const { store, engine, events } = setup([
      toolStep("call1", "echo", { x: 1 }),
      textStep("done"),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    expect(items.map((i) => i.type)).toEqual([
      "message",
      "context",
      "message",
      "tool_call",
      "tool_result",
      "message",
    ]);
    const [result] = toolResults(items);
    expect(result?.status).toBe("ok");
    expect(result?.content).toEqual([{ type: "text", text: JSON.stringify({ x: 1 }) }]);

    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
    expect(events.map((e) => e.type).filter((t) => t !== "inbox")).toEqual([
      "turn.status",
      "item.appended",
      "item.appended",
      "item.appended",
      "item.appended",
      "usage.changed",
      "item.appended",
      "text_delta",
      "item.appended",
      "usage.changed",
      "usage.changed",
      "turn.status",
    ]);
  });

  it("appends exactly one tool_result per tool_call", async () => {
    const twoCalls: FakeStep = [
      { type: "tool_call", callId: "c1", name: "echo", args: { a: 1 } },
      { type: "tool_call", callId: "c2", name: "echo", args: { b: 2 } },
      {
        type: "completed",
        usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 },
      },
    ];
    const { store, engine } = setup([twoCalls, textStep("ok")]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const calls = toolCalls(items);
    const results = toolResults(items);
    expect(results.length).toBe(calls.length);
    for (const call of calls) {
      expect(results.filter((r) => r.callId === call.callId)).toHaveLength(1);
    }
  });

  it("round-trips a provider reasoning payload onto its item", async () => {
    const { store, engine } = setup([
      textStep("hi", {
        provider: "fake",
        model: "fake-1",
        type: "reasoning",
        version: 1,
        payload: { enc: "x" },
      }),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const assistant = items.find((i) => i.type === "message" && i.role === "assistant");
    expect(assistant).toBeDefined();
    const payloads = await store.getProviderPayloads([assistant!.id]);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.itemId).toBe(assistant!.id);
    expect(payloads[0]?.payload).toEqual({ enc: "x" });
  });

  it("re-attaches a stored payload onto its item in the next turn's build", async () => {
    const provider = new RecordingProvider([
      textStep("hi", {
        provider: "fake",
        model: "fake-1",
        type: "reasoning",
        version: 1,
        payload: { enc: "x" },
      }),
      textStep("bye"),
    ]);
    const { store, engine } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);
    await engine.deliver(conv.id, userInput("second"));
    await engine.whenIdle(conv.id);

    // The second turn's build carries the first turn's assistant payload, paired to its item.
    const assistant = provider.requests[1]!.items.find(
      (i) => i.item.type === "message" && i.item.role === "assistant",
    );
    expect(assistant?.payload?.payload).toEqual({ enc: "x" });
  });

  it("stores a reasoning item with its summary, opaque payload, and stream events", async () => {
    const reasoningPayload = {
      provider: "fake",
      model: "fake-1",
      type: "reasoning",
      version: 1,
      payload: { encryptedContent: "BLOB" },
    };
    const { store, engine, events } = setup([
      reasoningStep("thinking it through", { payload: reasoningPayload }),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const reasoning = items.find((i) => i.type === "reasoning");
    if (reasoning?.type !== "reasoning") throw new Error("expected a reasoning item");
    expect(textOf(reasoning.content)).toBe("thinking it through");

    // The opaque blob round-trips, bound to the reasoning item itself.
    const payloads = await store.getProviderPayloads([reasoning.id]);
    expect(payloads[0]?.payload).toEqual({ encryptedContent: "BLOB" });

    // Reasoning streams (delta) and commits (item) like ordinary output.
    expect(events.filter(isKernelEvent).map((e) => e.type)).toContain("reasoning_delta");
    expect(
      events.some(
        (event) =>
          isKernelEvent(event) && event.type === "item.appended" && event.item.type === "reasoning",
      ),
    ).toBe(true);
  });

  it("preserves emission order: reasoning → text → call", async () => {
    const { store, engine } = setup([
      interleavedStep([
        { reasoning: "ponder" },
        "answer: ",
        { callId: "c1", name: "echo", args: {} },
      ]),
      textStep("done"),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    expect(shapeOf(items)).toEqual([
      "user:hello",
      "reasoning:ponder",
      "assistant:answer: ",
      "call:c1",
      "result:c1",
      "assistant:done",
    ]);
  });

  it("binds a per-item payload carried on a tool_call", async () => {
    const callPayload = {
      provider: "fake",
      model: "fake-1",
      type: "tool_call",
      version: 1,
      payload: { sig: "S" },
    };
    const { store, engine } = setup([
      interleavedStep([{ callId: "c1", name: "echo", args: {}, payload: callPayload }]),
      textStep("done"),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const call = items.find((i) => i.type === "tool_call");
    const payloads = await store.getProviderPayloads([call!.id]);
    expect(payloads[0]?.payload).toEqual({ sig: "S" });
  });

  it("completes a turn longer than the old 100-step cap without a step limit", async () => {
    const steps: FakeStep[] = Array.from({ length: 150 }, (_, i) =>
      toolStep(`c${i}`, "echo", { i }),
    );
    steps.push(textStep("done"));
    const { store, engine, events } = setup(steps);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    expect(turnStatuses(events)).toEqual(["running", "completed"]);
    const items = await store.listOwnedItems(conv.id);
    expect(items.filter((i) => i.type === "tool_call")).toHaveLength(150);
    expect(items.filter((i) => i.type === "tool_result")).toHaveLength(150);
  });
});

describe("Engine — delivery seam", () => {
  it("rejects a failed recency write before admitting or executing the input", async () => {
    const { store, engine, events } = setup([]);
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    vi.spyOn(store, "recordUserInput").mockImplementation(() => {
      throw new Error("recency write failed");
    });
    await expect(engine.deliver(conversation.id, userInput("hello"))).rejects.toThrow(
      "recency write failed",
    );
    await engine.whenIdle(conversation.id);
    expect(await store.listOwnedItems(conversation.id)).toEqual([]);
    expect(turnStatuses(events)).toEqual([]);
    expect((await store.getConversation(conversation.id))?.lastUsedAt).toBe(conversation.createdAt);
  });

  it("changes recency only for nonempty user input, including queued input", async () => {
    const provider = new GateProvider("done");
    const { store, engine } = setup([], { providers: () => [provider] });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.prepare(conversation.id);
    expect((await store.getConversation(conversation.id))?.lastUsedAt).toBe(conversation.createdAt);
    await engine.deliver(conversation.id, userInput("first"));
    const first = (await store.getConversation(conversation.id))!.lastUsedAt;
    await engine.deliver(conversation.id, userInput("queued"), "queue");
    const queued = (await store.getConversation(conversation.id))!.lastUsedAt;
    expect(queued).toBeGreaterThan(first);
    await engine.deliver(
      conversation.id,
      {
        source: { kind: "plugin", pluginId: "activity" },
        content: [{ type: "text", text: "completed" }],
      },
      "queue",
    );
    expect((await store.getConversation(conversation.id))?.lastUsedAt).toBe(queued);
    await engine.deliver(conversation.id, { source: { kind: "user" }, content: [] }, "interrupt");
    provider.release();
    await engine.whenIdle(conversation.id);
    expect((await store.getConversation(conversation.id))?.lastUsedAt).toBe(queued);
  });

  it("runs two rapid sends as two turns, in order", async () => {
    const { store, engine, events } = setup([textStep("one"), textStep("two")]);
    const conv = await store.createConversation(newConversationInput(CONFIG));

    // Deliver twice without awaiting idle between: the second lands in the
    // inbox and runs after the first — never as a second concurrent turn.
    await Promise.all([
      engine.deliver(conv.id, userInput("first")),
      engine.deliver(conv.id, userInput("second")),
    ]);
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    expect(userTexts(items)).toEqual(["first", "second"]);

    expect(turnStatuses(events).filter((s) => s === "completed")).toHaveLength(2);
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
  });

  it("forwards a plugin event emitted by a tool onto the stream", async () => {
    const emitTool: Tool = {
      essential: true,
      name: "emit",
      description: "emits a note",
      input: { kind: "function", schema: z.unknown() },
      async execute(_args, ctx) {
        ctx.emit({ type: "demo.note", text: "from tool" });
        return { forModel: [{ type: "text", text: "ok" }], status: "ok" };
      },
    };
    const { store, engine, events } = setup([toolStep("c1", "emit", {}), textStep("done")], {
      tools: () => [emitTool],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    const plugin = events.find((e) => !isKernelEvent(e));
    expect(plugin).toMatchObject({ type: "demo.note", text: "from tool" });
  });

  it("marks the turn failed when the provider stream is malformed", async () => {
    const { store, engine, events } = setup([[{ type: "text_delta", text: "oops" }]]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("x"));
    await engine.whenIdle(conv.id);

    const failed = events
      .filter(isKernelEvent)
      .find((e) => e.type === "turn.status" && e.status === "failed");
    expect(failed?.type).toBe("turn.status");
    const error = failed?.type === "turn.status" ? failed.error : undefined;
    expect(error).toMatch(/without a 'completed'/);
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
  });

  it("starts a turn from plugin-sourced input", async () => {
    const { store, engine, events } = setup([textStep("hi")]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, {
      source: { kind: "plugin", pluginId: "demo" },
      content: [{ type: "text", text: "ping" }],
    });
    await engine.whenIdle(conv.id);

    expect(userTexts(await store.listOwnedItems(conv.id))).toEqual(["ping"]);
    expect(turnStatuses(events).filter((s) => s === "completed")).toHaveLength(1);
  });

  it("runs input that arrives during a live turn as the next turn", async () => {
    const gate = new GateTool();
    const { store, engine, events } = setup(
      [toolStep("c1", "gate", {}), textStep("a"), textStep("b")],
      {
        tools: () => [gate],
      },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await gate.started;
    await engine.deliver(conv.id, userInput("second")); // arrives while busy → next turn
    gate.release();
    await engine.whenIdle(conv.id);

    expect(userTexts(await store.listOwnedItems(conv.id))).toEqual(["first", "second"]);
    expect(turnStatuses(events).filter((s) => s === "completed")).toHaveLength(2);
  });
});

describe("Engine — scoped subscription", () => {
  it("delivers only the scoped conversation's events; an unscoped observer sees all", async () => {
    const { store, engine } = setup([textStep("a"), textStep("b")]);
    const convA = await store.createConversation(newConversationInput(CONFIG));
    const convB = await store.createConversation(newConversationInput(CONFIG));

    const all: HarnessEvent[] = [];
    const onlyA: HarnessEvent[] = [];
    engine.subscribe({ onEvent: (e) => all.push(e) });
    engine.subscribe({ onEvent: (e) => onlyA.push(e) }, convA.id);

    await engine.deliver(convA.id, userInput("hi A"));
    await engine.whenIdle(convA.id);
    await engine.deliver(convB.id, userInput("hi B"));
    await engine.whenIdle(convB.id);

    // The scoped observer saw A's events and none of B's.
    expect(onlyA.length).toBeGreaterThan(0);
    expect(onlyA.every((e) => conversationOf(e) === convA.id)).toBe(true);
    // The unscoped observer saw both conversations.
    expect(all.some((e) => conversationOf(e) === convA.id)).toBe(true);
    expect(all.some((e) => conversationOf(e) === convB.id)).toBe(true);
  });
});

describe("Engine — interleaving order", () => {
  it("writes interleaved text and calls in emission order", async () => {
    const { store, engine } = setup([
      interleavedStep([
        "text1",
        { callId: "A", name: "echo", args: { a: 1 } },
        "text2",
        { callId: "B", name: "echo", args: { b: 2 } },
      ]),
      textStep("done"),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    // Content in emission order; both results land after the assistant content run.
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "assistant:text1",
      "call:A",
      "assistant:text2",
      "call:B",
      "result:A",
      "result:B",
      "assistant:done",
    ]);
  });
});

describe("Engine — steering and queueing", () => {
  it.each(["queue", "steer"] as const)(
    "preserves plugin origin without changing %s delivery",
    async (intent) => {
      const gate = new GateTool();
      const { store, engine, events } = setup(
        [toolStep("c1", "gate", {}), textStep("done"), textStep("next")],
        { tools: () => [gate] },
      );
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("go"));
      await gate.started;
      const source = { kind: "plugin" as const, pluginId: "activity" };
      await engine.deliver(
        conv.id,
        { source, content: userInput("background result").content },
        intent,
      );
      const pending = [{ source, intent, text: "background result" }];
      expect(engine.conversationTreeState(conv.id)[0]?.pendingInput).toEqual(pending);
      expect(
        events.filter(isKernelEvent).findLast((event) => event.type === "inbox"),
      ).toMatchObject({ pending });
      gate.release();
      await engine.whenIdle(conv.id);
      const messages = (await store.listActiveItems(conv.id)).filter(
        (item) => item.type === "message" && item.role === "user",
      );
      expect(messages).toMatchObject([
        { source: { kind: "user" }, content: userInput("go").content },
        { source, content: userInput("background result").content },
      ]);
      expect(messages[1]!.turnId === messages[0]!.turnId).toBe(intent === "steer");
    },
  );

  it("flushes pending steers into the running turn after a tool result", async () => {
    const gate = new GateTool();
    const { store, engine } = setup([toolStep("c1", "gate", {}), textStep("done")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, userInput("steer1"), "steer");
    await engine.deliver(conv.id, userInput("steer2"), "steer");
    gate.release();
    await engine.whenIdle(conv.id);

    // Both steers land after the tool result, in order, before the next step.
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "call:c1",
      "result:c1",
      "user:steer1",
      "user:steer2",
      "assistant:done",
    ]);
  });

  it("batches input queued during a turn into one next turn", async () => {
    const gate = new GateTool();
    const { store, engine, events } = setup(
      [toolStep("c1", "gate", {}), textStep("done"), textStep("done2")],
      { tools: () => [gate] },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, userInput("queued1"), "queue");
    await engine.deliver(conv.id, userInput("queued2"), "queue");
    await engine.deliver(conv.id, userInput("steerX"), "steer");
    gate.release();
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const userMsgs = items.filter(
      (i): i is Extract<Item, { type: "message" }> => i.type === "message" && i.role === "user",
    );
    const byText = (t: string) => userMsgs.find((m) => textOf(m.content) === t)!;

    // The steer flushed into turn 1 (same turn as the "go" seed).
    expect(byText("steerX").turnId).toBe(byText("go").turnId);
    // The two queued messages seed ONE later turn together.
    expect(byText("queued1").turnId).toBe(byText("queued2").turnId);
    expect(byText("queued1").turnId).not.toBe(byText("go").turnId);
    // Exactly two turns ran (not three).
    expect(turnStatuses(events).filter((s) => s === "completed")).toHaveLength(2);
  });

  it("emits an inbox snapshot reflecting pending input, empty once drained", async () => {
    const gate = new GateTool();
    const { store, engine, events } = setup([toolStep("c1", "gate", {}), textStep("done")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, userInput("queued"), "queue");
    const inboxes = (): { intent: string; text: string }[][] =>
      events
        .filter((e) => e.type === "inbox")
        .map((e) => (e as unknown as { pending: { intent: string; text: string }[] }).pending);
    // A queue-while-busy snapshot carries the pending entry.
    expect(inboxes().some((p) => p.some((d) => d.text === "queued" && d.intent === "queue"))).toBe(
      true,
    );
    // A plain `send` is never surfaced as pending — only queue/steer are.
    expect(inboxes().every((p) => p.every((d) => d.intent !== "send"))).toBe(true);
    gate.release();
    await engine.whenIdle(conv.id);
    // The last snapshot is empty: everything drained into turns.
    expect(inboxes().at(-1)).toEqual([]);
  });
});

describe("Engine — interrupt", () => {
  it("interrupts the identified turn without interrupting its queued successor", async () => {
    const first = new GateTool({ name: "first" });
    const next = new GateTool({ name: "next" });
    const { store, engine, events } = setup(
      [toolStep("a", "first", {}), toolStep("b", "next", {}), textStep("done")],
      { tools: () => [first, next] },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await first.started;
    const turn = (await store.getLatestTurn(conv.id))!;
    await engine.deliver(conv.id, userInput("next"), "queue");
    engine.interruptTurn(conv.id, turn.id);
    await next.started;
    engine.interruptTurn(conv.id, turn.id);
    next.release();
    first.release();
    await engine.whenIdle(conv.id);
    expect(turnStatuses(events)).toEqual(["running", "aborted", "running", "completed"]);
  });

  it("interrupts an in-flight tool, stays legal, runs the interrupt content next", async () => {
    const gate = new GateTool(); // ignores the signal — must be abandoned
    const { store, engine, events } = setup([toolStep("c1", "gate", {}), textStep("after")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, userInput("do this instead"), "interrupt");
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    // The abandoned call still has a (synthetic interrupted) result.
    const result = toolResults(items).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    // Every call is answered — transcript stays prompt-legal.
    const answered = new Set(toolResults(items).map((r) => r.callId));
    expect(toolCalls(items).every((c) => answered.has(c.callId))).toBe(true);
    // Turn 1 aborted; the interrupt content ran as turn 2 (completed).
    expect(turnStatuses(events)).toContain("aborted");
    expect(turnStatuses(events).filter((s) => s === "completed")).toHaveLength(1);
    expect(userTexts(items)).toContain("do this instead");
    gate.release(); // release the abandoned tool to avoid a dangling promise
  });

  it("overlaps adjacent opted-in tools and finishes each group before an exclusive call", async () => {
    const first = Object.assign(new GateTool({ name: "first" }), { parallelSafe: true });
    const second = Object.assign(new GateTool({ name: "second" }), { parallelSafe: true });
    const exclusive = new GateTool({ name: "exclusive" });
    const last = Object.assign(new GateTool({ name: "last" }), { parallelSafe: true });
    const tools = [first, second, exclusive, last];
    const exclusiveStart = vi.spyOn(exclusive, "execute");
    const lastStart = vi.spyOn(last, "execute");
    const { store, engine } = setup(
      [
        interleavedStep(tools.map(({ name }) => ({ name, callId: name, args: {} }))),
        textStep("done"),
      ],
      { tools: () => tools },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    try {
      await Promise.all([first.started, second.started]);
      second.release();
      await vi.waitFor(async () =>
        expect(toolResults(await store.listOwnedItems(conv.id)).map((r) => r.callId)).toEqual([
          "second",
        ]),
      );
      expect(exclusiveStart).not.toHaveBeenCalled();
      first.release();
      await exclusive.started;
      expect(toolResults(await store.listOwnedItems(conv.id)).map((r) => r.callId)).toEqual([
        "second",
        "first",
      ]);
      expect(lastStart).not.toHaveBeenCalled();
      exclusive.release();
      await last.started;
      expect(toolResults(await store.listOwnedItems(conv.id)).at(-1)?.callId).toBe("exclusive");
    } finally {
      for (const tool of tools) tool.release();
      await engine.whenIdle(conv.id);
    }
  });

  it("pairs concurrent and still-pending calls with interrupted results on abort", async () => {
    const gate = Object.assign(new GateTool({ name: "gate" }), { parallelSafe: true });
    const executing = vi.spyOn(gate, "execute");
    const ids = ["A", "B", "C", "D", "E"];
    const parallel = interleavedStep(ids.map((callId) => ({ callId, name: gate.name, args: {} })));
    const { store, engine, events } = setup([parallel, textStep("after")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await vi.waitFor(() => expect(executing).toHaveBeenCalledTimes(4));
    await engine.deliver(conv.id, userInput("redo"), "interrupt");
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    expect(executing).toHaveBeenCalledTimes(4);
    expect(
      toolCalls(items)
        .map((c) => c.callId)
        .sort(),
    ).toEqual(ids);
    expect(
      toolResults(items)
        .map((r) => r.callId)
        .sort(),
    ).toEqual(ids);
    expect(toolResults(items).every((r) => r.status === "error")).toBe(true);
    expect(turnStatuses(events)).toContain("aborted");
    gate.release();
  });

  it("cancels the stream and saves the partial assistant text", async () => {
    const provider = new GateProvider("hel");
    const { store, engine, events } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await provider.started; // "hel" streamed; provider now blocking before completed
    await engine.deliver(conv.id, noContent, "interrupt");
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    const assistant = items.find((i) => i.type === "message" && i.role === "assistant");
    expect(assistant && assistant.type === "message" ? textOf(assistant.content) : "").toBe("hel");
    expect(toolCalls(items)).toHaveLength(0); // nothing dangling
    expect(turnStatuses(events)).toContain("aborted");
  });

  it("cancels a cooperative tool promptly on interrupt", async () => {
    const gate = new GateTool({ honorSignal: true });
    const { store, engine, events } = setup([toolStep("c1", "gate", {}), textStep("after")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, noContent, "interrupt");
    await engine.whenIdle(conv.id); // resolves only if the cooperative tool stopped

    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    expect(turnStatuses(events)).toContain("aborted");
  });

  it("pure interrupt aborts with no follow-up turn", async () => {
    const gate = new GateTool();
    const { store, engine, events } = setup([toolStep("c1", "gate", {}), textStep("after")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    await engine.deliver(conv.id, noContent, "interrupt");
    await engine.whenIdle(conv.id);

    const statuses = turnStatuses(events);
    expect(statuses.filter((s) => s === "running")).toHaveLength(1); // only ever one turn
    expect(statuses).toContain("aborted");
    expect(statuses).not.toContain("completed");
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
    gate.release();
  });
});

/** A tool that records whether it ran — to assert a middleware did or didn't reach it. */
const makeProbe = (): { tool: Tool; state: { ran: boolean } } => {
  const state = { ran: false };
  const tool: Tool = {
    essential: true,
    name: "probe",
    description: "records execution",
    input: { kind: "function", schema: z.unknown() },
    async execute() {
      state.ran = true;
      return { forModel: [{ type: "text", text: "ran" }], status: "ok" };
    },
  };
  return { tool, state };
};

describe("Engine — tool middleware", () => {
  it("runs middlewares outermost-first and wraps the result on the way out", async () => {
    const order: string[] = [];
    const trace = (id: string): ToolMiddleware => ({
      id,
      async wrap(call, _ctx, next) {
        order.push(`${id}:in`);
        const result = await next(call);
        order.push(`${id}:out`);
        return result;
      },
    });
    const { store, engine } = setup([toolStep("c1", "echo", { x: 1 }), textStep("done")], {
      toolMiddleware: () => [trace("a"), trace("b")],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    // First registered is outermost: runs first inbound, last outbound.
    expect(order).toEqual(["a:in", "b:in", "b:out", "a:out"]);
  });

  it("lets a gating middleware deny without executing the tool", async () => {
    const { tool: probe, state } = makeProbe();
    const deny: ToolMiddleware = {
      id: "deny",
      async wrap() {
        return { forModel: [{ type: "text", text: "denied" }], status: "error" };
      },
    };
    const { store, engine } = setup([toolStep("c1", "probe", {}), textStep("done")], {
      tools: () => [probe],
      toolMiddleware: () => [deny],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    expect(textOf(result?.content ?? [])).toBe("denied");
    expect(state.ran).toBe(false);
  });

  it("lets a middleware call next more than once (retry)", async () => {
    let attempts = 0;
    const flaky: Tool = {
      essential: true,
      name: "flaky",
      description: "fails once",
      input: { kind: "function", schema: z.unknown() },
      async execute() {
        attempts++;
        return {
          forModel: [{ type: "text", text: String(attempts) }],
          status: attempts < 2 ? "error" : "ok",
        };
      },
    };
    const retry: ToolMiddleware = {
      id: "retry",
      async wrap(call, _ctx, next) {
        const first = await next(call);
        return first.status === "error" ? next(call) : first;
      },
    };
    const { store, engine } = setup([toolStep("c1", "flaky", {}), textStep("done")], {
      tools: () => [flaky],
      toolMiddleware: () => [retry],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(attempts).toBe(2);
    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("ok");
    expect(textOf(result?.content ?? [])).toBe("2");
  });
});

describe("Engine — tool scope", () => {
  it("withholds tools outside config.tools.allow and rejects a call to one as unknown", async () => {
    const { store, engine } = setup([toolStep("c1", "echo", {}), textStep("done")]);
    const conv = await store.createConversation(
      newConversationInput({ ...CONFIG, tools: { allow: ["read"] } }),
    );
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    // `echo` is contributed but withheld by the allow-list, so its call gets the unknown-tool result.
    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    expect(textOf(result?.content ?? [])).toBe("unknown tool: echo");
  });
});

/** Resolves with the first `request.created` raised on the engine's stream. */
const firstRequest = (engine: Engine): Promise<{ requestId: string; request: unknown }> =>
  new Promise((resolve) => {
    const unsubscribe = engine.subscribe({
      onEvent: (e) => {
        if (isKernelEvent(e) && e.type === "request.created") {
          unsubscribe();
          resolve({ requestId: e.requestId, request: e.request });
        }
      },
    });
  });

describe("Engine — request/respond", () => {
  it("round-trips an approval: request.created → respond(allow) → tool runs", async () => {
    const { store, engine, events } = setup([toolStep("c1", "echo", { x: 1 }), textStep("done")], {
      toolMiddleware: () => [approvalMiddleware((call) => call.name === "echo")],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const pending = firstRequest(engine);
    await engine.deliver(conv.id, userInput("go"));

    const { requestId, request } = await pending;
    expect(request).toMatchObject({ kind: "approval", call: { name: "echo" } });
    engine.respond(conv.id, requestId, { decision: "allow" });
    await engine.whenIdle(conv.id);

    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("ok");
    expect(result?.content).toEqual([{ type: "text", text: JSON.stringify({ x: 1 }) }]);
    const types = events.filter(isKernelEvent).map((e) => e.type);
    expect(types).toContain("request.created");
    expect(types).toContain("request.resolved");
  });

  it("denies via approval: respond(deny) yields an error result, tool not run", async () => {
    const { tool: probe, state } = makeProbe();
    const { store, engine } = setup([toolStep("c1", "probe", {}), textStep("done")], {
      tools: () => [probe],
      toolMiddleware: () => [approvalMiddleware(() => true)],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const pending = firstRequest(engine);
    await engine.deliver(conv.id, userInput("go"));

    const { requestId } = await pending;
    engine.respond(conv.id, requestId, { decision: "deny" });
    await engine.whenIdle(conv.id);

    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    expect(textOf(result?.content ?? [])).toContain("denied by approval");
    expect(state.ran).toBe(false);
  });

  it("interrupting a parked request settles it (no leak) with an interrupted result", async () => {
    const { store, engine, events } = setup([toolStep("c1", "echo", {}), textStep("after")], {
      toolMiddleware: () => [approvalMiddleware(() => true)],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const pending = firstRequest(engine);
    await engine.deliver(conv.id, userInput("go"));
    await pending;

    // Interrupt while the middleware is parked. If the parked promise leaked,
    // whenIdle would never resolve — so reaching here at all proves it settled.
    await engine.deliver(conv.id, noContent, "interrupt");
    await engine.whenIdle(conv.id);

    const result = toolResults(await store.listOwnedItems(conv.id)).find((r) => r.callId === "c1");
    expect(result?.status).toBe("error");
    expect(turnStatuses(events)).toContain("aborted");
    expect(events.filter(isKernelEvent).map((e) => e.type)).toContain("request.resolved");

    // A late respond for the cancelled request is a harmless no-op.
    expect(() => engine.respond(conv.id, "req_1", { decision: "allow" })).not.toThrow();
  });
});

/** Wraps a FakeProvider, recording the ModelRequest each step is asked to stream. */
class RecordingProvider implements ModelProvider {
  readonly provider = "fake";
  readonly requests: ModelRequest[] = [];
  readonly #inner: FakeProvider;

  constructor(
    steps: FakeStep[],
    private readonly limits?: {
      contextWindow?: number;
      maxOutputTokens?: number;
      maxInputTokens?: number;
    },
  ) {
    this.#inner = new FakeProvider(steps);
  }

  capabilities() {
    return this.#inner.capabilities();
  }

  validateConfig(): void {}

  listModels() {
    return this.limits
      ? [{ provider: "fake", model: "fake-1", ...this.limits }]
      : this.#inner.listModels();
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    yield* this.#inner.stream();
  }
}

/** Rejects requests that cannot fit their input and requested output in one response window. */
class CapacityProvider implements ModelProvider {
  readonly provider = "fake";
  readonly requests: ModelRequest[] = [];
  readonly budgets: Array<{ input: number; output: number }> = [];
  #cursor = 0;

  capabilities() {
    return {
      contentTypes: ["text"],
      toolCalling: true,
      customToolInput: { supported: false, grammars: [] },
      preferredEditTool: "replace" as const,
    };
  }

  validateConfig(): void {}

  listModels() {
    return [{ provider: "fake", model: "fake-1", contextWindow: 10_000, maxOutputTokens: 2_000 }];
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const input = this.#cursor === 0 ? 7_900 : auxiliaryPrompt(request) ? 8_000 : 100;
    const output = request.maxOutputTokens ?? 2_000;
    this.budgets.push({ input, output });
    if (input + output > 10_000) throw new ContextWindowExceededError();
    const step =
      this.#cursor++ === 0
        ? textStep("one", undefined, { inputTokens: input, outputTokens: 1, cachedReadTokens: 0 })
        : this.#cursor === 2
          ? textStep("capacity summary", undefined, {
              inputTokens: input,
              outputTokens: 1,
              cachedReadTokens: 0,
            })
          : textStep("done");
    for (const event of step) yield event;
  }
}

describe("Engine — rewind", () => {
  it("rewinds to an earlier item; the next turn branches off the abandoned tail", async () => {
    const provider = new RecordingProvider([textStep("one"), textStep("two"), textStep("three")]);
    const { store, engine } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);
    const afterTurn1 = await store.listActiveItems(conv.id);
    const rewindTarget = afterTurn1[afterTurn1.length - 1]!; // assistant "one"

    await engine.deliver(conv.id, userInput("second"));
    await engine.whenIdle(conv.id);

    await engine.rewind(conv.id, rewindTarget.id);
    await engine.deliver(conv.id, userInput("third"));
    await engine.whenIdle(conv.id);

    // The active chain branched off turn 1: the turn-2 items are gone from context,
    // but the raw log still retains them.
    expect(userTexts(await store.listActiveItems(conv.id))).toEqual(["first", "third"]);
    expect(userTexts(await store.listOwnedItems(conv.id))).toEqual(["first", "second", "third"]);

    // The post-rewind request never saw the abandoned branch.
    const lastRequest = provider.requests.at(-1)!;
    expect(userTexts(lastRequest.items.map((i) => i.item))).toEqual(["first", "third"]);
  });

  it("refuses to rewind while a turn is running", async () => {
    const gate = new GateTool();
    const { store, engine } = setup([toolStep("c1", "gate", {}), textStep("done")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;

    const [userMsg] = await store.listActiveItems(conv.id);
    await expect(engine.rewind(conv.id, userMsg!.id)).rejects.toThrow(/running/);

    gate.release();
    await engine.whenIdle(conv.id);
  });
});

const compactions = (items: (Item | import("@harness/protocol").InlineMessage)[]) =>
  items.filter((i): i is Extract<Item, { type: "compaction" }> => i.type === "compaction");

describe("Engine — compaction", () => {
  it.each([
    { maxOutputTokens: 1_048_576, requestLimit: 128_000 },
    { maxOutputTokens: 65_536, requestLimit: undefined },
    { maxOutputTokens: undefined, requestLimit: 128_000 },
  ])(
    "keeps short turns below the compaction trigger with output capacity $maxOutputTokens",
    async ({ maxOutputTokens, requestLimit }) => {
      const provider = new RecordingProvider([textStep("hello"), textStep("summary")], {
        maxInputTokens: 1_048_576,
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      });
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: modelCompaction }),
      });
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("hi"));
      await engine.whenIdle(conv.id);

      expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]?.maxOutputTokens).toBe(requestLimit);

      expect(await engine.compact(conv.id)).toBe("compacted");
      expect(provider.requests[1]?.maxOutputTokens).toBe(requestLimit);
    },
  );

  it.each([{}, { maxOutputTokens: 1000 }])(
    "does not invent an automatic threshold without an input or context bound %j",
    async (limits) => {
      const provider = new RecordingProvider([textStep("one"), textStep("two")], limits);
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
      });
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("first"));
      await engine.whenIdle(conv.id);
      await engine.deliver(conv.id, userInput("second"));
      await engine.whenIdle(conv.id);
      expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
      expect(
        (await store.summarizeModelUsage(conv.id)).agentContext?.compactionCapacity,
      ).toBeUndefined();
      await engine.compact(conv.id);
      expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(1);
    },
  );
  it.each([
    { advertised: undefined, canCap: true, threshold: 131_461, requestCap: 128_000 },
    { advertised: undefined, canCap: false, threshold: 131_461, requestCap: undefined },
    { advertised: 200_000, canCap: true, threshold: 131_461, requestCap: 128_000 },
    { advertised: 200_000, canCap: false, threshold: 60_901, requestCap: undefined },
  ])(
    "publishes the shared-window trigger with advertised output $advertised and request cap support $canCap",
    async ({ advertised, canCap, threshold, requestCap }) => {
      const provider = Object.assign(
        new RecordingProvider([textStep("first"), textStep("summary")], {
          contextWindow: 262_144,
          ...(advertised !== undefined && { maxOutputTokens: advertised }),
        }),
        { supportsMaxOutputTokens: canCap },
      );
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: modelCompaction }),
      });
      const { id } = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(id, userInput("short"));
      await engine.whenIdle(id);
      expect((await store.summarizeModelUsage(id)).agentContext?.compactionCapacity).toMatchObject({
        thresholdTokens: threshold,
      });
      expect(await engine.compact(id)).toBe("compacted");
      expect(provider.requests.map((request) => request.maxOutputTokens)).toEqual([
        requestCap,
        requestCap,
      ]);
    },
  );
  it("compacts immediately when the output reserve leaves no positive input allowance", async () => {
    const provider = new RecordingProvider([textStep("done")], {
      maxInputTokens: 1000,
      contextWindow: 2000,
    });
    const { engine, store } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: fakeCompaction({ over: 0 }) }),
      ...contextNoticesPlugin,
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("run"));
    await engine.whenIdle(conversation.id);
    expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(1);
    // Unknown output capacity defaults to the ceiling for budgeting, but the
    // actual shared window is smaller, so do not send an impossible output cap.
    expect(provider.requests[0]?.maxOutputTokens).toBeUndefined();
    expect(
      (await store.summarizeModelUsage(conversation.id)).agentContext?.compactionCapacity
        ?.thresholdTokens,
    ).toBe(0);
    const data = (await store.listOwnedItems(conversation.id)).find(
      (item) => item.type === "plugin_data" && item.plugin === contextNoticesPlugin.id,
    );
    expect(data).toMatchObject({ data: { warned: false } });
    expect(provider.requests[0]!.items.map(({ item }) => item.type)).toEqual([
      "message",
      "context",
      "compaction",
      "context",
    ]);
  });

  it.each(["visible", "hidden"] as const)(
    "counts %s request contributions according to what the agent will receive",
    async (visibility) => {
      const provider = new RecordingProvider([textStep("done")]);
      const large = "roster ".repeat(12_000);
      const { engine, store } = setup([], {
        providers: () => [provider],
        contextItems: async (_ctx, boundary) =>
          boundary.type !== "agentRequest"
            ? []
            : [
                {
                  type: "context",
                  key: "roster",
                  content: [{ type: "text", text: visibility === "visible" ? large : "available" }],
                  data: large,
                },
              ],
        policies: () => ({ compaction: fakeCompaction({ over: 0 }) }),
      });
      const { id } = await store.createConversation(
        newConversationInput({
          ...CONFIG,
          compaction: { thresholdTokens: 10_000 },
        }),
      );
      await engine.deliver(id, userInput("go"));
      await engine.whenIdle(id);
      const history = await store.listOwnedItems(id);
      expect(compactions(history)).toHaveLength(visibility === "visible" ? 1 : 0);
      const capacity = (await store.summarizeModelUsage(id)).agentContext?.compactionCapacity;
      expect(capacity?.thresholdTokens).toBe(10_000);
      expect(capacity!.estimatedTokens >= capacity!.thresholdTokens).toBe(visibility === "visible");
      // Never append an undelivered roster to the window being summarized, and never
      // refold indefinitely if the fresh roster alone is larger than the threshold.
      expect(
        history.filter((item) => item.type === "context" && item.key === "roster"),
      ).toHaveLength(1);
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]!.items.at(-1)?.item).toMatchObject({
        type: "context",
        key: "roster",
      });
    },
  );
  it.each([{}, { contextWindow: 200_000 }, { maxInputTokens: 8000 }, { maxOutputTokens: 1000 }])(
    "honors an explicit threshold with incomplete capacity metadata %j",
    async (limits) => {
      const provider = new RecordingProvider(
        [
          textStep("one", undefined, { inputTokens: 2000, outputTokens: 1, cachedReadTokens: 0 }),
          textStep("two"),
        ],
        limits,
      );
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
      });
      const conversation = await store.createConversation(
        newConversationInput({ ...CONFIG, compaction: { thresholdTokens: 1500 } }),
      );
      await engine.deliver(conversation.id, userInput("first"));
      await engine.whenIdle(conversation.id);
      await engine.deliver(conversation.id, userInput("second"));
      await engine.whenIdle(conversation.id);
      expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(1);
      expect(provider.requests[1]!.items.at(-1)!.item.type).toBe("compaction");
    },
  );
  it.each([
    { input: 7500, maxInput: 8000, configured: undefined, folds: 0 },
    { input: 8000, maxInput: 8000, configured: undefined, folds: 1 },
    { input: 6200, maxInput: 8000, configured: 6000, folds: 1 },
    { input: 6200, maxInput: 8000, configured: 20000, folds: 0 },
    { input: 8000, maxInput: undefined, configured: undefined, folds: 0 },
    { input: 9000, maxInput: undefined, configured: undefined, folds: 1 },
    { input: 8200, maxInput: 20000, configured: undefined, folds: 0 },
    { input: 9000, maxInput: 20000, configured: undefined, folds: 1 },
  ])(
    "compacts at the effective threshold for $input input tokens, max $maxInput, configured $configured",
    async ({ input, maxInput, configured, folds }) => {
      const provider = new RecordingProvider(
        [
          textStep("one", undefined, {
            inputTokens: input,
            outputTokens: 1,
            cachedReadTokens: Math.floor(input / 2),
          }),
          textStep("two"),
        ],
        {
          contextWindow: 10000,
          maxOutputTokens: 1000,
          ...(maxInput === undefined ? {} : { maxInputTokens: maxInput }),
        },
      );
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
      });
      const conv = await store.createConversation(
        newConversationInput({
          ...CONFIG,
          ...(configured === undefined ? {} : { compaction: { thresholdTokens: configured } }),
        }),
      );
      await engine.deliver(conv.id, userInput("first"));
      await engine.whenIdle(conv.id);
      await engine.deliver(conv.id, userInput("second"));
      await engine.whenIdle(conv.id);
      expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(folds);
    },
  );
  it.each([
    { maxInput: 8000, maxOutput: 1000, input: 7000, folds: 0 },
    { maxInput: 400000, maxOutput: 128000, input: 390000, folds: 0 },
    { maxInput: 400000, maxOutput: 128000, input: 393000, folds: 1 },
  ])(
    "uses independent limits $maxInput/$maxOutput for $input input tokens",
    async ({ maxInput, maxOutput, input, folds }) => {
      const provider = new RecordingProvider(
        [
          textStep("one", undefined, { inputTokens: input, outputTokens: 1, cachedReadTokens: 0 }),
          textStep("two"),
        ],
        { maxInputTokens: maxInput, maxOutputTokens: maxOutput },
      );
      const { engine, store } = setup([], {
        providers: () => [provider],
        policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
      });
      const conversation = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conversation.id, userInput("first"));
      await engine.whenIdle(conversation.id);
      await engine.deliver(conversation.id, userInput("second"));
      await engine.whenIdle(conversation.id);
      expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(folds);
    },
  );
  it.each([
    { bytes: 20, folds: 0 },
    { bytes: 12000, folds: 1 },
  ])(
    "counts $bytes bytes of appended tool output against the checkpoint",
    async ({ bytes, folds }) => {
      const provider = new RecordingProvider(
        [
          toolStep(
            "call",
            "echo",
            {},
            { inputTokens: 1000, outputTokens: 1, cachedReadTokens: 500 },
          ),
          textStep("done"),
        ],
        { contextWindow: 10000, maxOutputTokens: 1000 },
      );
      const tool = new EchoTool();
      vi.spyOn(tool, "execute").mockResolvedValue(okResult("x".repeat(bytes)));
      const { engine, store } = setup([], {
        providers: () => [provider],
        tools: () => [tool],
        policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
      });
      const conversation = await store.createConversation(
        newConversationInput({ ...CONFIG, compaction: { thresholdTokens: 3000 } }),
      );
      await engine.deliver(conversation.id, userInput("run"));
      await engine.whenIdle(conversation.id);
      expect(provider.requests).toHaveLength(2);
      expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(folds);
    },
  );

  it("compacts twice between tool steps in one turn without capacity metadata", async () => {
    const usage = { inputTokens: 1000, outputTokens: 1, cachedReadTokens: 0 };
    const provider = new RecordingProvider([
      toolStep("first", "echo", {}, usage),
      toolStep("second", "echo", {}, usage),
      textStep("done"),
    ]);
    const tool = new EchoTool();
    vi.spyOn(tool, "execute").mockResolvedValue(okResult("x".repeat(12000)));
    const { engine, store } = setup([], {
      providers: () => [provider],
      tools: () => [tool],
      policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
    });
    const conversation = await store.createConversation(
      newConversationInput({ ...CONFIG, compaction: { thresholdTokens: 3000 } }),
    );
    await engine.deliver(conversation.id, userInput("run"));
    await engine.whenIdle(conversation.id);
    expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(2);
    expect(provider.requests).toHaveLength(3);
    expect(
      provider.requests.slice(1).map((request) => request.items.map(({ item }) => item.type)),
    ).toEqual([
      ["message", "context", "compaction"],
      ["message", "context", "compaction"],
    ]);
  });

  it("does not reuse a context checkpoint from another model", async () => {
    const limits = { contextWindow: 10000, maxOutputTokens: 2000 };
    const provider = new RecordingProvider(
      [
        textStep("first", undefined, { inputTokens: 7900, outputTokens: 1, cachedReadTokens: 0 }),
        textStep("next"),
      ],
      limits,
    );
    vi.spyOn(provider, "listModels").mockReturnValue([
      { provider: "fake", model: "fake-1", ...limits },
      { provider: "fake", model: "fake-2", ...limits },
    ]);
    const { engine, store } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: fakeCompaction({ over: 1 }) }),
    });
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conversation.id, userInput("first"));
    await engine.whenIdle(conversation.id);
    await engine.setModel(conversation.id, { provider: "fake", model: "fake-2" });
    await engine.deliver(conversation.id, userInput("again"));
    await engine.whenIdle(conversation.id);
    expect(provider.requests.map((request) => request.modelConfig.model)).toEqual([
      "fake-1",
      "fake-2",
    ]);
    expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(0);
  });

  it.each([
    { reason: "changed provider options", previousSearch: false, inputTokensAreContext: undefined },
    { reason: "cumulative billing input", previousSearch: true, inputTokensAreContext: false },
  ])(
    "does not reuse a context checkpoint after $reason",
    async ({ previousSearch, inputTokensAreContext }) => {
      const limits = { contextWindow: 10_000, maxOutputTokens: 2_000 };
      const first = Object.assign(
        new RecordingProvider(
          [
            [
              { type: "message", content: [{ type: "text", text: "first" }] },
              {
                type: "completed",
                usage: { inputTokens: 7_900, outputTokens: 1, cachedReadTokens: 0 },
                ...(inputTokensAreContext === false ? { inputTokensAreContext: false } : {}),
              },
            ],
          ],
          limits,
        ),
        { providerOptions: Object.freeze({ webSearch: previousSearch }) },
      );
      const initial = setup([], {
        providers: () => [first],
        policies: () => ({ compaction: modelCompaction }),
      });
      const conversation = await initial.store.createConversation(newConversationInput(CONFIG));
      await initial.engine.deliver(conversation.id, userInput("first"));
      await initial.engine.whenIdle(conversation.id);
      await initial.engine.deactivate(conversation.id);
      const next = Object.assign(new RecordingProvider([textStep("next")], limits), {
        providerOptions: Object.freeze({ webSearch: true }),
      });
      const reopened = setup(
        [],
        { providers: () => [next], policies: () => ({ compaction: modelCompaction }) },
        initial.store,
      );
      await reopened.engine.deliver(conversation.id, userInput("again"));
      await reopened.engine.whenIdle(conversation.id);
      expect(turnStatuses(reopened.events)).toEqual(["running", "completed"]);
      expect(next.requests).toHaveLength(1);
      expect(compactions(await initial.store.listOwnedItems(conversation.id))).toHaveLength(0);
    },
  );

  it("rejects a second helper completion and retains the first accounting", async () => {
    const usage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0 };
    const { store, engine, events } = setup(
      [
        [
          { type: "completed", usage, error: "first terminal failure" },
          { type: "completed", usage: null },
        ],
      ],
      { policies: () => ({ compaction: modelCompaction }) },
    );
    const conversation = await store.createConversation(newConversationInput(CONFIG));
    const seed = await store.createTurn(conversation.id);
    await store.appendItem({
      conversationId: conversation.id,
      turnId: seed.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seed.id, "completed");
    await expect(engine.compact(conversation.id)).rejects.toThrow("after completed");
    expect(turnStatuses(events)).toEqual(["running", "failed"]);
    expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(0);
    expect((await store.listModelUsage(conversation.id)).map((row) => row.usage)).toEqual([usage]);
  });

  it("folds the context at the boundary and bounds later builds at the summary", async () => {
    const provider = new RecordingProvider(
      [
        textStep("one"),
        textStep("two", undefined, {
          inputTokens: 950,
          outputTokens: 1,
          cachedReadTokens: 0,
        }),
        textStep("three"),
        textStep("four"),
      ],
      { contextWindow: 1_100, maxOutputTokens: 100 },
    );
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: fakeCompaction({ over: 3 }) }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    for (const text of ["first", "second", "third", "fourth"]) {
      await engine.deliver(conv.id, userInput(text));
      await engine.whenIdle(conv.id);
    }

    // The usage checkpoint from turn two triggers a fold before the third response.
    const folds = compactions(await store.listOwnedItems(conv.id));
    expect(folds).toHaveLength(1);
    const summary = `compaction:${textOf(folds[0]!.content)}`;
    expect(
      events.filter(
        (event) =>
          isKernelEvent(event) &&
          event.type === "item.appended" &&
          event.item.type === "compaction",
      ),
    ).toHaveLength(1);

    // After the opening instructions, only the summary represents the old window.
    expect(shapeOf(provider.requests[2]!.items.map((i) => i.item))).toEqual([summary]);
    // The next turn's window is [summary, ...newer] and never re-folds.
    expect(shapeOf(provider.requests[3]!.items.map((i) => i.item))).toEqual([
      summary,
      "assistant:three",
      "user:fourth",
    ]);

    // The raw log keeps the full pre-compaction history.
    expect(userTexts(await store.listOwnedItems(conv.id))).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ]);
  });

  it("un-compacts on rewind past the summary, restoring full history in the build", async () => {
    const provider = new RecordingProvider(
      [
        textStep("A"),
        textStep("B", undefined, {
          inputTokens: 950,
          outputTokens: 1,
          cachedReadTokens: 0,
        }),
        textStep("C"),
        textStep("D"),
      ],
      { contextWindow: 1_100, maxOutputTokens: 100 },
    );
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: fakeCompaction({ over: 4 }) }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("a"));
    await engine.whenIdle(conv.id);
    const afterTurn1 = await store.listActiveItems(conv.id);
    const rewindTarget = afterTurn1[afterTurn1.length - 1]!; // assistant "A"

    for (const text of ["b", "c"]) {
      await engine.deliver(conv.id, userInput(text));
      await engine.whenIdle(conv.id);
    }
    expect(compactions(await store.listActiveItems(conv.id))).toHaveLength(1);

    await engine.rewind(conv.id, rewindTarget.id);
    await engine.deliver(conv.id, userInput("d"));
    await engine.whenIdle(conv.id);

    // The post-rewind branch excludes the abandoned summary; the build sees the
    // pre-compaction history verbatim again.
    const lastBuild = provider.requests.at(-1)!.items.map((i) => i.item);
    expect(compactions(lastBuild)).toHaveLength(0);
    expect(userTexts(lastBuild)).toEqual(["a", "d"]);
    // The summary still lives in the raw log, on the abandoned branch.
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(1);
  });

  it.each([0, 2])(
    "reports empty compaction text and %i tool calls without dispatching them",
    async (count) => {
      const usage = { inputTokens: 3000, outputTokens: 10, cachedReadTokens: 0 };
      const provider = new RecordingProvider([
        textStep("first", undefined, usage),
        [
          ...Array.from({ length: count }, (_, index): ModelStreamEvent => ({
            type: "tool_call",
            callId: `compact-${index}`,
            name: "echo",
            args: { privateArgument: "do not expose" },
          })),
          { type: "completed", usage },
        ],
      ]);
      const tool = new EchoTool();
      const execute = vi.spyOn(tool, "execute");
      const { engine, store, events } = setup([], {
        providers: () => [provider],
        tools: () => [tool],
        policies: () => ({ compaction: modelCompaction }),
      });
      const conversation = await store.createConversation(
        newConversationInput({ ...CONFIG, compaction: { thresholdTokens: 2000 } }),
      );
      await engine.deliver(conversation.id, userInput("first"));
      await engine.whenIdle(conversation.id);
      await engine.deliver(conversation.id, userInput("second"));
      await engine.whenIdle(conversation.id);
      const failed = events
        .filter(isKernelEvent)
        .find((event) => event.type === "turn.status" && event.status === "failed");
      expect(failed?.type === "turn.status" ? failed.error : undefined).toBe(
        `Error: compaction strategy returned no summary (empty text; ${count} tool calls)`,
      );
      expect(execute).not.toHaveBeenCalled();
      expect(compactions(await store.listOwnedItems(conversation.id))).toHaveLength(0);
      expect((await store.listModelUsage(conversation.id)).map((row) => row.purpose)).toEqual([
        "agent",
        "compaction",
      ]);
      expect(provider.requests).toHaveLength(2);
    },
  );

  it("uses the same request prefix, dispatches compaction tool calls, and continues", async () => {
    const priorPayload = {
      provider: "fake",
      model: "fake-1",
      type: "reasoning",
      version: 1,
      payload: { encrypted: "prior" },
    };
    const compactPayload = {
      provider: "fake",
      model: "fake-1",
      type: "reasoning",
      version: 1,
      payload: { encrypted: "compact" },
    };
    const provider = new RecordingProvider(
      [
        [
          {
            type: "reasoning",
            content: [{ type: "text", text: "prior thought" }],
            payload: priorPayload,
          },
          { type: "text_delta", text: "one" },
          { type: "message", content: [{ type: "text", text: "one" }] },
          {
            type: "completed",
            usage: { inputTokens: 8_000, outputTokens: 10, cachedReadTokens: 0 },
          },
        ],
        [
          {
            type: "reasoning",
            content: [{ type: "text", text: "compact thought" }],
            payload: compactPayload,
          },
          { type: "text_delta", text: "summary" },
          { type: "message", content: [{ type: "text", text: "summary" }] },
          { type: "tool_call", callId: "compact-call", name: "echo", args: { next: true } },
          {
            type: "completed",
            usage: { inputTokens: 1_250, outputTokens: 20, cachedReadTokens: 0 },
          },
        ],
        textStep("done"),
      ],
      { contextWindow: 10_000, maxOutputTokens: 2_000 },
    );
    const middlewarePrompts: Array<string | undefined> = [];
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
      modelMiddleware: () => [
        {
          id: "record-compaction",
          wrap(request, _ctx, next) {
            middlewarePrompts.push(auxiliaryPrompt(request));
            return next(request);
          },
        },
      ],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);
    await engine.deliver(conv.id, userInput("second"));
    await engine.whenIdle(conv.id);

    expect(provider.requests).toHaveLength(3);
    expect(middlewarePrompts).toEqual([undefined, expect.any(String), undefined]);
    const [normal, compact, continued] = provider.requests;
    expect(requestGuidance(compact)).toEqual(requestGuidance(normal));
    expect(compact!.tools).toEqual(normal!.tools);
    expect(auxiliaryPrompt(compact)).toBe(middlewarePrompts[1]);
    expect(compact!.items.find((entry) => entry.item.type === "reasoning")?.payload).toMatchObject(
      priorPayload,
    );
    expect(shapeOf(continued!.items.map((entry) => entry.item))).toEqual([
      "compaction:summary",
      "reasoning:compact thought",
      "call:compact-call",
      "result:compact-call",
    ]);
    expect(shapeOf(await store.listActiveItems(conv.id)).slice(-5)).toEqual([
      "compaction:summary",
      "reasoning:compact thought",
      "call:compact-call",
      "result:compact-call",
      "assistant:done",
    ]);
    const compactReasoning = (await store.listActiveItems(conv.id)).find(
      (item) => item.type === "reasoning" && textOf(item.content) === "compact thought",
    );
    expect(
      compactReasoning ? await store.getProviderPayloads([compactReasoning.id]) : [],
    ).toHaveLength(1);
  });

  it("manual compaction disables tools, commits only the summary, and does not continue", async () => {
    const provider = new RecordingProvider([
      textStep("one"),
      [
        { type: "reasoning", content: [{ type: "text", text: "summary reasoning" }] },
        ...textStep("manual summary"),
      ],
    ]);
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);

    await expect(engine.compact(conv.id)).resolves.toBe("compacted");

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]!.toolChoice).toBe("none");
    expect(provider.requests[1]!.tools).toEqual(provider.requests[0]!.tools);
    expect(shapeOf(compactedWindow(await store.listActiveItems(conv.id)))).toEqual([
      "compaction:manual summary",
    ]);
  });

  it("manual compaction no-ops on an empty conversation", async () => {
    const { store, engine } = setup([]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await expect(engine.compact(conv.id)).resolves.toBe("noop");
  });

  it("manual compaction rejects while a turn is running", async () => {
    const gate = new GateProvider("working");
    const { store, engine } = setup([], { providers: () => [gate] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await gate.started;

    await expect(engine.compact(conv.id)).rejects.toThrow(/while a turn is running/);

    gate.release();
    await engine.whenIdle(conv.id);
  });

  it("reserves the runtime before manual compaction performs its first store read", async () => {
    const provider = new RecordingProvider([
      textStep("seeded"),
      textStep("manual summary"),
      textStep("after queued delivery"),
    ]);
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("seed"));
    await engine.whenIdle(conv.id);

    const original = store.listActiveItems.bind(store);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    store.listActiveItems = async (id) => {
      if (first) {
        first = false;
        entered();
        await gate;
      }
      return original(id);
    };

    const compacting = engine.compact(conv.id);
    await blocked;
    await engine.deliver(conv.id, userInput("queued while compacting"));
    await expect(engine.compact(conv.id)).rejects.toThrow(/while a turn is running/);
    release();

    await expect(compacting).resolves.toBe("compacted");
    await engine.whenIdle(conv.id);
    expect(provider.requests).toHaveLength(3);
    expect(shapeOf(compactedWindow(await store.listActiveItems(conv.id)))).toEqual([
      "compaction:manual summary",
      "user:queued while compacting",
      "assistant:after queued delivery",
    ]);
  });

  it("enforces summary-only manual compaction for custom strategies", async () => {
    const { store, engine, events } = setup([textStep("seeded")], {
      policies: () => ({
        compaction: {
          async compact() {
            return {
              content: [{ type: "text" as const, text: "summary" }],
              outputItems: [
                { type: "tool_call" as const, callId: "forbidden", name: "echo", args: {} },
              ],
            };
          },
        },
      }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("seed"));
    await engine.whenIdle(conv.id);

    await expect(engine.compact(conv.id)).rejects.toThrow(/cannot emit tool calls/);
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
    expect(toolCalls(await store.listOwnedItems(conv.id))).toHaveLength(0);
    expect(turnStatuses(events).at(-1)).toBe("failed");
  });

  it("marks cancellation during manual model compaction as aborted", async () => {
    const gate = new GateProvider("partial summary");
    const { store, engine, events } = setup([], {
      providers: () => [gate],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    const compacting = engine.compact(conv.id);
    await gate.started;
    await engine.deliver(conv.id, noContent, "interrupt");

    await expect(compacting).rejects.toThrow(/turn aborted/);
    await engine.whenIdle(conv.id);
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
  });

  it("records unknown usage before a model-backed compaction terminal error", async () => {
    const { store, engine, events } = setup(
      [[{ type: "completed", usage: null, error: "summary truncated" }]],
      { policies: () => ({ compaction: modelCompaction }) },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    await expect(engine.compact(conv.id)).rejects.toThrow(/summary truncated/);
    expect((await store.listModelUsage(conv.id)).map((row) => row.usage)).toEqual([null]);
    expect(
      events.filter(isKernelEvent).find((event) => event.type === "usage.changed"),
    ).toMatchObject({
      type: "usage.changed",
      summary: { incomplete: true, cost: 0 },
    });
    expect(turnStatuses(events).at(-1)).toBe("failed");
  });

  it("validates an invoker model override before recording its context build", async () => {
    class CountingStore extends InMemoryStore {
      builds = 0;
      override async recordContextBuild(input: NewContextBuild) {
        this.builds += 1;
        return super.recordContextBuild(input);
      }
    }
    const provider: ModelProvider = {
      provider: "fake",
      validateConfig(config) {
        if (config.model !== "fake-1") throw new Error("invalid invoker model");
      },
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      listModels: () => [],
      stream() {
        throw new Error("unreachable");
      },
    };
    const store = new CountingStore(counterIdGenerator(), fixedClock());
    const { engine } = setup(
      [],
      {
        providers: () => [provider],
        policies: () => ({
          compaction: {
            async compact(input) {
              await input.models.invoke({
                items: [],
                modelConfig: { provider: "fake", model: "missing" },
              });
              return null;
            },
          },
        }),
      },
      store,
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    await expect(engine.compact(conv.id)).rejects.toThrow(/invalid invoker model/);
    expect(store.builds).toBe(0);
  });

  it("keeps the opening instruction and accepted input when first-turn context fails", async () => {
    let attempts = 0;
    const { engine, store, events } = setup([textStep("recovered")], {
      async contextItems() {
        if (!attempts++) throw new Error("instruction read failed");
        return [
          {
            type: "context",
            key: "recovery",
            content: [{ type: "text", text: "recovered guidance" }],
          },
        ];
      },
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    for (const input of ["first accepted", "retry"]) {
      await engine.deliver(conv.id, userInput(input));
      await engine.whenIdle(conv.id);
    }
    expect(turnStatuses(events)).toEqual(["running", "failed", "running", "completed"]);
    const items = await store.listActiveItems(conv.id);
    expect(items[0]).toMatchObject({ type: "message", role: "system" });
    expect(
      items.flatMap((item) =>
        item.type === "message" && item.role === "user" ? [textOf(item.content)] : [],
      ),
    ).toEqual(["first accepted", "retry"]);
    expect(
      items.some(
        (item) => item.type === "context" && textOf(item.content).includes("recovered guidance"),
      ),
    ).toBe(true);
  });

  it("fails and closes a manual turn when post-creation context setup throws", async () => {
    let contextReads = 0;
    const { store, engine, events } = setup([textStep("summary"), textStep("recovered")], {
      async contextItems() {
        if (contextReads++ === 0) throw new Error("context setup failed");
        return [];
      },
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    await expect(engine.compact(conv.id)).rejects.toThrow(/context setup failed/);
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();

    await engine.deliver(conv.id, userInput("retry normally"));
    await engine.whenIdle(conv.id);
    expect(turnStatuses(events)).toEqual(["running", "failed", "running", "completed"]);
  });

  it("does not commit a fold returned by a signal-ignoring strategy after cancellation", async () => {
    let started!: () => void;
    let release!: () => void;
    const strategyStarted = new Promise<void>((resolve) => (started = resolve));
    const strategyGate = new Promise<void>((resolve) => (release = resolve));
    const { store, engine, events } = setup([], {
      policies: () => ({
        compaction: {
          async compact() {
            started();
            await strategyGate;
            return { content: [{ type: "text" as const, text: "must not commit" }] };
          },
        },
      }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    const compacting = engine.compact(conv.id);
    await strategyStarted;
    await engine.deliver(conv.id, noContent, "interrupt");
    release();

    await expect(compacting).rejects.toThrow(/turn aborted/);
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
  });

  it("reports cancellation during context assembly as aborted rather than completed noop", async () => {
    let started!: () => void;
    let release!: () => void;
    const contextStarted = new Promise<void>((resolve) => (started = resolve));
    const contextGate = new Promise<void>((resolve) => (release = resolve));
    const { store, engine, events } = setup([textStep("summary")], {
      async contextItems() {
        started();
        await contextGate;
        return [];
      },
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const seedTurn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: seedTurn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "seed" }],
    });
    await store.updateTurn(seedTurn.id, "completed");

    const compacting = engine.compact(conv.id);
    await contextStarted;
    await engine.deliver(conv.id, noContent, "interrupt");
    release();

    await expect(compacting).rejects.toThrow(/turn aborted/);
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
    expect(turnStatuses(events)).toEqual(["running", "aborted"]);
  });

  it("uses a reduced compaction output allowance that fits the declared window", async () => {
    const provider = new CapacityProvider();
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);
    await engine.deliver(conv.id, userInput("second"));
    await engine.whenIdle(conv.id);

    expect(provider.requests).toHaveLength(3);
    expect(auxiliaryPrompt(provider.requests[1])).toBeTruthy();
    expect(provider.requests[1]!.maxOutputTokens).toBeLessThan(2_000);
    expect(provider.budgets.every(({ input, output }) => input + output <= 10_000)).toBe(true);
  });

  it("flushes a steer after a compaction-emitted tool before continuing", async () => {
    const gate = new GateTool();
    const provider = new RecordingProvider(
      [
        textStep("one", undefined, {
          inputTokens: 8_000,
          outputTokens: 1,
          cachedReadTokens: 0,
        }),
        [
          { type: "text_delta", text: "summary" },
          { type: "message", content: [{ type: "text", text: "summary" }] },
          { type: "tool_call", callId: "compact-gate", name: "gate", args: {} },
          {
            type: "completed",
            usage: { inputTokens: 8_100, outputTokens: 1, cachedReadTokens: 0 },
          },
        ],
        textStep("done"),
      ],
      { contextWindow: 10_000, maxOutputTokens: 2_000 },
    );
    const { store, engine } = setup([], {
      providers: () => [provider],
      tools: () => [gate],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);

    await engine.deliver(conv.id, userInput("second"));
    await gate.started;
    await engine.deliver(conv.id, userInput("steer now"), "steer");
    gate.release();
    await engine.whenIdle(conv.id);

    expect(shapeOf(provider.requests[2]!.items.map(({ item }) => item))).toEqual([
      "compaction:summary",
      "call:compact-gate",
      "result:compact-gate",
      "user:steer now",
    ]);
  });

  it("attempts at most one compaction before failing an irreducibly oversized request", async () => {
    let compactionCalls = 0;
    let providerCalls = 0;
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => undefined,
      listModels: () => [
        { provider: "fake", model: "fake-1", contextWindow: 1_000, maxOutputTokens: 200 },
      ],
      async *stream() {
        providerCalls++;
        yield await Promise.reject(new ContextWindowExceededError());
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      async contextItems(_ctx, boundary) {
        if (boundary.type !== "window") return [];
        return [
          { type: "context", key: "large", content: [{ type: "text", text: "x".repeat(4_000) }] },
        ];
      },
      policies: () => ({
        compaction: {
          async compact() {
            compactionCalls++;
            return { content: [{ type: "text" as const, text: "summary" }] };
          },
        },
      }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(compactionCalls).toBe(1);
    expect(providerCalls).toBe(1);
    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(1);
    expect(turnStatuses(events)).toEqual(["running", "failed"]);
  });

  it("does not fold active history for an unrelated automatic strategy failure", async () => {
    const provider = new RecordingProvider(
      [
        textStep("one", undefined, {
          inputTokens: 8_000,
          outputTokens: 1,
          cachedReadTokens: 0,
        }),
      ],
      { contextWindow: 10_000, maxOutputTokens: 2_000 },
    );
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      policies: () => ({
        compaction: {
          async compact() {
            throw new Error("authentication failed");
          },
        },
      }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("first"));
    await engine.whenIdle(conv.id);
    const before = await store.listActiveItems(conv.id);

    await engine.deliver(conv.id, userInput("second"));
    await engine.whenIdle(conv.id);

    expect(compactions(await store.listOwnedItems(conv.id))).toHaveLength(0);
    expect((await store.listActiveItems(conv.id)).slice(0, before.length)).toEqual(before);
    expect(turnStatuses(events).at(-1)).toBe("failed");
  });

  it.each([false, true])(
    "compacts and retries once after a typed context overflow (hint: %s)",
    async (hint) => {
      const requests: ModelRequest[] = [];
      let cursor = 0;
      const provider: ModelProvider = {
        provider: "fake",
        capabilities: () => ({
          contentTypes: ["text"],
          toolCalling: true,
          customToolInput: { supported: false, grammars: [] },
          preferredEditTool: "replace",
        }),
        validateConfig: () => undefined,
        listModels: () => [],
        async *stream(request) {
          requests.push(request);
          if (cursor++ === 0) {
            if (hint)
              yield {
                type: "provider_output",
                content: [{ type: "text", text: "Search activity" }],
              };
            throw new ContextWindowExceededError();
          }
          const step =
            cursor === 2
              ? [
                  ...textStep("overflow summary").slice(0, -1),
                  ...toolStep("after-overflow", "echo", {}),
                ]
              : textStep("recovered");
          for (const event of step) yield event;
        },
      };
      let compactorHead: Item["id"] | undefined;
      const { store, engine, events } = setup([], {
        providers: () => [provider],
        contextItems: async (_ctx, boundary) =>
          boundary.type === "agentRequest" ? [{ type: "plugin_data", data: "selected" }] : [],
        toolMiddleware: () => [
          {
            id: "capture-compactor-head",
            wrap: (call, ctx, next) => {
              compactorHead = ctx.requestHead;
              return next(call);
            },
          },
        ],
        policies: () => ({ compaction: modelCompaction }),
      });
      const conv = await store.createConversation(newConversationInput(CONFIG));

      await engine.deliver(conv.id, userInput("large"));
      await engine.whenIdle(conv.id);

      expect(requests).toHaveLength(3);
      expect(
        requests.every(
          (request) =>
            !request.items.map(({ item }) => String(item.type)).includes("provider_output"),
        ),
      ).toBe(true);
      const history = await store.listActiveItems(conv.id);
      // The overflow compactor consumes the already-selected request (including its invisible
      // companion), not the post-overflow diagnostic, its own summary, or its continuation call.
      expect(history.find((item) => item.id === compactorHead)).toMatchObject({
        type: "plugin_data",
        data: "selected",
        parent: requests[0]!.items.at(-1)!.item.id,
      });
      expect(shapeOf(compactedWindow(history))).toEqual([
        "compaction:overflow summary",
        "call:after-overflow",
        "result:after-overflow",
        "plugin_data",
        "assistant:recovered",
      ]);
      expect(turnStatuses(events)).toEqual(["running", "completed"]);
    },
  );

  it("materializes a deterministic fallback when the compaction call also overflows", async () => {
    const requests: ModelRequest[] = [];
    let cursor = 0;
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => undefined,
      listModels: () => [],
      async *stream(request) {
        requests.push(request);
        if (cursor++ < 2) throw new ContextWindowExceededError();
        for (const event of textStep("recovered")) yield event;
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("too large for either model call"));
    await engine.whenIdle(conv.id);

    expect(requests).toHaveLength(3);
    const [fold] = compactions(await store.listOwnedItems(conv.id));
    expect(fold && textOf(fold.content)).toMatch(/deterministic fallback/);
    expect(shapeOf(compactedWindow(await store.listActiveItems(conv.id))).at(-1)).toBe(
      "assistant:recovered",
    );
    expect(turnStatuses(events)).toEqual(["running", "completed"]);
  });
});

describe("reconcileConversation", () => {
  it("does not let an inherited result answer a fork-owned dangling call", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const source = await store.createConversation(newConversationInput(CONFIG));
    const old = await store.createTurn(source.id);
    await store.appendItem({
      conversationId: source.id,
      turnId: old.id,
      type: "tool_call",
      callId: "same",
      name: "echo",
      args: {},
    });
    await store.appendItem({
      conversationId: source.id,
      turnId: old.id,
      type: "tool_result",
      callId: "same",
      status: "ok",
      content: [{ type: "text", text: "old" }],
    });
    const user = await store.appendItem({
      conversationId: source.id,
      turnId: old.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "fork" }],
    });
    const fork = await store.forkConversation(source.id, user.id, {});
    const fresh = await store.createTurn(fork.id);
    await store.appendItem({
      conversationId: fork.id,
      turnId: fresh.id,
      type: "tool_call",
      callId: "same",
      name: "echo",
      args: {},
    });
    await reconcileConversation(store, fork.id);
    expect(toolResults(await store.listOwnedItems(fork.id))).toMatchObject([
      { callId: "same", status: "error" },
    ]);
    expect(toolResults(await store.listOwnedItems(source.id))).toMatchObject([
      { callId: "same", status: "ok" },
    ]);
  });
  it("closes a dangling tool_call and fails the turn", async () => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const turn = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: turn.id,
      type: "tool_call",
      callId: "x",
      name: "echo",
      args: {},
    });

    await reconcileConversation(store, conv.id);

    const items = await store.listOwnedItems(conv.id);
    const [result] = toolResults(items);
    expect(result?.callId).toBe("x");
    expect(result?.status).toBe("error");
    // transcript is prompt-legal: no tool_call without a result
    const answered = new Set(toolResults(items).map((r) => r.callId));
    expect(toolCalls(items).every((c) => answered.has(c.callId))).toBe(true);
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
  });
});

describe("Engine — crash reconciliation on load", () => {
  it("un-wedges a crashed conversation on first touch and continues", async () => {
    // Simulate a crash: a turn left `running` with a dangling tool_call (no result).
    // Without on-load reconcile, the stale `running` turn makes `createTurn` throw
    // forever — the conversation is permanently wedged.
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const conv = await store.createConversation(newConversationInput(CONFIG));
    const stale = await store.createTurn(conv.id);
    await store.appendItem({
      conversationId: conv.id,
      turnId: stale.id,
      type: "tool_call",
      callId: "stuck",
      name: "echo",
      args: {},
    });

    // A fresh Engine over the same store (a new process reopening the conversation).
    const { engine, events } = setup([textStep("recovered")], undefined, store);
    await engine.deliver(conv.id, userInput("resume"));
    await engine.whenIdle(conv.id);

    // The dangling call is closed with the synthetic error result, the stale turn is
    // gone (failed), and a brand-new turn ran to completion on top of the repaired log.
    const items = await store.listOwnedItems(conv.id);
    const [result] = toolResults(items);
    expect(result?.callId).toBe("stuck");
    expect(result?.status).toBe("error");
    expect(textOf(result?.content ?? [])).toBe("interrupted: session ended");
    expect(result?.annotations).toBeUndefined();
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
    expect(turnStatuses(events)).toContain("completed");
    expect(shapeOf(items)).toEqual([
      "call:stuck",
      "result:stuck",
      "user:resume",
      "assistant:recovered",
    ]);
  });

  it("is a no-op on a clean conversation", async () => {
    const { store, engine, events } = setup([textStep("hi")]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("hello"));
    await engine.whenIdle(conv.id);

    // Reconcile must not synthesize results or fail the live turn on a clean log.
    const items = await store.listOwnedItems(conv.id);
    expect(toolResults(items)).toHaveLength(0);
    expect(turnStatuses(events)).toEqual(["running", "completed"]);
    expect(await store.getActiveTurn(conv.id)).toBeUndefined();
  });
});

/** Records the model of every request it serves, so a test can see what each turn used. */
class CatalogProvider implements ModelProvider {
  readonly provider = "rec";
  readonly seen: string[] = [];
  capabilities() {
    return {
      contentTypes: ["text"],
      toolCalling: false,
      customToolInput: { supported: false, grammars: [] },
      preferredEditTool: "replace" as const,
    };
  }
  validateConfig(config: ModelConfig): void {
    if (config.model !== "m1" && config.model !== "m2") throw new Error("unknown recording model");
    if (config.preset && config.preset !== "high") throw new Error("unknown recording preset");
  }
  listModels() {
    return [
      { provider: "rec", model: "m1", presets: [{ value: "high" }] },
      { provider: "rec", model: "m2", presets: [{ value: "high" }] },
    ];
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(request.modelConfig.model);
    yield { type: "text_delta", text: "ok" };
    yield { type: "message", content: [{ type: "text", text: "ok" }] };
    yield {
      type: "completed",
      usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 },
    };
  }
}

function recordingSetup() {
  const provider = new CatalogProvider();
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const engine = new Engine(
    store,
    new PluginHost([{ id: "rec", providers: () => [provider] }]),
    testConfigResolver(),
    unusedCodeEvaluator,
  );
  const events: HarnessEvent[] = [];
  engine.subscribe({ onEvent: (e) => events.push(e) });
  return { provider, store, engine, events };
}

const recConfig = { instructions: "", model: { provider: "rec", model: "m1" } };

/** Injects a keyed context item the first time `echo` is called; dedups by scanning
 *  the active window. */
const injector =
  (key: string, text: string): NonNullable<Plugin["contextItems"]> =>
  async (ctx, boundary) =>
    boundary.type === "tools" &&
    boundary.calls.some((call) => call.name === "echo") &&
    !(await ctx.active()).some((item) => item.type === "context" && item.key === key)
      ? [{ type: "context", key, content: [{ type: "text", text }] }]
      : [];

describe("Engine — context injection", () => {
  it.each(["fake-1", "fake-2"])(
    "samples the child's model %s without replaying superseded parent notices",
    async (model) => {
      const provider = new RecordingProvider(Array.from({ length: 3 }, () => textStep("done")));
      const { store, engine } = setup([], {
        ...contextNoticesPlugin,
        providers: () => [provider],
      });
      const parent = await store.createConversation(newConversationInput(CONFIG));
      const send = async (id: typeof parent.id, text: string) => {
        await engine.deliver(id, userInput(text));
        await engine.whenIdle(id);
        expect((await store.getLatestTurn(id))?.status).toBe("completed");
      };
      await send(parent.id, "first");
      await engine.setModel(parent.id, { provider: "fake", model: "fake-2" });
      await send(parent.id, "second");
      const inherited = await store.listActiveItems(parent.id);
      const notice = inherited.find(
        (item) => item.type === "context" && textOf(item.content).includes("fake/fake-2"),
      );
      expect(notice).toBeDefined();
      const child = await store.createConversation({
        ...newConversationInput({ ...CONFIG, model: { ...CONFIG.model, model } }),
        parentId: parent.id,
        initialHead: inherited.at(-1)!.id,
      });
      await send(child.id, "continue");
      expect(await store.listActiveItems(child.id)).toContainEqual(notice);
      const items = provider.requests.at(-1)!.items.map(({ item }) => item);
      expect(items.some((item) => item.id === notice!.id)).toBe(false);
      const base = provider.requests[0]!.items[0]!.item;
      if (base.type !== "message") throw new Error("missing parent opening");
      expect(items[0]).toMatchObject({ type: "message", role: "system", content: base.content });
      const status = items.filter(
        (item) => item.type === "context" && item.key === contextNoticesPlugin.id,
      );
      expect(status).toMatchObject([{ conversationId: child.id }]);
      expect(status[0]?.type === "context" && textOf(status[0].content)).toContain(`fake/${model}`);
    },
  );

  it("keeps inherited dialogue and project notices but reopens owned children with their scoped guidance", async () => {
    const provider = new RecordingProvider(Array.from({ length: 5 }, () => textStep("done")));
    const { store, engine } = setup([], {
      providers: () => [provider],
      policies: () => ({ compaction: modelCompaction }),
      contextItems: async (ctx, boundary) => {
        const active = await ctx.active();
        if (boundary.type === "agentRequest") {
          const text = boundary.toolNames.includes("echo") ? "Echo is available." : "No echo tool.";
          const previous = active.findLast((item) => item.type === "context" && item.key === "mcp");
          return previous?.type === "context" && textOf(previous.content) === text
            ? []
            : [{ type: "context", key: "mcp", content: [{ type: "text", text }] }];
        }
        return boundary.type === "window" &&
          !active.some((item) => item.type === "plugin_data" && item.data === "digest")
          ? [
              {
                type: "context",
                key: "/AGENTS.md",
                content: [{ type: "text", text: "rules" }],
                data: "digest",
              },
            ]
          : [];
      },
    });
    const root = await store.createConversation(newConversationInput(CONFIG));
    expect(await engine.compact(root.id)).toBe("noop");
    const turn = async (id: typeof root.id, text: string) => {
      await engine.deliver(id, userInput(text));
      await engine.whenIdle(id);
      expect((await store.getLatestTurn(id))?.status).toBe("completed");
    };
    await turn(root.id, "parent task");
    const parent = await store.listActiveItems(root.id);
    const user = parent.find((item) => item.type === "message" && item.role === "user")!;
    const rules = parent.find((item) => item.type === "context" && item.key === "/AGENTS.md")!;
    const head = parent.at(-1)!.id;
    const child = await store.createConversation({
      ...newConversationInput({ ...CONFIG, instructions: "Child role", tools: { allow: [] } }),
      parentId: root.id,
      initialHead: head,
    });
    await turn(child.id, "child task");
    await engine.rewind(child.id, head);
    expect(await engine.compact(child.id)).toBe("compacted");

    for (const request of provider.requests.slice(1)) {
      const items = request.items.map(({ item }) => item);
      const system = items[0];
      expect(system).toMatchObject({ type: "message", role: "system" });
      expect(system?.type === "message" && system.content).toContainEqual({
        type: "text",
        text: "Child role",
      });
      expect(
        items.filter((item) => item.type === "message" && item.role === "system"),
      ).toHaveLength(1);
      const workspace = items.filter(
        (item) => item.type === "context" && item.key.startsWith("workspace:"),
      );
      expect(workspace).toMatchObject([{ conversationId: child.id }]);
      const tools = items.filter((item) => item.type === "context" && item.key === "mcp");
      if (auxiliaryPrompt(request)) expect(tools).toHaveLength(0);
      else {
        expect(tools).toMatchObject([{ conversationId: child.id }]);
        expect(tools[0]?.type === "context" && textOf(tools[0].content)).toBe("No echo tool.");
      }
      expect(
        items.filter((item) => item.type === "context" && item.key === "/AGENTS.md"),
      ).toMatchObject([{ id: rules.id }]);
      expect(items).toContainEqual(user);
    }
    await turn(root.id, "parent follow-up");
    const followup = (await store.listActiveItems(root.id)).findLast(
      (item) => item.type === "message" && item.role === "user",
    )!;
    const fork = await store.forkConversation(root.id, followup.id, CONFIG);
    await turn(fork.id, "ordinary fork");
    const forkItems = provider.requests.at(-1)!.items.map(({ item }) => item);
    expect(forkItems[0]).toEqual(parent[0]);
    const rootItems = provider.requests[0]!.items.map(({ item }) => item);
    expect(forkItems.filter((item) => item.type === "context")).toEqual(
      rootItems.filter((item) => item.type === "context"),
    );
  });

  it("preserves the opening prompt and previous output location when the workspace changes", async () => {
    const provider = new RecordingProvider([textStep("one"), textStep("two"), textStep("three")]);
    const { engine, store } = setup([], { providers: () => [provider] });
    const first = "/original-checkout";
    const second = "/new-worktree";
    const { id } = await store.createConversation(
      newConversationInput({ ...CONFIG, workspaceRoot: first }),
    );
    const turn = async () => {
      await engine.deliver(id, userInput("continue"));
      await engine.whenIdle(id);
    };
    await turn();
    await engine.switchWorkspace(id, async () => second);
    await turn();
    await turn();
    const [before, switched, unchanged] = provider.requests;
    expect(switched!.items.slice(0, before!.items.length)).toEqual(before!.items);
    const workspace = (request: ModelRequest) =>
      request.items.flatMap(({ item }) =>
        item.type === "context" && item.key.startsWith("workspace:") ? [textOf(item.content)] : [],
      );
    const notices = workspace(switched!);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain(second);
    expect(notices[1]).toContain(first);
    expect(workspace(unchanged!)).toEqual(notices);
  });

  it.each(["hybrid", "code-only"] as const)(
    "reports only directly or programmatically callable names in %s mode",
    async (mode) => {
      const provider = new RecordingProvider([textStep("done")]);
      const tool = new EchoTool();
      const names: string[] = [];
      const { engine, store } = setup([], {
        providers: () => [provider],
        tools: () =>
          [
            { name: "declared", exposure: { direct: true, code: false } },
            { name: "discoverable", exposure: { direct: false, code: true } },
            { name: "hidden", exposure: { direct: false, code: false } },
            { name: "not_allowed", exposure: { direct: true, code: true } },
          ].map((options) => ({ ...tool, ...options, execute: (args) => tool.execute(args) })),
        contextItems: async (_ctx, boundary) => {
          if (boundary.type === "agentRequest") names.push(...boundary.toolNames);
          return [];
        },
      });
      const { id } = await store.createConversation(
        newConversationInput({
          ...CONFIG,
          tools: { mode, allow: ["declared", "discoverable", "hidden"], showNames: false },
        }),
      );
      await engine.deliver(id, userInput("go"));
      await engine.whenIdle(id);
      const schemas = provider.requests[0]!.tools!.map((schema) => schema.name);
      expect(schemas.includes("declared")).toBe(mode === "hybrid");
      expect(schemas).not.toContain("discoverable");
      expect(new Set(names)).toEqual(new Set([...schemas, "discoverable"]));
    },
  );

  it("contributes request context without changing system instructions, splitting tools or instrumenting the compactor", async () => {
    let toolRequestHead: Item["id"] | undefined;
    const provider = new RecordingProvider(
      [
        toolStep(
          "echo-1",
          "echo",
          { text: "test" },
          { inputTokens: 7_000, outputTokens: 1, cachedReadTokens: 0 },
        ),
        textStep("done"),
        textStep("summary"),
      ],
      { maxInputTokens: 10_000, maxOutputTokens: 1_000 },
    );
    const { engine, store } = setup([], {
      providers: () => [provider],
      toolMiddleware: () => [
        {
          id: "capture-request-head",
          wrap: (call, ctx, next) => {
            toolRequestHead = ctx.requestHead;
            return next(call);
          },
        },
      ],
      policies: () => ({ compaction: modelCompaction }),
      contextItems: async (ctx, boundary) => {
        if (boundary.type !== "agentRequest") return [];
        const { model, capacity } = boundary;
        const active = await ctx.active();
        return [
          {
            type: "context",
            key: model.model,
            content: [{ type: "text", text: active.at(-1)!.type }],
          },
          { type: "plugin_data", data: capacity ?? null },
        ];
      },
    });
    const { id } = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(id, userInput("start"));
    await engine.whenIdle(id);
    const [first, second] = provider.requests;
    const tail = (request: ModelRequest) => request.items.at(-1)?.item;
    expect(tail(first!)).toMatchObject({
      type: "context",
      key: "fake-1",
      content: [{ text: "message" }],
    });
    expect(second!.items.slice(0, first!.items.length)).toEqual(first!.items);
    expect(second!.items.slice(first!.items.length).map(({ item }) => item.type)).toEqual([
      "tool_call",
      "tool_result",
      "context",
    ]);
    expect(tail(second!)).toMatchObject({ content: [{ text: "tool_result" }] });
    const history = await store.listActiveItems(id);
    const data = history.filter((item) => item.type === "plugin_data");
    // The durable request boundary includes the non-model-visible plugin state contributed last.
    const firstCall = history.find((item) => item.type === "tool_call");
    expect(firstCall!.parent).toBe(toolRequestHead);
    expect(data.some((item) => item.id === toolRequestHead)).toBe(true);
    // Independent input capacity needs only headroom. The compatible checkpoint
    // supplies its reported input, not an independent local-only estimate.
    expect(data.at(-1)).toMatchObject({ data: { thresholdTokens: 9_800 } });
    expect((data.at(-1)!.data as { estimatedTokens: number }).estimatedTokens).toBeGreaterThan(
      7_000,
    );
    expect(await engine.compact(id)).toBe("compacted");
    expect(
      provider.requests
        .at(-1)!
        .items.filter(({ item }) => item.type === "context" && item.key === "fake-1"),
    ).toHaveLength(2);
    const folded = compactedWindow(await store.listActiveItems(id));
    expect(folded.map((item) => item.type)).toEqual(["message", "context", "compaction"]);
    const system = first!.items[0]!.item;
    expect(system).toMatchObject({ type: "message", role: "system" });
    if (system.type !== "message") throw new Error("missing opening message");
    expect(textOf(system.content)).toContain(CONFIG.instructions);
    expect(textOf(system.content)).not.toContain(CONFIG.model.model);
    expect(folded[0]).toMatchObject({ role: "system", content: system.content });
  });

  it("rewinds to visible notices without splitting their state and reissues only abandoned warnings", async () => {
    const usage = { inputTokens: 9_100, outputTokens: 1, cachedReadTokens: 0 };
    const provider = new RecordingProvider(
      Array.from({ length: 8 }, () => textStep("done", undefined, usage)),
    );
    const { engine, store, events } = setup([], {
      ...contextNoticesPlugin,
      providers: () => [provider],
    });
    const config = { ...CONFIG, compaction: { thresholdTokens: 10_000 } };
    const { id } = await store.createConversation(newConversationInput(config));
    const turn = async (target: typeof id) => {
      await engine.deliver(target, userInput("next"));
      await engine.whenIdle(target);
      expect((await store.getLatestTurn(target))?.status).toBe("completed");
      return store.listActiveItems(target);
    };
    const first = await turn(id);
    const notices = (items: Item[]) =>
      items.filter((item) => item.type === "context" && item.key === contextNoticesPlugin.id);
    expect(notices(first)).toHaveLength(1);
    const opening = notices(first)[0]!;
    const second = await turn(id);
    const [snapshot, warning] = notices(second);
    expect(snapshot).toEqual(opening);
    expect(warning).toMatchObject({ type: "context" });
    const rewindVisible = async (item: Item) => {
      await engine.rewind(id, item.id);
      const head = (await store.listActiveItems(id)).at(-1)!;
      expect(head).toMatchObject({
        type: "plugin_data",
        plugin: contextNoticesPlugin.id,
        parent: item.id,
      });
      expect(events.at(-1)).toMatchObject({ type: "head.changed", head: head.id });
    };
    await rewindVisible(warning!);
    const resumed = await turn(id);
    expect(notices(resumed)).toEqual([opening, warning]);
    const user = resumed.findLast((item) => item.type === "message" && item.role === "user")!;
    const fork = await store.forkConversation(id, user.id, config);
    expect(notices(await turn(fork.id))).toEqual([opening, warning]);

    await rewindVisible(opening);
    // The first request's prefix ends at its opening snapshot, so its usage checkpoint
    // still applies. The abandoned warning must be reissued on the very next request.
    const freshWarnings = notices(await turn(id));
    expect(freshWarnings).toHaveLength(2);
    expect(freshWarnings[0]).toEqual(opening);
    expect(freshWarnings[1]!.id).not.toBe(warning!.id);
    expect(notices(await turn(id))).toEqual(freshWarnings);
  });

  it("injects a keyed context item once across repeated triggering calls", async () => {
    const { store, engine } = setup(
      [toolStep("c1", "echo", {}), toolStep("c2", "echo", {}), textStep("done")],
      { contextItems: injector("ctx", "RULES") },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    // One context item, without splitting the provider-required call/result pair.
    expect(shapeOf(await store.listActiveItems(conv.id))).toEqual([
      "user:go",
      "call:c1",
      "result:c1",
      "context:ctx",
      "call:c2",
      "result:c2",
      "assistant:done",
    ]);
  });

  it("appends deduplicated context only after every result in a parallel tool turn", async () => {
    const parallel: FakeStep = [
      { type: "tool_call", callId: "a", name: "echo", args: {} },
      { type: "tool_call", callId: "b", name: "echo", args: {} },
      { type: "completed", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 } },
    ];
    const { store, engine } = setup([parallel, textStep("done")], {
      contextItems: injector("ctx", "RULES"),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));

    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(shapeOf(await store.listActiveItems(conv.id))).toEqual([
      "user:go",
      "call:a",
      "call:b",
      "result:a",
      "result:b",
      "context:ctx",
      "assistant:done",
    ]);
  });

  it("keeps context earned before an interrupt triggered by tool completion", async () => {
    const { store, engine } = setup([toolStep("c1", "echo", {}), textStep("continued")], {
      contextItems: injector("ctx", "RULES"),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    let interrupt: Promise<void> | undefined;
    engine.subscribe(
      {
        onEvent(event) {
          if (
            isKernelEvent(event) &&
            event.type === "item.appended" &&
            event.item.type === "tool_result"
          ) {
            interrupt = engine.deliver(conv.id, userInput("redo"), "interrupt");
          }
        },
      },
      conv.id,
    );

    await engine.deliver(conv.id, userInput("go"));
    await interrupt;
    await engine.whenIdle(conv.id);

    const items = await store.listOwnedItems(conv.id);
    expect(items.filter((item) => item.type === "context" && item.key === "ctx")).toHaveLength(1);
    expect(
      items.findIndex((item) => item.type === "context" && item.key === "ctx"),
    ).toBeGreaterThan(
      items.findIndex((item) => item.type === "tool_result" && item.callId === "c1"),
    );
  });

  it("re-injects context after a rewind drops it from the active chain", async () => {
    const { store, engine } = setup(
      [toolStep("c1", "echo", {}), textStep("done"), toolStep("c2", "echo", {}), textStep("done2")],
      { contextItems: injector("ctx", "RULES") },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    const userMsg = (await store.listOwnedItems(conv.id)).find(
      (i) => i.type === "message" && i.role === "user",
    )!;
    await engine.rewind(conv.id, userMsg.id);

    await engine.deliver(conv.id, userInput("go2"));
    await engine.whenIdle(conv.id);

    const ctxOf = (items: Item[]) => items.filter((i) => i.type === "context" && i.key === "ctx");
    // The active chain carries exactly one context item (the re-injected one).
    expect(ctxOf(await store.listActiveItems(conv.id))).toHaveLength(1);
    // The raw log retains both the abandoned and the re-injected copy.
    expect(ctxOf(await store.listOwnedItems(conv.id))).toHaveLength(2);
  });
});

describe("Engine — model middleware", () => {
  it("passes the stream through unchanged when a middleware just forwards", async () => {
    const passthrough: ModelMiddleware = { id: "pass", wrap: (req, _ctx, next) => next(req) };
    const { store, engine } = setup([textStep("hi")], { modelMiddleware: () => [passthrough] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("yo"));
    await engine.whenIdle(conv.id);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual(["user:yo", "assistant:hi"]);
  });

  it("lets a retry middleware re-issue a step that failed before the first event", async () => {
    let calls = 0;
    const flaky: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [],
      async *stream() {
        if (++calls === 1) throw new Error("transient");
        yield* textStep("recovered");
      },
    };
    const retry: ModelMiddleware = {
      id: "retry",
      async *wrap(req, _ctx, next) {
        for (let attempt = 0; ; attempt++) {
          try {
            yield* next(req);
            return;
          } catch (err) {
            if (attempt >= 1) throw err;
          }
        }
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [flaky],
      modelMiddleware: () => [retry],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(calls).toBe(2);
    expect(turnStatuses(events)).toEqual(["running", "completed"]);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "assistant:recovered",
    ]);
  });

  const realRetry = (attempts = 2): ModelMiddleware[] =>
    modelRetryPlugin.create({
      async get<C>() {
        return { attempts, backoffMs: 50 } as C;
      },
    }).modelMiddleware!();

  it("reports retries with the caller's purpose and records provider attempts", async () => {
    let calls = 0;
    const seen: ModelRequest[] = [];
    const usage = { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 0 };
    const flaky: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [{ provider: "fake", model: "fake-1", pricing: { input: 1, output: 2 } }],
      async *stream(request) {
        seen.push(request);
        if (++calls === 1) throw new TransientModelFailure("rate_limit", { retryAfterMs: 5 });
        yield* textStep("recovered", undefined, usage);
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [flaky],
      modelMiddleware: () => realRetry(),
      contextItems: async (_ctx, boundary) =>
        boundary.type === "agentRequest"
          ? [{ type: "context", key: "notice", content: [{ type: "text", text: "notice" }] }]
          : [],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(calls).toBe(2);
    expect(seen[0]!.items).toEqual(seen[1]!.items);
    expect(events.filter((e) => e.type === "model.retry")).toMatchObject([
      { conversationId: conv.id, purpose: "agent", attempt: 2, reason: "rate_limit" },
    ]);
    expect((await store.listModelUsage(conv.id)).map((row) => row.attempts)).toEqual([2]);
    expect(await store.summarizeModelUsage(conv.id)).toMatchObject({
      usage,
      cost: 0.0011,
      incomplete: true,
      costIncomplete: true,
      agentContext: { usage },
      lastTurn: { usage, cost: 0.0011, incomplete: true, costIncomplete: true },
    });
    // A retried call yields exactly one canonical output.
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "context:notice",
      "assistant:recovered",
    ]);
  });

  it("reports model-compaction retries with the compaction purpose", async () => {
    let calls = 0;
    const scripted: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [],
      async *stream() {
        calls += 1;
        if (calls === 1) throw new ContextWindowExceededError();
        if (calls === 2) throw new TransientModelFailure("overloaded", { retryAfterMs: 5 });
        if (calls === 3) {
          yield* textStep("summary");
          return;
        }
        yield* textStep("recovered");
      },
    };
    const { store, engine, events } = setup([], {
      providers: () => [scripted],
      modelMiddleware: () => realRetry(),
      policies: () => ({
        compaction: {
          async compact(input) {
            const result = await input.models.invoke(
              {
                items: [],
                modelConfig: { provider: "fake", model: "fake-1" },
              },
              { purpose: "compaction" },
            );
            return { content: result.content };
          },
        },
      }),
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(calls).toBe(4);
    expect((await store.listModelUsage(conv.id)).map((row) => row.attempts)).toEqual([1, 2, 1]);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "compaction:summary",
      "assistant:recovered",
    ]);
    expect(events.filter((e) => e.type === "model.retry")).toMatchObject([
      { purpose: "compaction", attempt: 2, reason: "overloaded" },
    ]);
    expect(turnStatuses(events)).toEqual(["running", "completed"]);
  });

  for (const mode of ["short-circuit", "buffered", "concurrent"] as const) {
    it(`accounts for successful generic invoker ${mode} middleware`, async () => {
      const provider = new FakeProvider([textStep("summary"), textStep("discarded")]);
      let agentCalls = 0;
      const middleware: ModelMiddleware = {
        id: "invoker-accounting",
        async *wrap(request, _context, next) {
          if (auxiliaryPrompt(request) !== "compact") {
            if (++agentCalls === 1) throw new ContextWindowExceededError();
            yield* textStep("recovered");
            return;
          }
          if (mode === "short-circuit") {
            yield* textStep("summary");
            return;
          }
          const collect = async () => {
            const output: ModelStreamEvent[] = [];
            for await (const event of next(request)) output.push(event);
            return output;
          };
          const [first] =
            mode === "concurrent"
              ? await Promise.all([collect(), collect()])
              : [await collect(), await collect()];
          yield* first;
        },
      };
      const { store, engine, events } = setup([], {
        providers: () => [provider],
        modelMiddleware: () => [middleware],
        policies: () => ({
          compaction: {
            async compact(input) {
              const result = await input.models.invoke(
                { items: [inlineMessage("user", "compact")], modelConfig: CONFIG.model },
                { purpose: "compaction" },
              );
              return { content: result.content };
            },
          },
        }),
      });
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("go"));
      await engine.whenIdle(conv.id);
      expect(turnStatuses(events)).toEqual(["running", "completed"]);
      expect((await store.listModelUsage(conv.id)).map((row) => row.attempts)).toEqual([
        0,
        mode === "short-circuit" ? 0 : 2,
        0,
      ]);
      expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
        "user:go",
        "compaction:summary",
        "assistant:recovered",
      ]);
    });
  }

  for (const purpose of ["agent", "compaction"] as const) {
    for (const outcome of ["exhaustion", "permanent", "abort"] as const) {
      it(`records actual ${purpose} provider attempts after ${outcome}`, async () => {
        let calls = 0;
        let invocationCalls = 0;
        const base: ModelProvider = new FakeProvider([]);
        const provider: ModelProvider = {
          provider: base.provider,
          capabilities: (model) => base.capabilities(model),
          validateConfig: (config) => base.validateConfig(config),
          listModels: () => base.listModels(),
          stream() {
            calls++;
            if (purpose === "compaction" && calls === 1) throw new ContextWindowExceededError();
            invocationCalls++;
            if (outcome === "permanent" && invocationCalls === 2)
              throw new Error("permanent provider failure");
            throw new TransientModelFailure("overloaded", {
              retryAfterMs: outcome === "abort" ? 60_000 : 1,
            });
          },
        };
        const { store, engine, events } = setup([], {
          providers: () => [provider],
          modelMiddleware: () => realRetry(3),
          policies: () => ({
            compaction: {
              async compact(input) {
                const result = await input.models.invoke(
                  { items: [], modelConfig: CONFIG.model },
                  { purpose: "compaction" },
                );
                return { content: result.content };
              },
            },
          }),
        });
        const retryScheduled =
          outcome === "abort"
            ? new Promise<void>((resolve) => {
                engine.subscribe({
                  onEvent(event) {
                    if (
                      isKernelEvent(event) &&
                      event.type === "model.retry" &&
                      event.purpose === purpose
                    )
                      resolve();
                  },
                });
              })
            : undefined;
        const conv = await store.createConversation(newConversationInput(CONFIG));
        await engine.deliver(conv.id, userInput("go"));
        if (outcome === "abort") {
          await retryScheduled;
          await engine.deliver(conv.id, noContent, "interrupt");
        }
        await engine.whenIdle(conv.id);
        const expected = outcome === "exhaustion" ? 3 : outcome === "permanent" ? 2 : 1;
        expect(invocationCalls).toBe(expected);
        const rows = await store.listModelUsage(conv.id);
        expect(rows.filter((row) => row.purpose === purpose)).toMatchObject([
          { attempts: expected, usage: null, cost: null },
        ]);
        expect(rows.map((row) => row.attempts)).toEqual(
          purpose === "agent" ? [expected] : [1, expected],
        );
        expect(turnStatuses(events)).toEqual([
          "running",
          outcome === "abort" ? "aborted" : "failed",
        ]);
        expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual(["user:go"]);
        expect(
          events
            .filter(isKernelEvent)
            .filter((event) => event.type === "model.retry")
            .map((event) => event.attempt),
        ).toEqual(outcome === "exhaustion" ? [2, 3] : [2]);
        if (outcome !== "abort") {
          const failure = events
            .filter(isKernelEvent)
            .filter((event) => event.type === "turn.status")
            .find((event) => event.status === "failed");
          expect(failure?.error).toContain(
            outcome === "permanent" ? "permanent provider failure" : "TransientModelFailure",
          );
        }
      });
    }
  }

  it("lets a middleware short-circuit without calling the provider", async () => {
    let providerCalled = false;
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => ({
        contentTypes: ["text"],
        toolCalling: true,
        customToolInput: { supported: false, grammars: [] },
        preferredEditTool: "replace",
      }),
      validateConfig: () => {},
      listModels: () => [],
      async *stream() {
        providerCalled = true;
        yield* textStep("");
      },
    };
    const canned: ModelMiddleware = {
      id: "canned",
      async *wrap() {
        yield* textStep("canned");
      },
    };
    const { store, engine } = setup([], {
      providers: () => [provider],
      modelMiddleware: () => [canned],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(providerCalled).toBe(false);
    expect((await store.listModelUsage(conv.id)).map((row) => row.attempts)).toEqual([0]);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual(["user:go", "assistant:canned"]);
  });
});

describe("Engine — model switching", () => {
  it("setModel persists the new model and emits config.changed", async () => {
    const { store, engine, events } = recordingSetup();
    const conv = await store.createConversation(newConversationInput(recConfig));

    await engine.setModel(conv.id, { provider: "rec", model: "m2" });

    expect((await store.getConversation(conv.id))?.overrides.model).toEqual({
      provider: "rec",
      model: "m2",
    });
    expect(events.filter(isKernelEvent).filter((e) => e.type === "config.changed")).toEqual([
      {
        type: "config.changed",
        conversationId: conv.id,
        config: {
          instructions: "",
          model: { provider: "rec", model: "m2" },
          plugins: {},
        },
      },
    ]);
  });

  it("availableModels aggregates the registered providers' catalogs", () => {
    const { engine } = recordingSetup();
    expect(engine.availableModels()).toEqual([
      { provider: "rec", model: "m1", presets: [{ value: "high" }] },
      { provider: "rec", model: "m2", presets: [{ value: "high" }] },
    ]);
  });

  it("changes presets separately and clears them on every model identity change", async () => {
    const { store, engine } = recordingSetup();
    const conv = await store.createConversation(newConversationInput(recConfig));

    await engine.setPreset(conv.id, { provider: "rec", model: "m1" }, "high");
    expect((await store.getConversation(conv.id))?.overrides.model).toEqual({
      provider: "rec",
      model: "m1",
      preset: "high",
    });

    // Both models deliberately offer the same token. Identity switching must not carry it.
    await engine.setModel(conv.id, { provider: "rec", model: "m2" });
    expect((await store.getConversation(conv.id))?.overrides.model).toEqual({
      provider: "rec",
      model: "m2",
    });
  });

  it("validates model and preset changes before mutating durable overrides", async () => {
    const { store, engine } = recordingSetup();
    const conv = await store.createConversation(newConversationInput(recConfig));
    const before = (await store.getConversation(conv.id))?.overrides;

    await expect(
      engine.setPreset(conv.id, { provider: "rec", model: "m1" }, "bogus"),
    ).rejects.toThrow(/unknown recording preset/);
    await expect(engine.setModel(conv.id, { provider: "rec", model: "missing" })).rejects.toThrow(
      /unknown recording model/,
    );
    await expect(
      engine.setModel(conv.id, {
        provider: "rec",
        model: "m2",
        preset: "high",
      } as unknown as ModelIdentityChange),
    ).rejects.toThrow(/setPreset/);
    expect((await store.getConversation(conv.id))?.overrides).toEqual(before);
  });

  it("reads the model fresh per turn, so a switch between turns lands on the next turn", async () => {
    const { provider, store, engine } = recordingSetup();
    const conv = await store.createConversation(newConversationInput(recConfig));

    await engine.deliver(conv.id, userInput("one"));
    await engine.whenIdle(conv.id);
    await engine.setModel(conv.id, { provider: "rec", model: "m2" });
    await engine.deliver(conv.id, userInput("two"));
    await engine.whenIdle(conv.id);

    expect(provider.seen).toEqual(["m1", "m2"]);
  });

  it("a mid-turn setModel can't change the in-flight turn's model; the next turn picks it up", async () => {
    const gate = new GateTool();
    const provider = new RecordingProvider([
      toolStep("c1", "gate", {}),
      textStep("done"), // second step of turn 1
      textStep("next"), // turn 2
    ]);
    const { store, engine } = setup([], { providers: () => [provider], tools: () => [gate] });
    const conv = await store.createConversation(newConversationInput(CONFIG)); // fake-1

    await engine.deliver(conv.id, userInput("go"));
    await gate.started; // paused mid-turn, after step 1's request, at the gate tool
    await engine.setModel(conv.id, { provider: "fake", model: "fake-2" });
    gate.release();
    await engine.whenIdle(conv.id);

    await engine.deliver(conv.id, userInput("again"));
    await engine.whenIdle(conv.id);

    // The in-flight turn's BOTH requests stayed on fake-1 (the turn snapshot), and its usage was
    // recorded on the same model — only the next turn sees fake-2. (Request model ≡ usage model.)
    expect(provider.requests.map((r) => r.modelConfig.model)).toEqual([
      "fake-1",
      "fake-1",
      "fake-2",
    ]);
    expect((await store.listModelUsage(conv.id)).map((u) => u.model)).toEqual([
      "fake-1",
      "fake-1",
      "fake-2",
    ]);
  });

  it("re-resolves config on load, so an overrides edit before first load is picked up", async () => {
    const provider = new CatalogProvider();
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const conv = await store.createConversation(newConversationInput(recConfig));
    // Edit the durable overrides directly (as a settings/model change does), before any runtime
    // loads it — the creation-time snapshot is gone, so load must re-resolve from the record.
    await store.updateConversationOverrides(conv.id, { model: { provider: "rec", model: "m2" } });

    const engine = new Engine(
      store,
      new PluginHost([{ id: "rec", providers: () => [provider] }]),
      testConfigResolver(),
      unusedCodeEvaluator,
    );
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(provider.seen).toEqual(["m2"]); // loaded with the edited model, not the creation default
  });
});

describe("Engine — usage recording", () => {
  it("publishes the agent checkpoint before a tool waits and excludes tool time", async () => {
    const gate = new GateTool();
    const usage = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 20 };
    const { store, engine } = setup([toolStep("call", "gate", {}, usage), textStep("done")], {
      tools: () => [gate],
    });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await gate.started;
    const checkpoint = await store.summarizeModelUsage(conv.id);
    expect(checkpoint.agentContext).toMatchObject({ provider: "fake", model: "fake-1", usage });
    expect(checkpoint.lastTurn).toBeUndefined();
    const [request] = await store.listModelUsage(conv.id);
    expect(request?.requestDurationMs).toBeGreaterThanOrEqual(0);
    gate.release();
    await engine.whenIdle(conv.id);
    const rows = await store.listModelUsage(conv.id);
    expect((await store.summarizeModelUsage(conv.id)).lastTurn?.agentDurationMs).toBe(
      rows.reduce((sum, row) => sum + row.requestDurationMs!, 0),
    );
  });

  it.each([false, true])(
    "settles interrupted approval accounting before terminal status (deactivate=%s)",
    async (deactivate) => {
      const store = new InMemoryStore(counterIdGenerator(), fixedClock());
      const reviewer = new GateProvider("partial review");
      const agent = new FakeProvider([
        toolStep("call", "echo", {}, { inputTokens: 10, outputTokens: 1, cachedReadTokens: 0 }),
      ]);
      const provider: ModelProvider = {
        provider: "fake",
        validateConfig() {},
        capabilities: () => agent.capabilities(),
        listModels: () => [],
        stream: (request, signal) =>
          request.modelConfig.model === "reviewer"
            ? reviewer.stream(request, signal)
            : agent.stream(),
      };
      let markWriteEntered!: () => void;
      let releaseWrite!: () => void;
      const writeEntered = new Promise<void>((resolve) => {
        markWriteEntered = resolve;
      });
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const record = store.recordModelUsage.bind(store);
      let written = false;
      store.recordModelUsage = async (input) => {
        if (input.purpose === "auto-approval") {
          markWriteEntered();
          await writeGate;
        }
        const row = await record(input);
        if (input.purpose === "auto-approval") written = true;
        return row;
      };
      const { engine, events } = setup(
        [],
        {
          providers: () => [provider],
          toolMiddleware: () => [approvalMiddleware(() => true)],
          requestMiddleware: () => [
            {
              id: "review",
              async wrap(_request, ctx) {
                await ctx.models.invoke(
                  {
                    items: [],
                    modelConfig: { provider: "fake", model: "reviewer" },
                  },
                  { purpose: "auto-approval" },
                );
                return { decision: "allow" };
              },
            },
          ],
        },
        store,
      );
      const terminalWrites: boolean[] = [];
      engine.subscribe({
        onEvent(event) {
          if (isKernelEvent(event) && event.type === "turn.status" && event.status !== "running")
            terminalWrites.push(written);
        },
      });
      const conv = await store.createConversation(newConversationInput(CONFIG));
      await engine.deliver(conv.id, userInput("go"));
      await reviewer.started;
      const stopping = deactivate
        ? engine.deactivate(conv.id, { force: true })
        : engine.deliver(conv.id, noContent, "interrupt");
      await writeEntered;
      // A store read observes the public state while the accounting write is explicitly gated.
      expect(await store.getActiveTurn(conv.id)).toBeDefined();
      releaseWrite();
      await stopping;
      await engine.whenIdle(conv.id);
      expect(terminalWrites).toEqual([true]);
      expect(turnStatuses(events)).toEqual(["running", "aborted"]);
      expect(
        (await store.listModelUsage(conv.id)).filter((row) => row.purpose === "auto-approval"),
      ).toMatchObject([{ usage: null }]);
      expect((await store.summarizeModelUsage(conv.id)).lastTurn).toMatchObject({
        status: "aborted",
        incomplete: true,
      });
    },
  );

  it("records unknown accounting when a provider throws before returning its stream", async () => {
    const provider: ModelProvider = {
      provider: "fake",
      capabilities: () => new FakeProvider([]).capabilities(),
      listModels: () => [],
      validateConfig() {},
      stream() {
        throw new Error("request setup failed", { cause: new Error("unauthorized") });
      },
    };
    const { store, engine, events } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);
    expect(await store.listModelUsage(conv.id)).toMatchObject([
      { provider: "fake", model: "fake-1", purpose: "agent", usage: null },
    ]);
    expect((await store.summarizeModelUsage(conv.id)).lastTurn).toMatchObject({
      status: "failed",
      incomplete: true,
      agentOutputTokens: null,
    });
    expect(turnStatuses(events)).toEqual(["running", "failed"]);
    expect(
      events
        .filter(isKernelEvent)
        .find((event) => event.type === "turn.status" && event.status === "failed"),
    ).toMatchObject({
      error:
        "ModelInvocationFailure: model provider failed\nCaused by: Error: request setup failed\nCaused by: Error: unauthorized",
    });
  });
  it("records one model_usage row per provider request and emits usage events", async () => {
    const u1: Usage = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0 };
    const u2: Usage = { inputTokens: 250, outputTokens: 20, cachedReadTokens: 120 };
    const { store, engine, events } = setup([
      toolStep("c1", "echo", { x: 1 }, u1),
      textStep("done", undefined, u2),
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    const rows = await store.listModelUsage(conv.id);
    expect(rows.map((r) => r.usage)).toEqual([u1, u2]);
    const [item] = await store.listOwnedItems(conv.id);
    expect(rows.map((r) => r.turnId)).toEqual([item!.turnId, item!.turnId]);
    for (const row of rows) {
      expect(row.provider).toBe("fake");
      expect(row.model).toBe("fake-1"); // snapshotted from the turn's config
      expect(row.contextBuildId).not.toBeNull();
      expect(row.cost).toBeNull(); // FakeProvider publishes no rate card
    }
    const usageEvents = events.filter(isKernelEvent).filter((e) => e.type === "usage.changed");
    expect(usageEvents.map((e) => e.summary.usage)).toEqual([
      u1,
      addUsage(u1, u2),
      addUsage(u1, u2),
    ]);
    expect(usageEvents.at(-1)?.summary.lastTurn).toMatchObject({
      status: "completed",
      usage: addUsage(u1, u2),
      agentOutputTokens: 30,
    });
    expect(usageEvents.at(-1)?.summary.agentContext).toMatchObject({
      provider: "fake",
      model: "fake-1",
      usage: u2,
    });
  });

  it("records unknown accounting for a step aborted mid-stream (no completed event)", async () => {
    const provider = new GateProvider("hel");
    const { store, engine } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await provider.started;
    await engine.deliver(conv.id, noContent, "interrupt");
    await engine.whenIdle(conv.id);

    expect(await store.listModelUsage(conv.id)).toMatchObject([
      { purpose: "agent", usage: null, cost: null },
    ]);
    expect(await store.summarizeModelUsage(conv.id)).toMatchObject({
      incomplete: true,
      agentContext: { usage: null },
      lastTurn: {
        status: "aborted",
        incomplete: true,
        agentOutputTokens: null,
        agentDurationMs: null,
      },
    });
  });

  it("records a completed invocation whose backend omitted usage", async () => {
    const { store, engine, events } = setup([
      [
        { type: "text_delta", text: "done" },
        { type: "message", content: [{ type: "text", text: "done" }] },
        { type: "completed", usage: null },
      ],
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect((await store.listModelUsage(conv.id)).map((row) => row.usage)).toEqual([null]);
    const usageEvent = events.filter(isKernelEvent).find((event) => event.type === "usage.changed");
    expect(usageEvent).toMatchObject({
      type: "usage.changed",
      summary: { incomplete: true, cost: 0 },
    });
    expect(turnStatuses(events)).toContain("completed");
  });

  it("records terminal usage and preserves partial text before failing the turn", async () => {
    const usage: Usage = { inputTokens: 10, outputTokens: 4, cachedReadTokens: 0 };
    const { store, engine, events } = setup([
      [
        { type: "text_delta", text: "partial" },
        { type: "completed", usage, error: "chat output truncated" },
      ],
    ]);
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual(["user:go", "assistant:partial"]);
    expect((await store.listModelUsage(conv.id)).map((row) => row.usage)).toEqual([usage]);
    expect(turnStatuses(events)).toContain("failed");
    expect(
      events
        .filter(isKernelEvent)
        .find((event) => event.type === "turn.status" && event.status === "failed"),
    ).toMatchObject({ error: "Error: chat output truncated" });
  });

  it("pairs terminal-error tool calls without executing them", async () => {
    let executions = 0;
    const tool: Tool = {
      essential: true,
      name: "probe",
      description: "must not execute",
      input: { kind: "function", schema: z.unknown() },
      async execute() {
        executions += 1;
        return { forModel: [{ type: "text", text: "executed" }], status: "ok" };
      },
    };
    const { store, engine, events } = setup(
      [
        [
          { type: "tool_call", callId: "call-1", name: "probe", args: {} },
          { type: "completed", usage: null, error: "invalid terminal tool call" },
        ],
      ],
      { tools: () => [tool] },
    );
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    expect(executions).toBe(0);
    expect(shapeOf(await store.listOwnedItems(conv.id))).toEqual([
      "user:go",
      "call:call-1",
      "result:call-1",
    ]);
    expect(toolResults(await store.listOwnedItems(conv.id))).toMatchObject([
      { callId: "call-1", status: "error" },
    ]);
    expect(turnStatuses(events)).toContain("failed");
  });

  it("prices the row at record time when the provider catalog has a rate card", async () => {
    class PricedProvider extends FakeProvider {
      override listModels() {
        return [
          {
            provider: "fake",
            model: "fake-1",
            pricing: { input: 2, output: 10, cachedRead: 0.2 },
          },
        ];
      }
    }
    const usage: Usage = {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedReadTokens: 500_000,
    };
    const provider = new PricedProvider([textStep("done", undefined, usage)]);
    const { store, engine, events } = setup([], { providers: () => [provider] });
    const conv = await store.createConversation(newConversationInput(CONFIG));
    await engine.deliver(conv.id, userInput("go"));
    await engine.whenIdle(conv.id);

    // 500K uncached × $2 + 500K cached × $0.2 + 100K out × $10, per MTok
    const expected = 0.5 * 2 + 0.5 * 0.2 + 0.1 * 10;
    const [row] = await store.listModelUsage(conv.id);
    expect(row?.cost).toBeCloseTo(expected, 10);
    const usageEvent = events.filter(isKernelEvent).find((e) => e.type === "usage.changed");
    expect(usageEvent?.summary.cost ?? null).toBeCloseTo(expected, 10);
  });
});

it("binds buffered middleware output to its producing request rather than the latest attempt", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const firstStep = textStep("first answer");
  const provider = new FakeProvider([firstStep, textStep("discarded answer")]);
  const middleware: ModelMiddleware = {
    id: "buffered-attempts",
    async *wrap(request, _context, next) {
      const first: ModelStreamEvent[] = [];
      for await (const event of next({
        ...request,
        items: [...request.items, inlineMessage("user", "first effective prompt")],
      }))
        first.push(event);
      expect(first.at(-1)).toBe(firstStep.at(-1));
      expect(first.at(-1)).not.toHaveProperty("attempts");
      for await (const event of next({
        ...request,
        items: [...request.items, inlineMessage("user", "second effective prompt")],
      })) {
        void event;
      }
      yield* first;
    },
  };
  const engine = new Engine(
    store,
    new PluginHost([
      { id: "fake", providers: () => [provider], modelMiddleware: () => [middleware] },
    ]),
    testConfigResolver(),
    unusedCodeEvaluator,
    async () => true,
  );
  const conversation = await store.createConversation(newConversationInput(CONFIG));
  await engine.deliver(conversation.id, userInput("go"));
  await engine.whenIdle(conversation.id);
  const item = (await store.listActiveItems(conversation.id)).find(
    (candidate) => candidate.type === "message" && candidate.role === "assistant",
  );
  expect(item).toBeDefined();
  const link = (await store.getPluginState(
    "model-evidence",
    conversation.id,
    `item:${item!.id}`,
  )) as { attemptId: string };
  const trace = (await store.getPluginState("model-evidence", conversation.id, link.attemptId)) as {
    request: ModelRequest;
  };
  expect(auxiliaryPrompt(trace.request)).toBe("first effective prompt");
  expect((await store.listModelUsage(conversation.id)).map((row) => row.attempts)).toEqual([2]);
});

it("isolates native capture for concurrent attempts sharing the same request object", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  let index = 0;
  const base: ModelProvider = new FakeProvider([]);
  const provider: ModelProvider = {
    provider: base.provider,
    capabilities: (model) => base.capabilities(model),
    validateConfig: (config) => base.validateConfig(config),
    listModels: () => base.listModels(),
    async *stream(_request, _signal, context) {
      const attempt = ++index;
      await Promise.resolve();
      await context.captureRequest?.({
        messages: [{ role: "user", content: `native-${attempt}` }],
      });
      yield* textStep(`answer-${attempt}`);
    },
  };
  const middleware: ModelMiddleware = {
    id: "concurrent-attempts",
    async *wrap(request, _context, next) {
      const collect = async () => {
        const events: ModelStreamEvent[] = [];
        for await (const event of next(request)) events.push(event);
        return events;
      };
      const [first] = await Promise.all([collect(), collect()]);
      yield* first;
    },
  };
  const engine = new Engine(
    store,
    new PluginHost([
      { id: "fake", providers: () => [provider], modelMiddleware: () => [middleware] },
    ]),
    testConfigResolver(),
    unusedCodeEvaluator,
    async () => true,
  );
  const conversation = await store.createConversation(newConversationInput(CONFIG));
  await engine.deliver(conversation.id, userInput("go"));
  await engine.whenIdle(conversation.id);
  const item = (await store.listActiveItems(conversation.id)).find(
    (candidate) => candidate.type === "message" && candidate.role === "assistant",
  );
  const link = (await store.getPluginState(
    "model-evidence",
    conversation.id,
    `item:${item!.id}`,
  )) as { attemptId: string };
  const trace = (await store.getPluginState("model-evidence", conversation.id, link.attemptId)) as {
    nativeRequest: unknown;
  };
  expect(trace.nativeRequest).toEqual({ messages: [{ role: "user", content: "native-1" }] });
  expect((await store.listModelUsage(conversation.id)).map((row) => row.attempts)).toEqual([2]);
});

it("opens a fresh window and appends only the data a plugin carries across compaction", async () => {
  let base = "first base";
  const { store, engine } = setup([textStep("done")], {
    contextItems: async (_ctx, boundary) =>
      boundary.type === "window"
        ? [{ type: "context", key: "base", content: [{ type: "text", text: base }], data: "fresh" }]
        : [],
    onCompact: async (ctx) =>
      (await ctx.active())
        .filter((item) => item.type === "plugin_data")
        .map((item) => ({ previous: item.data })),
    policies: () => ({
      compaction: { compact: async () => ({ content: [{ type: "text", text: "summary" }] }) },
    }),
  });
  const conv = await store.createConversation(newConversationInput(CONFIG));
  await engine.deliver(conv.id, userInput("go"));
  await engine.whenIdle(conv.id);
  const original = await store.listActiveItems(conv.id);
  base = "updated base";
  await engine.compact(conv.id);
  const history = await store.listActiveItems(conv.id),
    active = compactedWindow(history);
  expect(history.slice(0, original.length)).toEqual(original);
  expect(active.map((item) => item.type)).toEqual([
    "message",
    "context",
    "context",
    "plugin_data",
    "compaction",
    "plugin_data",
  ]);
  expect(active[0]).toMatchObject({
    role: "system",
  });
  expect(active[1]).toMatchObject({ type: "context", key: "workspace:" });
  expect(active[1]?.type === "context" && textOf(active[1].content)).toMatch(/no workspace/i);
  expect(active[2]?.type === "context" && textOf(active[2].content)).toContain("updated base");
  expect(active.at(-1)).toMatchObject({ plugin: "fake", data: { previous: "fresh" } });
});
