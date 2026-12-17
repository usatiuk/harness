import { registerFeatureServer } from "@harness/server";
import { HarnessRpcHost } from "@harness/service";
import { expect, it, vi } from "vitest";
import { createInProcessMessageConnectionPair } from "@harness/client";
import { DEFAULT_CONVERSATION_INSTRUCTIONS } from "@harness/client-features";
import { HarnessService, HarnessRpcSession } from "@harness/service";
import { InMemoryStore } from "@harness/store";
import { sandboxPlugin } from "@harness/sandbox";
import {
  unusedCodeEvaluator,
  FakeProvider,
  GateProvider,
  counterIdGenerator,
  fixedClock,
  textStep,
} from "@harness/testkit";
import type { ConversationId, TurnId } from "@harness/protocol";
import { SubagentsDefinition } from "@harness/subagents";
import { activitiesPlugin } from "@harness/activities";
import { DesktopSession } from "./session.ts";

function connectDesktop(host: HarnessRpcHost) {
  const connections = createInProcessMessageConnectionPair();
  const server = new HarnessRpcSession({
    connection: connections.right,
    host,
    server: { name: "test", version: "1" },
  });
  registerFeatureServer(server);
  server.start();
  return { server, desktop: new DesktopSession(connections.left) };
}

it("reconnects mid-turn with the latest user message and finishes the same transcript", async () => {
  const provider = new GateProvider("finished");
  const store = new InMemoryStore();
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    defaults: { model: { provider: "fake", model: "fake-1" } },
    plugins: [{ id: "fake", providers: () => [provider] }],
  });
  const host = new HarnessRpcHost(service);
  let connection = connectDesktop(host);
  try {
    await connection.desktop.start();
    const { id } = await connection.desktop.domain.createConversation();
    const turn = await store.createTurn(id);
    await store.appendItem({
      conversationId: id,
      turnId: turn.id,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "previous reply" }],
    });
    await store.updateTurn(turn.id, "completed");
    await connection.desktop.load(id);
    await connection.desktop.deliver(id, "continue", "send");
    await provider.started;
    connection.desktop.client.closeConnection();
    await connection.server.shutdown(false);

    connection = connectDesktop(host);
    await connection.desktop.start();
    const view = await connection.desktop.load(id);
    expect(view.state.turn.status).toBe("running");
    expect(view.state.cells).toContainEqual(
      expect.objectContaining({ kind: "user", text: "continue" }),
    );
    provider.release();
    await service.whenIdle(id);
    await vi.waitFor(() => expect(view.state.turn.status).toBe("completed"));
    expect(
      view.state.cells.filter((cell) => cell.kind === "assistant").map((cell) => cell.text),
    ).toEqual(["previous reply", "finished"]);
  } finally {
    provider.release();
    connection.desktop.client.closeConnection();
    await connection.server.shutdown();
    await host.shutdown();
  }
});

it("shares an earlier history load across callers and permits retry after failure", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [{ id: "fake", providers: () => [new FakeProvider([])] }],
  });
  const host = new HarnessRpcHost(service);
  const { desktop, server } = connectDesktop(host);
  let release: (() => void) | undefined;
  try {
    await desktop.start();
    const conversation = await desktop.client.create({
      overrides: { instructions: "be helpful", model: { provider: "fake", model: "fake-1" } },
    });
    const items = [];
    for (let index = 0; index < 300; index++)
      items.push(
        await store.appendItem({
          conversationId: conversation.id as ConversationId,
          turnId: "history" as TurnId,
          type: "message",
          role: "user",
          content: [{ type: "text", text: `Message ${index}` }],
        }),
      );
    const view = await desktop.load(conversation.id);
    expect(view.cursor).not.toBeNull();
    const initialIds = view.items.map((item) => item.id);
    const cursor = view.cursor;
    const history = desktop.client.history.bind(desktop.client);
    const requests = vi.spyOn(desktop.client, "history");
    requests.mockRejectedValueOnce(new Error("history temporarily unavailable"));
    await Promise.all([
      expect(desktop.older(conversation.id)).rejects.toThrow("history temporarily unavailable"),
      expect(desktop.older(conversation.id)).rejects.toThrow("history temporarily unavailable"),
    ]);
    expect(requests).toHaveBeenCalledTimes(1);
    expect(view.items.map((item) => item.id)).toEqual(initialIds);
    expect(view.cursor).toBe(cursor);

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    requests.mockImplementationOnce(async (params) => {
      await gate;
      return history(params);
    });
    const first = desktop.older(conversation.id);
    const second = desktop.older(conversation.id);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    expect(view.items.map((item) => item.id)).toEqual(initialIds);
    release!();
    await Promise.all([first, second]);
    expect(view.items.map((item) => item.id)).toEqual(items.map((item) => item.id));
    expect(view.cursor).toBeNull();
    await desktop.older(conversation.id);
    expect(requests).toHaveBeenCalledTimes(2);
  } finally {
    release?.();
    await host.shutdown();
    await server.shutdown();
  }
});

it("loads earlier history for a replacement view while the detached view's request is pending", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [{ id: "fake", providers: () => [new FakeProvider([])] }],
  });
  const connections = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    connection: connections.right,
    host,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(connections.left);
  let release: (() => void) | undefined;
  const pending: Promise<void>[] = [];
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const conversation = await desktop.client.create({
      overrides: { instructions: "be helpful", model: { provider: "fake", model: "fake-1" } },
    });
    const items = [];
    for (let index = 0; index < 300; index++)
      items.push(
        await store.appendItem({
          conversationId: conversation.id as ConversationId,
          turnId: "history" as TurnId,
          type: "message",
          role: "user",
          content: [{ type: "text", text: `Message ${index}` }],
        }),
      );
    const detached = await desktop.load(conversation.id);
    const history = desktop.client.history.bind(desktop.client);
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = vi.spyOn(desktop.client, "history").mockImplementationOnce(async (params) => {
      await gate;
      return history(params);
    });
    pending.push(desktop.older(conversation.id));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    await desktop.client.reload(conversation.id);
    const current = await desktop.load(conversation.id);
    expect(current).not.toBe(detached);
    expect(current.cursor).not.toBeNull();
    pending.push(desktop.older(conversation.id));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
    await pending[1];
    const expectedIds = items.map((item) => item.id);
    expect(current.items.map((item) => item.id)).toEqual(expectedIds);
    expect(current.cursor).toBeNull();
    release!();
    await pending[0];
    expect(desktop.views.get(conversation.id as ConversationId)).toBe(current);
    expect(current.items.map((item) => item.id)).toEqual(expectedIds);
    expect(current.cursor).toBeNull();
  } finally {
    release?.();
    await Promise.allSettled(pending);
    await host.shutdown();
    await server.shutdown();
  }
});

it.each([
  { presets: [{ value: "high" }], preset: "" },
  { presets: [{ value: "high" }], preset: "high" },
  { presets: [], preset: "" },
])(
  "creates a conversation through RPC with $presets and preset '$preset'",
  async ({ presets, preset }) => {
    const store = new InMemoryStore(counterIdGenerator(), fixedClock());
    const provider = new FakeProvider([]);
    vi.spyOn(provider, "listModels").mockReturnValue([
      { provider: "fake", model: "fake-1", presets },
    ]);
    const service = new HarnessService({
      codeEvaluator: unusedCodeEvaluator,
      store,
      home: "/nonexistent-harness-home",
      defaults: { model: { provider: "fake", model: "fake-1", preset: "high" } },
      plugins: [{ id: "fake", providers: () => [provider] }, sandboxPlugin],
    });
    const connections = createInProcessMessageConnectionPair();
    const host = new HarnessRpcHost(service);
    const server = new HarnessRpcSession({
      connection: connections.right,
      host,
      server: { name: "test", version: "1" },
    });
    const desktop = new DesktopSession(connections.left);
    registerFeatureServer(server);
    server.start();
    try {
      await desktop.start();
      const id = await desktop.create("", "fake\u0000fake-1", "local", "hybrid", preset);
      const expected = { provider: "fake", model: "fake-1", ...(preset ? { preset } : {}) };
      const conversation = await service.getConversation(id as ConversationId);
      expect(conversation?.config.instructions).toBe(DEFAULT_CONVERSATION_INSTRUCTIONS);
      expect(conversation?.config.model).toEqual(expected);
      expect((await store.getConversation(id as ConversationId))?.overrides.model).toEqual(
        expected,
      );
    } finally {
      desktop.client.closeConnection();
      await host.shutdown();
      await server.shutdown();
    }
  },
);

it("reattaches after failed sandbox replacement while another conversation remains usable", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [
      {
        id: "fake",
        providers: () => [new FakeProvider([textStep("B completed"), textStep("A retried")])],
      },
    ],
  });
  const connections = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    connection: connections.right,
    host,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(connections.left);
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const create = () =>
      desktop.client.create({
        overrides: { instructions: "be helpful", model: { provider: "fake", model: "fake-1" } },
      });
    const a = await create(),
      b = await create();
    const original = await desktop.load(a.id);
    const other = await desktop.load(b.id);
    vi.spyOn(service, "prepare").mockRejectedValueOnce(new Error("replacement failed"));
    await expect(desktop.client.reload(a.id)).rejects.toThrow("internal error");
    expect(desktop.views.has(a.id as ConversationId)).toBe(false);
    expect(desktop.views.get(b.id as ConversationId)).toBe(other);
    await desktop.client.deliver(b.id, "continue B", "send");
    await service.whenIdle(b.id as ConversationId);
    await vi.waitFor(() =>
      expect(other.items.some((item) => item.type === "message" && item.role === "assistant")).toBe(
        true,
      ),
    );
    // The first retry also fails: a cached partial view must not make the next retry appear successful.
    vi.spyOn(service, "prepare").mockRejectedValueOnce(new Error("temporarily unavailable"));
    await expect(desktop.load(a.id)).rejects.toThrow("internal error");
    const recovered = await desktop.load(a.id);
    expect(recovered).not.toBe(original);
    await desktop.client.deliver(a.id, "retry A", "send");
    await service.whenIdle(a.id as ConversationId);
    await vi.waitFor(() =>
      expect(
        recovered.items.some((item) => item.type === "message" && item.role === "assistant"),
      ).toBe(true),
    );
    expect(desktop.disconnected).toBeUndefined();
  } finally {
    await host.shutdown();
    await server.shutdown();
  }
});

it("updates saved titles in both the loaded view and cached conversation list through RPC", async () => {
  const store = new InMemoryStore();
  let release!: () => void;
  const title = new Promise<string>((resolve) => {
    release = () => resolve("Fix conversation naming");
  });
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    defaults: { model: { provider: "fake", model: "fake-1" } },
    plugins: [
      { id: "fake", providers: () => [new FakeProvider([textStep("done")])] },
      {
        id: "titles",
        services: () => [
          {
            key: "titles",
            for: () => ({ done: Promise.resolve() }),
            onInput: async (service, ctx) => {
              if (ctx.conversation.title !== null) return;
              await ctx.updateTitle("first message", null);
              (service as { done: Promise<void> }).done = title.then((value) =>
                ctx.updateTitle(value, "first message"),
              );
            },
            dispose: (service) => (service as { done: Promise<void> }).done,
          },
        ],
      },
    ],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    connection: pair.right,
    host,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(pair.left);
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const conversation = await desktop.domain.createConversation();
    const id = conversation.id;
    desktop.recents.rows = [conversation];
    desktop.projectPages.set("/proj", {
      rows: [conversation],
      cursor: null,
      loading: false,
      loaded: true,
      error: null,
    });
    const view = await desktop.load(conversation.id);
    view.conversation = { ...view.conversation, workspaceRoot: "/proj" };
    await desktop.client.deliver(conversation.id, "first message", "send");
    await service.whenIdle(id);
    await vi.waitFor(() => expect(view.conversation.title).toBe("first message"));
    expect(desktop.recents.rows.find((row) => row.id === id)?.title).toBe("first message");
    expect(desktop.projectPages.get("/proj")?.rows.find((row) => row.id === id)?.title).toBe(
      "first message",
    );
    release();
    await vi.waitFor(() => expect(view.conversation.title).toBe("Fix conversation naming"));
    expect(desktop.recents.rows.find((row) => row.id === id)?.title).toBe(
      "Fix conversation naming",
    );
    expect(desktop.projectPages.get("/proj")?.rows.find((row) => row.id === id)?.title).toBe(
      "Fix conversation naming",
    );
  } finally {
    release();
    desktop.client.closeConnection();
    await host.shutdown();
    await server.shutdown();
  }
});

it("marks live assistant output unread only while another conversation is selected", async () => {
  const store = new InMemoryStore(counterIdGenerator(), fixedClock());
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [
      { id: "fake", providers: () => [new FakeProvider([textStep("first"), textStep("second")])] },
    ],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    host,
    connection: pair.right,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(pair.left);
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const overrides = { instructions: "Be helpful", model: { provider: "fake", model: "fake-1" } };
    const first = await desktop.client.create({ overrides });
    const second = await desktop.client.create({ overrides });
    await desktop.load(first.id);
    desktop.setActiveConversation(first.id as ConversationId);
    await desktop.client.deliver(first.id, "first", "send");
    await service.whenIdle(first.id as ConversationId);
    expect(desktop.unread.size).toBe(0);
    await desktop.load(second.id);
    desktop.setActiveConversation(second.id as ConversationId);
    await desktop.client.deliver(first.id, "second", "send");
    await service.whenIdle(first.id as ConversationId);
    await vi.waitFor(() => expect(desktop.unread.has(first.id as ConversationId)).toBe(true));
    desktop.setActiveConversation(first.id as ConversationId);
    expect(desktop.unread.size).toBe(0);
  } finally {
    desktop.client.closeConnection();
    await server.shutdown();
    await host.shutdown();
  }
});

it("opens a live child with its own identity, snapshot and final transcript while retaining the parent", async () => {
  const provider = new GateProvider("Child result");
  const store = new InMemoryStore();
  const subagents = new SubagentsDefinition((): HarnessService => service);
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    plugins: [{ id: "fake", providers: () => [provider] }, activitiesPlugin, subagents],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    host,
    connection: pair.right,
    server: { name: "test", version: "1" },
  });
  registerFeatureServer(server);
  server.start();
  const desktop = new DesktopSession(pair.left);
  try {
    await desktop.start();
    const root = await desktop.client.create({
      overrides: { model: { provider: "fake", model: "fake-1" } },
    });
    const parentTurn = await store.createTurn(root.id as ConversationId);
    await store.appendItem({
      conversationId: root.id as ConversationId,
      turnId: parentTurn.id,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Parent-only history" }],
    });
    await store.updateTurn(parentTurn.id, "completed");
    const parent = await desktop.load(root.id);
    const child = await subagents.spawn({
      initialHead: null,
      parent: root.id as ConversationId,
      callId: "child",
      agent: "explore",
      name: "Review authentication",
      slug: "auth-review",
      task: "review",
    });
    await provider.started;
    const view = await desktop.load(child.childId);
    expect(view.conversation.id).toBe(child.childId);
    expect(view.subagent).toMatchObject({
      name: "Review authentication",
      slug: "auth-review",
      ancestors: [expect.objectContaining({ id: root.id })],
    });
    expect(view.state.turn.status).toBe("running");
    expect(view.state.cells).not.toContainEqual(
      expect.objectContaining({ text: "Parent-only history" }),
    );
    expect(
      view.state.cells.some(
        (cell) => cell.kind === "user" && cell.text.includes("Assigned task:\nreview"),
      ),
    ).toBe(true);
    expect(parent.conversation.id).toBe(root.id);
    expect(parent.state.turn.status).not.toBe("running");
    provider.release();
    await service.whenIdle(child.childId);
    await vi.waitFor(() => expect(view.state.turn.status).toBe("completed"));
    expect(view.state.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", text: "Child result", streaming: false }),
      ]),
    );
    const revision = parent.subagentRevision;
    await service.deliver(
      child.childId,
      {
        source: { kind: "plugin", pluginId: "subagent_send" },
        content: [{ type: "text", text: "Continue" }],
      },
      "steer",
    );
    await service.whenIdle(child.childId);
    await vi.waitFor(() => expect(parent.subagentRevision).toBeGreaterThan(revision));
    await expect(desktop.client.deliver(child.childId, "new task", "send")).rejects.toThrow(
      "read-only",
    );
    expect(await desktop.load(root.id)).toBe(parent);
    const beforeDismiss = parent.subagentRevision;
    await pair.right.sendNotification("plugin.subagents.event", {
      rootConversationId: root.id,
      event: { type: "subagents.changed", conversationId: root.id, dismissedId: child.childId },
    });
    await vi.waitFor(() => expect(parent.subagentRevision).toBeGreaterThan(beforeDismiss));
    expect(await desktop.load(child.childId)).toBe(view);
  } finally {
    provider.release();
    desktop.client.closeConnection();
    await server.shutdown();
    await host.shutdown();
  }
});

it("isolates background streaming from connection/sidebar/other-chat subscribers and flushes on disconnect", async () => {
  let startBurst!: () => void;
  let finish!: () => void;
  const burstGate = new Promise<void>((resolve) => {
    startBurst = resolve;
  });
  const finishGate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const provider = Object.assign(new FakeProvider([]), {
    async *stream() {
      yield { type: "text_delta" as const, text: "Initial" };
      await burstGate;
      for (let index = 0; index < 500; index++) yield { type: "text_delta" as const, text: "x" };
      yield { type: "text_delta" as const, text: "Tail" };
      await finishGate;
      yield {
        type: "message" as const,
        content: [{ type: "text" as const, text: "Initial" + "x".repeat(500) + "Tail" }],
      };
      yield {
        type: "completed" as const,
        usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 },
      };
    },
  });
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store: new InMemoryStore(),
    home: "/nonexistent-harness-home",
    plugins: [{ id: "fake", providers: () => [provider] }],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    host,
    connection: pair.right,
    server: { name: "test", version: "1" },
  });
  registerFeatureServer(server);
  server.start();
  const desktop = new DesktopSession(pair.left);
  try {
    await desktop.start();
    const overrides = { model: { provider: "fake", model: "fake-1" } };
    const first = await desktop.client.create({ overrides });
    const second = await desktop.client.create({ overrides });
    const selected = await desktop.load(first.id);
    const background = await desktop.load(second.id);
    desktop.setActiveConversation(first.id as ConversationId);
    const selectedSnapshot = selected.snapshot();
    const global = vi.fn();
    const connection = vi.fn();
    const sidebar = vi.fn();
    const selectedChanged = vi.fn();
    desktop.subscribe(global);
    desktop.subscribeConnection(connection);
    desktop.subscribeSidebar(sidebar);
    selected.subscribe(selectedChanged);
    const initial = new Promise<void>((resolve) =>
      desktop.domain.subscribe(second.id as ConversationId, (event) => {
        if (event.type === "text_delta" && "text" in event && event.text === "Initial") resolve();
      }),
    );
    const burst = new Promise<void>((resolve) =>
      desktop.domain.subscribe(second.id as ConversationId, (event) => {
        if (event.type === "text_delta" && "text" in event && event.text === "Tail") resolve();
      }),
    );
    await desktop.client.deliver(second.id, "Stream", "send");
    await initial;
    expect(desktop.unread.has(second.id as ConversationId)).toBe(true);
    sidebar.mockClear();
    startBurst();
    await burst;
    expect(global).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
    expect(sidebar).not.toHaveBeenCalled();
    expect(selectedChanged).not.toHaveBeenCalled();
    expect(selected.snapshot()).toBe(selectedSnapshot);
    expect(background.state.cells.at(-1)).toMatchObject({
      text: "Initial" + "x".repeat(500) + "Tail",
    });
    const closed = new Promise<void>((resolve) => desktop.subscribeConnection(resolve));
    pair.right.end();
    await closed;
    expect(connection).toHaveBeenCalledTimes(1);
    expect(background.snapshot().state.cells.at(-1)).toMatchObject({
      text: "Initial" + "x".repeat(500) + "Tail",
    });
  } finally {
    startBurst();
    finish();
    desktop.client.closeConnection();
    await host.shutdown();
    await server.shutdown();
  }
});

it("moves the messaged conversation to the front of the sidebar in place", async () => {
  const store = new InMemoryStore();
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store,
    home: "/nonexistent-harness-home",
    defaults: { model: { provider: "fake", model: "fake-1" } },
    plugins: [{ id: "fake", providers: () => [new FakeProvider([textStep("done")])] }],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    connection: pair.right,
    host,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(pair.left);
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const first = await desktop.domain.createConversation();
    const second = await desktop.domain.createConversation();
    const root = "/proj";
    desktop.recents.rows = [first, second];
    desktop.projects.rows = [
      { workspaceRoot: "/other", lastUsedAt: 2 },
      { workspaceRoot: root, lastUsedAt: 1 },
    ];
    desktop.projectPages.set(root, {
      rows: [first, second],
      cursor: null,
      loading: false,
      loaded: true,
      error: null,
    });
    const recents = desktop.recents;
    const projects = desktop.projects;
    const projectPage = desktop.projectPages.get(root)!;
    for (const conversation of [first, second]) {
      const view = await desktop.load(conversation.id);
      view.conversation = { ...view.conversation, workspaceRoot: root };
    }
    // Deliver to whichever conversation sorted last, independent of clock granularity.
    const before = desktop.recents.rows.map((row) => row.id);
    const last = desktop.recents.rows.at(-1)!;
    let notified = 0;
    const unsubscribe = desktop.subscribeSidebar(() => {
      notified += 1;
    });
    await desktop.deliver(last.id, "hello", "send");
    await service.whenIdle(last.id);
    // The send path must not reset the lists: same page objects, no refetch storm.
    expect(desktop.recents).toBe(recents);
    expect(desktop.projects).toBe(projects);
    expect(desktop.projectPages.get(root)).toBe(projectPage);
    await vi.waitFor(() => {
      expect(desktop.recents.rows[0]?.id).toBe(last.id);
      expect(desktop.projectPages.get(root)?.rows[0]?.id).toBe(last.id);
      expect(desktop.projects.rows.map((project) => project.workspaceRoot)).toEqual([
        root,
        "/other",
      ]);
    });
    expect(notified).toBeGreaterThan(0);
    unsubscribe();
    expect(desktop.recents.rows.map((row) => row.id).sort()).toEqual([...before].sort());
  } finally {
    desktop.client.closeConnection();
    await host.shutdown();
    await server.shutdown();
  }
});

it("touches sidebar recency on accepted queued human input, excluding plugin input and empty interrupts", async () => {
  const provider = new GateProvider("done");
  const service = new HarnessService({
    codeEvaluator: unusedCodeEvaluator,
    store: new InMemoryStore(),
    home: "/nonexistent-harness-home",
    defaults: { model: { provider: "fake", model: "fake-1" } },
    plugins: [{ id: "fake", providers: () => [provider] }],
  });
  const pair = createInProcessMessageConnectionPair();
  const host = new HarnessRpcHost(service);
  const server = new HarnessRpcSession({
    connection: pair.right,
    host,
    server: { name: "test", version: "1" },
  });
  const desktop = new DesktopSession(pair.left);
  registerFeatureServer(server);
  server.start();
  try {
    await desktop.start();
    const first = await desktop.domain.createConversation();
    const second = await desktop.domain.createConversation();
    const view = await desktop.load(first.id);
    await desktop.deliver(first.id, "start", "send");
    await provider.started;
    desktop.recents.rows = [second, first];

    await desktop.deliver(first.id, "queued human input", "queue");
    expect(desktop.recents.rows.map((row) => row.id)).toEqual([first.id, second.id]);
    expect(view.items).not.toContainEqual(
      expect.objectContaining({
        type: "message",
        content: [{ type: "text", text: "queued human input" }],
      }),
    );

    desktop.recents.rows = [second, first];
    const rejected = vi
      .spyOn(desktop.domain, "deliver")
      .mockRejectedValueOnce(new Error("rejected"));
    await expect(desktop.deliver(first.id, "rejected input", "queue")).rejects.toThrow("rejected");
    rejected.mockRestore();
    expect(desktop.recents.rows.map((row) => row.id)).toEqual([second.id, first.id]);

    await desktop.deliver(first.id, "", "interrupt");
    expect(desktop.recents.rows.map((row) => row.id)).toEqual([second.id, first.id]);
    provider.release();
    await service.whenIdle(first.id);
    await service.deliver(
      first.id,
      {
        source: { kind: "plugin", pluginId: "activities" },
        content: [{ type: "text", text: "plugin completion" }],
      },
      "queue",
    );
    await service.whenIdle(first.id);
    await vi.waitFor(() =>
      expect(view.items).toContainEqual(
        expect.objectContaining({
          type: "message",
          role: "user",
          content: [{ type: "text", text: "plugin completion" }],
        }),
      ),
    );
    expect(desktop.recents.rows.map((row) => row.id)).toEqual([second.id, first.id]);
  } finally {
    provider.release();
    desktop.client.closeConnection();
    await host.shutdown();
    await server.shutdown();
  }
});
