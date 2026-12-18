import { expect, it } from "vitest";
import {
  inlineMessage,
  type ModelCallContext,
  type ModelProvider,
  type ModelMiddleware,
  type ModelStreamEvent,
  type ModelRequest,
  type DeliveryInput,
} from "@harness/protocol";
import { InMemoryStore } from "@harness/store";
import {
  FakeProvider,
  auxiliaryPrompt,
  counterIdGenerator,
  fixedClock,
  newConversationInput,
  testConfigResolver,
  textStep,
  unusedCodeEvaluator,
} from "@harness/testkit";
import { Engine, PluginHost } from "@harness/core";
import { evidenceRecorder } from "@harness/feedback";
const CONFIG = { instructions: "be helpful", model: { provider: "fake", model: "fake-1" } };
const userInput = (text: string): DeliveryInput => ({
  source: { kind: "user" },
  content: [{ type: "text", text }],
});

it("collects optional model evidence only while capture is enabled", async () => {
  const store = new InMemoryStore();
  const contexts: ModelCallContext[] = [];
  const base: ModelProvider = new FakeProvider([]);
  const provider: ModelProvider = {
    provider: base.provider,
    capabilities: (model) => base.capabilities(model),
    validateConfig: (config) => base.validateConfig(config),
    listModels: () => base.listModels(),
    async *stream(_request, _signal, context) {
      contexts.push(context);
      await context.captureRequest?.({ messages: [{ role: "user", content: "native input" }] });
      yield* textStep("answer");
    },
  };
  let enabled = false;
  const engine = new Engine(
    store,
    new PluginHost([{ id: "test", providers: () => [provider] }]),
    testConfigResolver(),
    unusedCodeEvaluator,
    evidenceRecorder(store, async () => enabled),
  );
  const conversation = await store.createConversation(
    newConversationInput({ model: { provider: "fake", model: "fake-1" } }),
  );
  for (const capture of [false, true, false]) {
    enabled = capture;
    await engine.deliver(conversation.id, {
      source: { kind: "user" },
      content: [{ type: "text", text: "go" }],
    });
    await engine.whenIdle(conversation.id);
    if (contexts.length === 1) expect(await store.getPluginStateSize("model-evidence")).toBe(0);
    const item = (await store.listActiveItems(conversation.id)).at(-1)!;
    expect(item).toMatchObject({ type: "message", role: "assistant" });
    const link = (await store.getPluginState(
      "model-evidence",
      conversation.id,
      `item:${item.id}`,
    )) as { attemptId: string } | undefined;
    if (capture) {
      expect(contexts.at(-1)?.captureRequest).toBeTypeOf("function");
      expect(link).toBeDefined();
      expect(
        await store.getPluginState("model-evidence", conversation.id, link!.attemptId),
      ).toMatchObject({
        nativeRequest: { messages: [{ role: "user", content: "native input" }] },
      });
    } else {
      expect(contexts.at(-1)?.captureRequest).toBeUndefined();
      expect(link).toBeUndefined();
    }
  }
  const usage = await store.listModelUsage(conversation.id);
  expect(usage).toHaveLength(3);
  for (const row of usage) expect(await store.getContextBuild(row.contextBuildId!)).toBeDefined();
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
    evidenceRecorder(store, async () => true),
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
    evidenceRecorder(store, async () => true),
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
