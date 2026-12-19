import { depthOf } from "./spawn.ts";
import { describe, expect, it } from "vitest";
import type {
  Conversation,
  ConversationId,
  ConversationOverrides,
  ConversationRunner,
  HarnessEvent,
  Item,
  ItemId,
  ModelConfig,
  ModelMiddlewareContext,
  ModelRequest,
  ToolMiddlewareContext,
  ToolSchema,
  TurnId,
} from "@harness/protocol";
import { SubagentActivity } from "./activity.ts";
import { textOf } from "@harness/protocol";
import {
  SubagentsDefinition,
  SubagentTool,
  subagentContractResolver,
  subagentsConfigSchema,
} from "./index.ts";

const id = (s: string): ConversationId => s as ConversationId;
const MODEL: ModelConfig = { provider: "fake", model: "fake-1" };

/** A minimal record view for the fake's `getConversation` (only `workspaceRoot` is read). */
const record = (cid: ConversationId, overrides: ConversationOverrides): Conversation => ({
  id: cid,
  workspaceRoot: null,
  overrides,
  head: null,
  title: null,
  createdAt: 0,
  lastUsedAt: 0,
  config: { instructions: "", model: MODEL },
});

interface FakeRunner extends ConversationRunner {
  /** Created child conversations, in creation order (last is the most recent spawn). */
  created: Conversation[];
}

function fakeRunner(): FakeRunner {
  const created: Conversation[] = [];
  const state = new Map<string, unknown>();
  return {
    created,
    scope: async () => {
      throw new Error("Unexpected conversation scope");
    },
    prepare: async () => {},
    registerChild: () => {},
    closeThread: async () => {},
    interruptTurn: () => {},
    isConversationRunning: () => false,
    getLatestTurn: async () => undefined,
    listConversationPage: async () => [],
    async createConversation(opts) {
      const child = record(id(`child${created.length + 1}`), opts.overrides ?? {});
      if (opts.childState) {
        const { plugin, key, value, parentIndexKey } = opts.childState;
        state.set(`${plugin}|${child.id}|${key}`, value);
        state.set(`${plugin}|${opts.parentId}|${parentIndexKey}`, child.id);
      }
      created.push(child);
      return child;
    },
    deliver: async () => {},
    subscribe: () => () => {},
    getConversation: async (cid) => created.find((c) => c.id === cid) ?? record(cid, {}),
    putPluginState: async (plugin, cid, key, value) => {
      state.set(`${plugin}|${cid}|${key}`, value);
    },
    getPluginState: async (plugin, cid, key) => state.get(`${plugin}|${cid}|${key}`),
  };
}

/** A fake ConfigReader returning a fixed catalog slice for any conversation. */
const fakeReader = (cfg: unknown): { get: () => Promise<unknown> } => ({
  get: () => Promise.resolve(cfg),
});

function spawnDefinition(runner: ConversationRunner, config: unknown) {
  const def = new SubagentsDefinition(() => runner);
  def.create(fakeReader(subagentsConfigSchema.parse(config)) as never);
  return def;
}

function ctx(conversationId: ConversationId, callId = "call_1"): ToolMiddlewareContext {
  return {
    conversationId,
    callId,
    requestHead: "request-head" as ItemId,
    signal: new AbortController().signal,
    service: () => undefined,
    emit: () => {},
    deliver: () => {},
    toolMeta: () => undefined,
    toolContract: () => undefined,

    setResultAnnotation: () => {},
    putBlob: () => Promise.resolve({ id: "b", bytes: 0, contentType: "text/plain" }),
    request: () => Promise.resolve({}),
  };
}

const AGENT = {
  name: "researcher",
  description: "looks things up",
  systemPrompt: "you are a researcher",
  tools: { allow: ["read", "subagent"] },
};

it("bounds roster notices and respects the request's actual tool scope and limits", async () => {
  const runner = fakeRunner();
  runner.listConversationPage = async (limit) => runner.created.slice(0, limit);
  const cfg = subagentsConfigSchema.parse({ maxChildren: 25 });
  const definition = new SubagentsDefinition(() => runner);
  const plugin = definition.create({ get: async <C>() => cfg as C });
  const parent = id("root");
  const active: Item[] = [];
  const notice = async (...toolNames: string[]) => {
    const items = await plugin.contextItems!(
      { active: async () => active, service: () => undefined },
      { type: "agentRequest", conversationId: parent, model: MODEL, toolNames },
    );
    active.push(...(items as Item[]));
    return textOf(items.flatMap((item) => (item.type === "context" ? item.content : [])));
  };
  const start = (slug: string) =>
    definition.spawn({
      parent,
      initialHead: null,
      agent: "general",
      name: slug,
      slug,
      task: "inspect",
    });
  await start("private-child");
  expect(await notice()).toBe("");
  const hidden = await notice("subagent");
  expect(hidden).toContain("1/25");
  expect(hidden).not.toMatch(/private-child|subagent_send|subagent_dismiss/);
  const listOnly = await notice("subagent_list", "subagent_dismiss");
  expect(listOnly).toContain("private-child");
  expect(listOnly).not.toMatch(/slot|free|subagent_send/);
  expect(await notice()).toMatch(/unavailable/);
  expect(await notice()).toBe("");
  runner.created[0]!.closed = true;
  const closed = await notice("subagent", "subagent_list", "subagent_send");
  expect(closed).toMatch(/private-child.*closed/);
  expect(closed).not.toContain("subagent_send");
  for (let n = 1; n <= 21; n++) await start(`worker-${n}`);
  const partial = await notice("subagent", "subagent_list");
  expect(partial).toContain("worker-19");
  expect(partial).not.toMatch(/worker-20|worker-21|\d+ free/);
  expect(partial).toContain("subagent_list");
});

describe("SubagentTool — spawn", () => {
  it("keeps the child identifiable if its initial task cannot be delivered", async () => {
    const runner = fakeRunner();
    runner.deliver = async () => {
      throw new Error("admission refused");
    };
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [AGENT] }));
    const owner = id("parent");
    await expect(
      tool.execute(
        { agent: AGENT.name, name: "Review", slug: "review", task: "Inspect the changes" },
        ctx(owner),
      ),
    ).rejects.toThrow(/Review \[review\].*admission refused/);
    const [child] = runner.created;
    expect(await runner.getPluginState("subagents", owner, "slug:review")).toBe(child!.id);
    expect(await runner.getPluginState("subagents", child!.id, "spawn")).toMatchObject({
      parent: { conversationId: owner },
    });
  });

  it("keeps parent-supplied task identity and rejects duplicate slugs across concurrent calls and sessions", async () => {
    const runner = fakeRunner();
    const definition = spawnDefinition(runner, { agents: [AGENT] });
    const args = {
      agent: "researcher",
      name: "Review authentication",
      slug: "auth-review",
      task: "review",
    };
    const results = await Promise.allSettled(
      ["first", "second"].map((callId) =>
        definition.spawn({ ...args, parent: id("parent"), callId, initialHead: null }),
      ),
    );
    expect(runner.created).toHaveLength(1);
    expect(results).toContainEqual({
      status: "fulfilled",
      value: { childId: runner.created[0]!.id, name: args.name, slug: args.slug },
    });
    expect(results.find((result) => result.status === "rejected")?.reason).toHaveProperty(
      "message",
      "subagent slug already exists: auth-review",
    );
    const fresh = new SubagentTool(spawnDefinition(runner, { agents: [AGENT] }));
    expect((await fresh.execute(args, ctx(id("parent"), "third"))).status).toBe("error");
    expect((await fresh.execute(args, ctx(id("other")))).status).toBe("ok");
    expect(runner.created).toHaveLength(2);
  });

  it("rejects attempts to select an unknown profile or inject child overrides programmatically", async () => {
    const runner = fakeRunner();
    const definition = spawnDefinition(runner, { agents: [AGENT] });
    const request = {
      parent: id("parent"),
      callId: "first",
      initialHead: null,
      name: "Review",
      slug: "review",
      task: "inspect",
    };
    await expect(definition.spawn({ ...request, agent: "ghost" })).rejects.toThrow("unknown agent");
    const injected = {
      ...request,
      agent: AGENT.name,
      overrides: { instructions: "replace profile" },
    };
    await expect(definition.spawn(injected)).rejects.toThrow(/overrides/);
    expect(runner.created).toHaveLength(0);
  });

  it("cancels a queued spawn without letting a later request overtake unpublished membership", async () => {
    const gate = () => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => (open = resolve));
      return { promise, open };
    };
    const runner = fakeRunner();
    const definition = spawnDefinition(runner, { agents: [AGENT] });
    const parent = id("parent");
    const request = {
      parent,
      agent: AGENT.name,
      slug: "review",
      name: "Review",
      task: "inspect",
      initialHead: null,
    };
    const checking = gate(),
      publish = gate(),
      delivery = gate();
    let firstCheck = true;
    runner.listConversationPage = async () => {
      if (firstCheck) {
        firstCheck = false;
        checking.open();
        await publish.promise;
      }
      return [];
    };
    runner.deliver = async (_id, seed) => {
      if (typeof seed === "string" && seed.endsWith("first task")) await delivery.promise;
    };
    const first = definition.spawn({ ...request, callId: "first", task: "first task" });
    await checking.promise;
    try {
      const controller = new AbortController();
      const contender = definition.spawn({
        ...request,
        callId: "cancelled",
        slug: "cancelled",
        signal: controller.signal,
      });
      controller.abort(new Error("withdrawn"));
      await expect(contender).rejects.toThrow("withdrawn");
      const later = definition.spawn({ ...request, callId: "later" });
      // Let a different parent complete a full admission while the first parent remains locked.
      const independent = await definition.spawn({
        ...request,
        parent: id("other"),
        callId: "independent",
      });
      expect(runner.created.map((child) => child.id)).toEqual([independent.childId]);
      publish.open();
      await expect(later).rejects.toThrow("slug already exists");
      expect(runner.created).toHaveLength(2);
    } finally {
      publish.open();
      delivery.open();
      await first;
    }
  });

  it("returns the launched child identity and stamps parentage", async () => {
    const runner = fakeRunner();
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [AGENT], maxDepth: 3 }));

    const result = await tool.execute(
      { agent: "researcher", name: "Research task", slug: "research-task", task: "find x" },
      ctx(id("parent")),
    );
    expect(result.status).toBe("ok");

    const child = runner.created[0]!;
    // Durable parentage stamped in plugin_state — NOT in settings/overrides (settings vs metadata).
    expect(child.overrides).not.toHaveProperty("plugins");
    expect(await runner.getPluginState("subagents", child.id, "spawn")).toEqual({
      parent: { conversationId: id("parent"), callId: "call_1" },
      agent: "researcher",
      name: "Research task",
      slug: "research-task",
    });
    expect(result.structured).toEqual({
      childId: child.id,
      name: "Research task",
      slug: "research-task",
    });
  });

  it("errors on an unknown agent and spawns nothing", async () => {
    const runner = fakeRunner();
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [AGENT], maxDepth: 3 }));
    const result = await tool.execute(
      { agent: "ghost", name: "Research task", slug: "research-task", task: "x" },
      ctx(id("parent")),
    );
    expect(result.status).toBe("error");
    expect(textOf(result.forModel)).toContain("unknown agent: ghost");
    expect(runner.created).toHaveLength(0);
  });
});

describe("SubagentTool — depth", () => {
  it("refuses to spawn when the parent is already at maxDepth", async () => {
    const runner = fakeRunner();
    // Seed parentage so the dispatching conversation is itself a depth-1 child (maxDepth 1 ⇒ leaf).
    await runner.putPluginState("subagents", id("parent"), "spawn", {
      parent: { conversationId: id("grandparent"), callId: "x" },
      agent: "researcher",
    });
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [AGENT], maxDepth: 1 }));
    const result = await tool.execute(
      { agent: "researcher", name: "Research task", slug: "research-task", task: "x" },
      ctx(id("parent")),
    );
    expect(result.status).toBe("error");
    expect(textOf(result.forModel)).toContain("depth limit");
    expect(runner.created).toHaveLength(0);
  });

  it("keeps the agent's full scope at any depth (recursion is bounded by the spawn check, not scope stripping)", async () => {
    const runner = fakeRunner();
    // depthOf(parent) = 1; with maxDepth 2 the child sits at depth 2 — still allowed to spawn, and
    // still carries its full scope. The NEXT spawn (parentDepth 2 ≥ 2) is what gets refused.
    await runner.putPluginState("subagents", id("parent"), "spawn", {
      parent: { conversationId: id("grandparent"), callId: "x" },
      agent: "researcher",
    });
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [AGENT], maxDepth: 2 }));
    await tool.execute(
      { agent: "researcher", name: "Research task", slug: "research-task", task: "x" },
      ctx(id("parent")),
    );
    expect(runner.created[0]!.overrides.tools).toEqual({ allow: ["read", "subagent"] });
  });

  it("a child whose agent omits `subagent` cannot delegate", async () => {
    const runner = fakeRunner();
    const leaf = { ...AGENT, tools: { allow: ["read"] } };
    const tool = new SubagentTool(spawnDefinition(runner, { agents: [leaf], maxDepth: 3 }));
    await tool.execute(
      { agent: "researcher", name: "Research task", slug: "research-task", task: "x" },
      ctx(id("parent")),
    );
    expect(runner.created[0]!.overrides.tools).toEqual({ allow: ["read"] });
  });
});

describe("depthOf", () => {
  it("walks the durable plugin_state parent links", async () => {
    const runner = fakeRunner();
    await runner.putPluginState("subagents", id("c"), "spawn", {
      parent: { conversationId: id("b"), callId: "x" },
      agent: "a",
    });
    await runner.putPluginState("subagents", id("b"), "spawn", {
      parent: { conversationId: id("a"), callId: "x" },
      agent: "a",
    });
    expect(await depthOf(runner, id("c"), 5)).toBe(2);
    expect(await depthOf(runner, id("a"), 5)).toBe(0); // top-level: no spawn mark
  });
});

describe("subagentsConfigSchema — built-in agents", () => {
  it("ships general + explore when `agents` is unset, and replacing it drops the built-ins", () => {
    // Role guidance does not change tool scope.
    const defaults = subagentsConfigSchema.parse({});
    expect(defaults.agents.map((a) => a.name)).toEqual(["general", "explore"]);
    const explore = defaults.agents.find((a) => a.name === "explore")!;
    expect(explore.tools).toBeUndefined();
    expect(defaults.agents.find((a) => a.name === "general")!.tools).toBeUndefined();

    // Setting `agents` replaces wholesale (no merge) — the built-ins are gone unless redeclared.
    const replaced = subagentsConfigSchema.parse({
      agents: [{ name: "researcher", description: "r", systemPrompt: "r" }],
    });
    expect(replaced.agents.map((a) => a.name)).toEqual(["researcher"]);
  });

  it("rejects a malformed agent definition", () => {
    expect(() => subagentsConfigSchema.parse({ agents: [{ name: "x" }] })).toThrow(); // missing description + systemPrompt
  });
});

describe("subagentContractResolver", () => {
  const baseTool = {
    kind: "function" as const,
    name: "subagent",
    description: "base",
    parameters: {
      type: "object",
      properties: { agent: { type: "string" }, task: { type: "string" } },
    },
  };
  const mwCtx = (): ModelMiddlewareContext => ({
    conversationId: id("c"),
    signal: new AbortController().signal,
    toolMeta: () => undefined,
    reportRetry: () => {},
  });
  /** Drains the middleware into the request the next handler actually saw. */
  const applied = async (
    mw: ReturnType<typeof subagentContractResolver>,
    tools: ToolSchema[],
  ): Promise<ModelRequest | undefined> => {
    const request: ModelRequest = {
      items: [],
      modelConfig: { provider: "x", model: "y" },
      tools,
    };
    const contracts = await Promise.all(tools.map(async (input) => await mw({ input }, mwCtx())));
    return {
      ...request,
      tools: contracts.flatMap((contract) => (contract ? [contract.input] : [])),
    };
  };

  it("constrains `agent` to the catalog names and lists the roster in the description", async () => {
    const mw = subagentContractResolver(
      fakeReader({
        agents: [
          { name: "researcher", description: "finds things", systemPrompt: "s" },
          { name: "coder", description: "writes code", systemPrompt: "s" },
        ],
      }) as never,
    );
    const seen = await applied(mw, [baseTool]);
    const tool = seen!.tools![0] as unknown as {
      parameters: { properties: { agent: { enum?: string[] } } };
      description: string;
    };
    expect(tool.parameters.properties.agent.enum).toEqual(["researcher", "coder"]);
    expect(tool.description).toContain("researcher");
    expect(tool.description).toContain("coder");
  });

  it("drops the tool when no agents are configured", async () => {
    const mw = subagentContractResolver(fakeReader({ agents: [] }) as never);
    const seen = await applied(mw, [baseTool]);
    expect(seen!.tools).toHaveLength(0);
  });

  it("leaves the request untouched when the subagent tool isn't offered", async () => {
    const mw = subagentContractResolver(
      fakeReader({ agents: [{ name: "a", description: "d", systemPrompt: "s" }] }) as never,
    );
    const other = {
      kind: "function" as const,
      name: "read",
      description: "r",
      parameters: { type: "object", properties: {} },
    };
    const seen = await applied(mw, [other]);
    expect(seen!.tools).toEqual([other]);
  });
});

describe("SubagentActivity — tool peek log", () => {
  const childId = id("tools-child");
  const turnId = "t" as TurnId;
  let seq = 100;
  const callItem = (callId: string, name: string, args: unknown): Item => ({
    id: `c${++seq}` as ItemId,
    conversationId: childId,
    turnId,
    seq,
    parent: null,
    createdAt: 0,
    type: "tool_call",
    callId,
    name,
    args,
  });
  const resultItem = (callId: string, status: "ok" | "error", text: string): Item => ({
    id: `r${++seq}` as ItemId,
    conversationId: childId,
    turnId,
    seq,
    parent: null,
    createdAt: 0,
    type: "tool_result",
    callId,
    status,
    content: [{ type: "text", text }],
  });
  const appended = (item: Item): HarnessEvent => ({
    type: "item.appended",
    conversationId: childId,
    item,
  });
  const activityWith = () =>
    new SubagentActivity({ runner: fakeRunner(), childId, turnId, title: "explore" });

  it("pushes args preview on call and rewrites the same line on ok", () => {
    const activity = activityWith();
    activity.onEvent(appended(callItem("a1", "read", { path: "/tmp/x.txt" })));
    expect(textOf(activity.peek())).toBe('→ read {"path":"/tmp/x.txt"}');
    activity.onEvent(appended(resultItem("a1", "ok", "file bytes")));
    // Same line rewritten in place — no extra line appended.
    expect(textOf(activity.peek())).toBe('→ read {"path":"/tmp/x.txt"} — ok');
  });

  it("rewrites the same line with a fail content preview", () => {
    const activity = activityWith();
    activity.onEvent(appended(callItem("b1", "bash", { command: "exit 1" })));
    activity.onEvent(appended(resultItem("b1", "error", "boom happened")));
    expect(textOf(activity.peek())).toBe('→ bash {"command":"exit 1"} — fail: boom happened');
  });

  it("matches parallel calls by callId even when results arrive out of order", () => {
    const activity = activityWith();
    activity.onEvent(appended(callItem("p1", "read", { path: "a" })));
    activity.onEvent(appended(callItem("p2", "read", { path: "b" })));
    expect(textOf(activity.peek())).toBe('→ read {"path":"a"}\n→ read {"path":"b"}');
    // Second call settles first — each result rewrites its own call line.
    activity.onEvent(appended(resultItem("p2", "error", "missing")));
    expect(textOf(activity.peek())).toBe(
      '→ read {"path":"a"}\n→ read {"path":"b"} — fail: missing',
    );
    activity.onEvent(appended(resultItem("p1", "ok", "contents")));
    expect(textOf(activity.peek())).toBe(
      '→ read {"path":"a"} — ok\n→ read {"path":"b"} — fail: missing',
    );
  });

  it("truncates long args and failure previews to ~100 chars", () => {
    const activity = activityWith();
    const longArgs = { command: "x".repeat(200) };
    activity.onEvent(appended(callItem("t1", "bash", longArgs)));
    const callLine = textOf(activity.peek());
    const rawArgs = JSON.stringify(longArgs);
    expect(callLine).toBe(`→ bash ${rawArgs.slice(0, 100)}…`);
    activity.onEvent(appended(resultItem("t1", "error", "y".repeat(200))));
    expect(textOf(activity.peek())).toBe(
      `→ bash ${rawArgs.slice(0, 100)}… — fail: ${"y".repeat(100)}…`,
    );
  });

  it("appends a fallback line for an orphan result", () => {
    const activity = activityWith();
    activity.onEvent(appended(resultItem("ghost", "ok", "late")));
    expect(textOf(activity.peek())).toBe("→ ghost — ok");
  });

  it("shows a late result when its original call has left the transcript tail", () => {
    const activity = activityWith();
    for (let n = 0; n < 60; n++) activity.onEvent(appended(callItem(`c${n}`, "read", { n })));
    activity.onEvent(appended(resultItem("c0", "error", "missing")));
    const lines = textOf(activity.peek()).split("\n");
    expect(lines).toHaveLength(40);
    expect(lines.at(-1)).toContain("c0 — fail: missing");
  });
});

it.each(["commentary", "final_answer", "future_provider_phase"])(
  "previews phase %s without labels and replaces it with the committed message",
  async (phase) => {
    const childId = id("preview-child");
    const turnId = "t" as TurnId;
    const activity = new SubagentActivity({
      runner: fakeRunner(),
      childId,
      turnId,
      title: "explore",
    });
    activity.onEvent({
      type: "text_delta",
      conversationId: childId,
      turnId,
      phase,
      text: "Checking ",
    });
    activity.onEvent({
      type: "text_delta",
      conversationId: childId,
      turnId,
      phase,
      text: "authentication",
    });
    expect(textOf(activity.peek())).toBe("assistant: Checking authentication");
    activity.onEvent({
      type: "item.appended",
      conversationId: childId,
      item: {
        id: "message" as ItemId,
        conversationId: childId,
        turnId,
        seq: 1,
        parent: null,
        createdAt: 0,
        type: "message",
        role: "assistant",
        phase,
        content: [{ type: "text", text: "Checking authentication" }],
      },
    });
    expect(textOf(activity.peek())).toBe("assistant: Checking authentication");
    activity.onEvent({ type: "text_delta", conversationId: childId, turnId, text: "Found it" });
    expect(textOf(activity.peek())).toBe("assistant: Checking authentication\nassistant: Found it");
    activity.onEvent({
      type: "item.appended",
      conversationId: childId,
      item: {
        id: "final" as ItemId,
        conversationId: childId,
        turnId,
        seq: 2,
        parent: null,
        createdAt: 0,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Found it" }],
      },
    });
    activity.onEvent({ type: "turn.status", conversationId: childId, turnId, status: "completed" });
    expect(textOf((await activity.done).view)).toBe("Found it");
    expect(textOf(activity.peek())).toBe("assistant: Checking authentication\nassistant: Found it");
  },
);
