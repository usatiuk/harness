import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  isKernelEvent,
  okResult,
  textOf,
  type HarnessEvent,
  type Item,
  type ModelProvider,
  type ModelRequest,
  type Tool,
  type ToolMode,
  type ConversationId,
  type Store,
  type Plugin,
  type CompactionStrategy,
  type ToolContract,
  type CustomToolInput,
  type ModelCapabilities,
} from "@harness/protocol";
import { HarnessClient, createInProcessMessageConnectionPair, decodeItem } from "@harness/client";
import { SqliteStore } from "@harness/store-sqlite";
import { buildResponseParams, buildChatParams } from "@harness/openai-core";
import { buildMessages } from "@harness/anthropic-core";
import { reconcileConversation, modelCompaction } from "@harness/core";
import { InMemoryStore } from "@harness/store";
import { FakeProvider, interleavedStep, textStep, toolStep, type FakeStep } from "@harness/testkit";
import {
  localExecutionPlugin,
  LocalExecutionContext,
  selectUserShell,
  executionFunctionTool,
  executionOf,
  executionEscalationOf,
} from "@harness/execution";
import { activitiesOf, activitiesPlugin, type ActivityResult } from "@harness/activities";
import { workspacePlugin } from "@harness/workspace";
import { createAgentsPlugin } from "@harness/agents";
import { approvalPlugin, isApprovalRequest } from "@harness/approval";
import { autoApprovalPlugin } from "@harness/auto-approval";
import { outputPlugin } from "@harness/output";
import { SubagentsDefinition } from "@harness/subagents";
import { QuickJsEvaluator } from "@harness/code-mode";
import { HarnessService } from "./service.ts";
import { HarnessRpcSession } from "./rpc-session.ts";
import { HarnessRpcHost } from "./rpc-host.ts";

const roots: string[] = [];
const sessions: { svc: HarnessService; id: ConversationId }[] = [];
afterEach(async () => {
  for (const { svc, id } of sessions.splice(0)) await svc.deactivateSession(id, { force: true });
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const results = (items: Item[]) =>
  items.filter(
    (item): item is Extract<Item, { type: "tool_result" }> => item.type === "tool_result",
  );
const calls = (items: Item[]) =>
  items.filter((item): item is Extract<Item, { type: "tool_call" }> => item.type === "tool_call");
const evalStep = (code: string) => toolStep("outer", "eval", { code });
async function expectWorkspaceSpill(directory: string, view: string, expected: string) {
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  const reference = /full output preserved at (.+?) —/.exec(view)?.[1];
  expect(reference).toBeDefined();
  // Compare file identities: Windows can spell the same temp directory with an 8.3 alias.
  const actual = await stat(reference!, { bigint: true });
  const stored = await stat(join(directory, files[0]!), { bigint: true });
  expect([actual.dev, actual.ino]).toEqual([stored.dev, stored.ino]);
  expect(await readFile(reference!)).toEqual(Buffer.from(expected));
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type RecordedRequest = ModelRequest & { conversationId: ConversationId };

function scripted(steps: FakeStep[]) {
  return new FakeProvider(
    steps.map((step) =>
      step.map((event) =>
        event.type === "completed"
          ? { ...event, usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 3 } }
          : event,
      ),
    ),
  );
}

async function setup(
  steps: FakeStep[] | ((request: RecordedRequest, parent: ConversationId) => FakeStep),
  tools: Tool[] = [],
  mode: ToolMode = "code-only",
  pluginConfig: Record<string, unknown> = {},
  options: {
    store?: Store;
    execution?: Plugin | null;
    compaction?: CompactionStrategy;
    allow?: string[];
    preferredEditTool?: "patch" | "replace";
    customToolInput?: CustomToolInput;
    modelCapabilities?: Record<
      string,
      Pick<ModelCapabilities, "customToolInput" | "preferredEditTool">
    >;
    showNames?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "harness-code-"));
  roots.push(root);
  const provider = scripted(Array.isArray(steps) ? steps : []);
  const requests: RecordedRequest[] = [];
  const recorded: ModelProvider = {
    provider: provider.provider,
    capabilities: (model) => ({
      ...provider.capabilities(),
      ...(options.customToolInput ? { customToolInput: options.customToolInput } : {}),
      ...options.modelCapabilities?.[model],
      ...(options.preferredEditTool ? { preferredEditTool: options.preferredEditTool } : {}),
    }),
    validateConfig: () => {},
    listModels: () => [],
    stream: (request, _signal, ctx) => {
      const recorded = { ...request, conversationId: ctx.conversationId };
      requests.push(recorded);
      return typeof steps === "function"
        ? scripted([steps(recorded, conversation.id)]).stream()
        : provider.stream();
    },
  };
  const store = options.store ?? new InMemoryStore();
  const subagents = new SubagentsDefinition((): HarnessService => svc);
  const svc = new HarnessService({
    store,
    home: join(root, "home"),
    codeEvaluator: new QuickJsEvaluator(),
    defaults: {
      model: { provider: "fake", model: "fake-1" },
      tools: {
        mode,
        ...(options.allow ? { allow: options.allow } : {}),
        ...(options.showNames === undefined ? {} : { showNames: options.showNames }),
      },
      plugins: { approval: { outOfWorkspace: "allow" }, ...pluginConfig },
    },
    plugins: [
      {
        id: "fake",
        providers: () => [recorded],
        tools: () => tools,
        ...(options.compaction ? { policies: () => ({ compaction: options.compaction! }) } : {}),
      },
      ...(options.execution === null ? [] : [options.execution ?? localExecutionPlugin]),
      activitiesPlugin,
      ...(options.execution === null ? [] : [workspacePlugin]),
      approvalPlugin,
      createAgentsPlugin(join(root, "home")),
      autoApprovalPlugin,
      outputPlugin,
      subagents,
    ],
  });
  const events: HarnessEvent[] = [];
  svc.subscribe((event) => events.push(event));
  const conversation = await svc.createConversation({ cwd: root });
  sessions.push({ svc, id: conversation.id });
  const run = async () => {
    await svc.deliver(conversation.id, "perform the task", "send");
    await svc.whenIdle(conversation.id);
    return store.listActiveItems(conversation.id);
  };
  return { svc, store, requests, events, root, conversation, run, provider };
}

it("identifies the eval code field and limit before running oversized code", async () => {
  const { run } = await setup([evalStep("x".repeat(65537)), textStep("done")]);
  const [rejection] = results(await run());
  expect(rejection?.status).toBe("error");
  expect(textOf(rejection!.content)).toMatch(/arguments.*eval.*code.*65536.*character/i);
});

const catalogTool = (name: string, description = "catalog fixture"): Tool => ({
  name,
  description,
  input: { kind: "function", schema: z.strictObject({}) },
  outputSchema: { type: "object", properties: { value: { type: "number" } } },
  exposure: { direct: false, code: true },
  execute: async () => ({ ...okResult("called"), structured: { value: 42 } }),
});

it.each([true, false])(
  "keeps complete nested input separate from history with execution=%s",
  async (execution) => {
    const text = "not-for-model:".repeat(3000) + "\nselected tail";
    const f = await setup(
      [
        evalStep(
          `const r = await tools.call("lookup", {}); return r.content[0].text.split("\\n").at(-1);`,
        ),
        textStep("done"),
      ],
      [{ ...catalogTool("lookup"), execute: async () => okResult(text) }],
      "code-only",
      {},
      execution ? {} : { execution: null },
    );
    const items = await f.run();
    expect(textOf(results(items).find((item) => item.callId === "outer")!.content)).toContain(
      "selected tail",
    );
    const child = results(items).find((item) => item.parentCallId)!;
    expect(textOf(child.content)).not.toContain("selected tail");
    expect(Buffer.from(await f.store.getBlob(child.full!)).toString()).toBe(text);
    expect(JSON.stringify(f.requests.at(-1))).not.toContain("not-for-model:");
  },
);

it("bounds nested history and events even for results rejected by the guest bridge", async () => {
  const text = "x".repeat(32 * 1024 * 1024);
  const f = await setup(
    [evalStep('await tools.call("lookup", {});'), textStep("done")],
    [{ ...catalogTool("lookup"), execute: async () => okResult(text) }],
  );
  const items = results(await f.run());
  const child = items.find((item) => item.parentCallId)!;
  expect(items.find((item) => item.callId === "outer")!.status).toBe("error");
  expect(Buffer.byteLength(JSON.stringify(child))).toBeLessThan(20_000);
  expect(Buffer.from(await f.store.getBlob(child.full!)).toString()).toBe(text);
  const publication = f.events.find(
    (event) => isKernelEvent(event) && event.type === "item.appended" && event.item.id === child.id,
  );
  expect(publication).toMatchObject({ item: child });
});
const discoveryOutput = (items: Item[], id: string) =>
  JSON.parse(textOf(results(items).find((item) => item.callId === id)!.content)) as {
    tools: {
      input: { name: string; description: string };
      outputSchema?: Record<string, unknown>;
    }[];
    oversized: string[];
  };

it.each([
  { code: 'return "x".repeat(100000);', file: JSON.stringify("x".repeat(100000)), status: "ok" },
  {
    // The projected head plus pointer exceeds the generic limit, so a second projection would spill again.
    code: 'for (let i=0;i<150;i++) emitContent([{type:"text",text:"x".repeat(200)+"\\n"}]); throw new Error("after emit");',
    file: ("x".repeat(200) + "\n").repeat(150),
    status: "error",
  },
])(
  "preserves oversized explicit eval output in one workspace file ($status)",
  async ({ code, file, status }) => {
    const fixture = await setup([evalStep(code), textStep("done")], []);
    const result = results(await fixture.run()).find((item) => item.callId === "outer")!;
    expect(result.status).toBe(status);
    const directory = join(fixture.root, ".harness", fixture.conversation.id, "outputs");
    const view = textOf(result.content);
    expect(Buffer.byteLength(view)).toBeLessThan(20_000);
    expect(view.startsWith(file.slice(0, 16 * 1024))).toBe(true);
    if (status === "error") expect(view).toContain("after emit");
    await expectWorkspaceSpill(directory, view, file);
  },
);

it("preserves the requested read_file window beyond the generic output budget", async () => {
  const fixture = await setup(
    [toolStep("read", "read_file", { path: "wide.txt", offset: 1, limit: 160 }), textStep("done")],
    [],
    "hybrid",
  );
  const lines = Array.from({ length: 162 }, (_, i) => `${i}: ${"x".repeat(120)}`);
  await writeFile(join(fixture.root, "wide.txt"), lines.join("\n"));
  const read = results(await fixture.run()).find((item) => item.callId === "read")!;
  expect(read.status).toBe("ok");
  expect(textOf(read.content)).toContain(lines.slice(1, 161).join("\n"));
});

describe("ordinary tool discovery", () => {
  it.each(["hybrid", "code-only"] as const)(
    "%s lists only scoped deferred names by default without marking their definitions learned",
    async (mode) => {
      for (const showNames of [undefined, false]) {
        const fixture = await setup(
          [toolStep("search", "tool_search", { queries: ["deferred"] }), textStep("done")],
          [
            catalogTool("z_deferred"),
            catalogTool("a_deferred"),
            catalogTool("excluded_deferred"),
            { ...catalogTool("entry"), exposure: { direct: true, code: false }, essential: true },
          ],
          mode,
          {},
          {
            ...(showNames === undefined ? {} : { showNames }),
            allow: ["z_deferred", "a_deferred", "entry"],
          },
        );
        const items = await fixture.run();
        const descriptions = fixture.requests.map(
          (request) => request.tools!.find((tool) => tool.name === "eval")!.description,
        );
        expect(descriptions[1]).toBe(descriptions[0]);
        expect(descriptions[0]).not.toContain("excluded_deferred");
        expect(discoveryOutput(items, "search").tools.map((tool) => tool.input.name)).toEqual([
          "a_deferred",
          "z_deferred",
        ]);
      }
    },
  );

  it("hybrid declares only essential tools and gates ordinary direct calls consistently", async () => {
    const fixture = await setup(
      [
        toolStep("essential-direct", "basic", {}),
        toolStep("other-direct", "other", {}),
        evalStep('return await tools.call("other", {});'),
        textStep("done"),
      ],
      [
        { ...catalogTool("basic"), exposure: { direct: true, code: true }, essential: true },
        { ...catalogTool("other"), exposure: { direct: true, code: true } },
      ],
      "hybrid",
      {},
      { execution: null },
    );
    const items = await fixture.run();
    expect(fixture.requests[0]!.tools!.map((tool) => tool.name)).toEqual([
      "activity_kill",
      "activity_list",
      "activity_peek",
      "basic",
      "eval",
      "subagent",
      "subagent_dismiss",
      "subagent_list",
      "subagent_send",
      "tool_describe",
      "tool_search",
      "wait",
    ]);
    expect(results(items).find((item) => item.callId === "essential-direct")?.status).toBe("ok");
    expect(results(items).find((item) => item.callId === "other-direct")?.status).toBe("error");
    expect(results(items).find((item) => item.parentCallId === "outer")?.status).toBe("ok");
    expect(
      fixture.requests[0]!.tools!.find((tool) => tool.name === "eval")?.description,
    ).not.toContain('"name":"basic"');
  });
  it("offers discovery in every mode and never promotes deferred tools to direct calls", async () => {
    for (const mode of ["hybrid", "code-only"] as const) {
      const fixture = await setup(
        [
          toolStep("search", "tool_search", { queries: ["catalog"] }),
          toolStep("describe", "tool_describe", { name: "catalog_item" }),
          toolStep("guess", "catalog_item", {}),
          evalStep('return await tools.call("catalog_item", {});'),
          textStep("done"),
        ],
        [catalogTool("catalog_item")],
        mode,
        { approval: { inWorkspace: "deny", outOfWorkspace: "deny" } },
      );
      const items = await fixture.run();
      const visible = fixture.requests[0]!.tools!.map((tool) => tool.name);
      expect(visible).toContain("tool_search");
      expect(visible).toContain("tool_describe");
      expect(visible).not.toContain("catalog_item");
      expect(discoveryOutput(items, "search").tools[0]?.input.name).toBe("catalog_item");
      expect(results(items).find((item) => item.callId === "describe")?.status).toBe("ok");
      expect(results(items).find((item) => item.callId === "guess")?.status).toBe("error");
      expect(textOf(results(items).find((item) => item.callId === "guess")!.content)).toContain(
        "unavailable through model interface",
      );
      for (const request of fixture.requests)
        expect(request.tools?.map((tool) => tool.name)).not.toContain("catalog_item");
      expect(results(items).find((item) => item.parentCallId)?.status).toBe("error");
      expect(
        fixture.events.some((event) => isKernelEvent(event) && event.type === "request.created"),
      ).toBe(false);
    }
  });

  it("skips already declared and discovered tools before limiting searches, while describe stays explicit", async () => {
    const tools = Array.from({ length: 15 }, (_, i) =>
      catalogTool(`catalog_${String(i).padStart(2, "0")}`),
    );
    tools[0] = { ...tools[0]!, exposure: { direct: true, code: true }, essential: true };
    const fixture = await setup(
      [
        toolStep("pre-described", "tool_describe", { name: "catalog_13" }),
        toolStep("first", "tool_search", { queries: ["catalog"] }),
        toolStep("overlap", "tool_search", { queries: ["fixture catalog"] }),
        toolStep("again", "tool_search", { queries: ["catalog"] }),
        toolStep("describe1", "tool_describe", { name: "catalog_00" }),
        toolStep("describe2", "tool_describe", { name: "catalog_00" }),
        textStep("done"),
      ],
      tools,
      "hybrid",
    );
    const items = await fixture.run();
    const first = discoveryOutput(items, "first").tools.map((tool) => tool.input.name);
    expect(first).toHaveLength(12);
    expect(first).not.toContain("catalog_00");
    expect(discoveryOutput(items, "overlap").tools.map((tool) => tool.input.name)).toEqual([
      "catalog_14",
    ]);
    expect(discoveryOutput(items, "again").tools).toEqual([]);
    for (const id of ["describe1", "describe2"]) {
      const item = results(items).find((item) => item.callId === id)!;
      expect(JSON.parse(textOf(item.content))).toMatchObject({
        input: { name: "catalog_00" },
        outputSchema: tools[0].outputSchema,
      });
    }
  });

  it("derives discovery from the current branch across reload, actual compaction, and rewind", async () => {
    const fixture = await setup(
      [
        toolStep("learn", "tool_search", { queries: ["catalog"] }),
        textStep("done"),
        toolStep("reload", "tool_search", { queries: ["catalog"] }),
        textStep("done"),
        textStep("summary"),
        toolStep("fold", "tool_search", { queries: ["catalog"] }),
        textStep("done"),
        toolStep("rewind-known", "tool_search", { queries: ["catalog"] }),
        textStep("done"),
        toolStep("rewind-new", "tool_search", { queries: ["catalog"] }),
        textStep("done"),
      ],
      [catalogTool("catalog_item")],
      "code-only",
      {},
      { compaction: modelCompaction },
    );
    const first = await fixture.run();
    const learned = results(first).find((item) => item.callId === "learn")!;
    const before = first.find((item) => item.type === "message" && item.role === "user")!;
    expect(discoveryOutput(first, "learn").tools).toHaveLength(1);
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
    await fixture.svc.prepare(fixture.conversation.id);
    expect(discoveryOutput(await fixture.run(), "reload").tools).toEqual([]);
    expect(await fixture.svc.compact(fixture.conversation.id)).toBe("compacted");
    expect(discoveryOutput(await fixture.run(), "fold").tools).toHaveLength(1);
    await fixture.svc.rewind(fixture.conversation.id, learned.id);
    expect(discoveryOutput(await fixture.run(), "rewind-known").tools).toEqual([]);
    await fixture.svc.rewind(fixture.conversation.id, before.id);
    expect(discoveryOutput(await fixture.run(), "rewind-new").tools).toHaveLength(1);
  });

  it("delivers complete bounded definitions through shipped and no-execution compositions", async () => {
    for (const execution of [localExecutionPlugin, null]) {
      const fixture = await setup(
        [
          toolStep("search", "tool_search", { queries: ["catalog"] }),
          toolStep("large", "tool_describe", { name: "catalog_large" }),
          toolStep("again", "tool_search", { queries: ["catalog"] }),
          textStep("done"),
        ],
        [
          catalogTool("catalog_large", `catalog ${"é".repeat(40000)}`),
          catalogTool("catalog_small", `catalog ${"é".repeat(12000)}`),
        ],
        "code-only",
        {},
        { execution },
      );
      const items = await fixture.run();
      expect(
        fixture.events.filter(
          (event) => isKernelEvent(event) && event.type === "turn.status" && event.error,
        ),
      ).toEqual([]);
      const output = discoveryOutput(items, "search");
      expect(output.tools.map((tool) => tool.input.name)).toEqual(["catalog_small"]);
      expect(output.tools[0]!.input.description).toBe(`catalog ${"é".repeat(12000)}`);
      expect(output.oversized).toEqual(["catalog_large"]);
      expect(
        results(items).find((item) => item.callId === "search")?.annotations?.toolDiscovery,
      ).toEqual(["catalog_small"]);
      expect(
        Buffer.byteLength(textOf(results(items).find((item) => item.callId === "search")!.content)),
      ).toBeLessThanOrEqual(64 * 1024);
      expect(results(items).find((item) => item.callId === "large")?.status).toBe("error");
      expect(
        results(items).find((item) => item.callId === "large")?.annotations?.toolDiscovery,
      ).toBeUndefined();
      expect(discoveryOutput(items, "again")).toMatchObject({
        tools: [],
        oversized: ["catalog_large"],
      });
    }
  });

  it("does not learn from an interrupted discovery or expose discovery inside eval", async () => {
    const reading = gate();
    const release = gate();
    let pause = true;
    class DiscoveryStore extends InMemoryStore {
      override async listActiveItems(id: ConversationId): Promise<Item[]> {
        const items = await super.listActiveItems(id);
        if (pause && items.some((item) => item.type === "tool_call" && item.callId === "cancel")) {
          pause = false;
          reading.resolve();
          await release.promise;
        }
        return items;
      }
    }
    const fixture = await setup(
      [
        toolStep("cancel", "tool_search", { queries: ["catalog"] }),
        toolStep("next", "tool_search", { queries: ["catalog"] }),
        evalStep('return await tools.call("tool_describe", {name:"catalog_item"});'),
        textStep("done"),
      ],
      [catalogTool("catalog_item")],
      "code-only",
      {},
      { store: new DiscoveryStore() },
    );
    const running = fixture.run();
    await reading.promise;
    fixture.svc.cancelSession(fixture.conversation.id);
    release.resolve();
    const interrupted = await running;
    expect(results(interrupted).find((item) => item.callId === "cancel")?.status).toBe("error");
    expect(
      results(interrupted).find((item) => item.callId === "cancel")?.annotations?.toolDiscovery,
    ).toBeUndefined();
    const items = await fixture.run();
    expect(discoveryOutput(items, "next").tools).toHaveLength(1);
    expect(results(items).find((item) => item.parentCallId)?.status).toBe("error");
  });

  it("prioritizes a near-limit complete definition over oversized notices in either rank order", async () => {
    for (const oversizedFirst of [false, true]) {
      const fittingName = oversizedFirst ? "z_catalog" : "a_catalog";
      const oversizedName = oversizedFirst ? "a_catalog" : "z_catalog";
      const calibration = await setup(
        [toolStep("measure", "tool_describe", { name: fittingName }), textStep("done")],
        [catalogTool(fittingName, "")],
      );
      const measured = await calibration.run();
      const definition = JSON.parse(
        textOf(results(measured).find((item) => item.callId === "measure")!.content),
      ) as ToolContract;
      const room =
        64 * 1024 -
        Buffer.byteLength(JSON.stringify({ tools: [definition], oversized: [], more: false }));
      const description = "x".repeat(room);
      const fixture = await setup(
        [
          toolStep("first", "tool_search", { queries: ["catalog"] }),
          toolStep("next", "tool_search", { queries: ["catalog"] }),
          textStep("done"),
        ],
        [catalogTool(fittingName, description), catalogTool(oversizedName, "x".repeat(70000))],
      );
      const items = await fixture.run();
      const item = results(items).find((candidate) => candidate.callId === "first")!;
      expect(item.status).toBe("ok");
      expect(discoveryOutput(items, "first").tools).toMatchObject([
        { input: { name: fittingName, description } },
      ]);
      expect(item.annotations?.toolDiscovery).toEqual([fittingName]);
      expect(Buffer.byteLength(textOf(item.content))).toBeLessThanOrEqual(64 * 1024);
      expect(discoveryOutput(items, "next")).toMatchObject({
        tools: [],
        oversized: [oversizedName],
      });
    }
  });

  it("accepts 32 distinct search terms and rejects 33 without learning results", async () => {
    const terms = Array.from({ length: 33 }, (_, i) => `t${i}`);
    const fixture = await setup(
      [
        toolStep("valid", "tool_search", { queries: [terms.slice(0, 32).join(" ")] }),
        toolStep("invalid", "tool_search", { queries: [terms.join(" ")] }),
        textStep("done"),
      ],
      [catalogTool("catalog_item", terms.join(" "))],
    );
    const items = await fixture.run();
    expect(discoveryOutput(items, "valid").tools).toHaveLength(1);
    const invalid = results(items).find((item) => item.callId === "invalid")!;
    expect(invalid.status).toBe("error");
    expect(textOf(invalid.content)).toContain("32 terms");
    expect(invalid.annotations?.toolDiscovery).toBeUndefined();
  });

  it("ANDs words within each query and ORs alternatives without a plugin-specific filter", async () => {
    const fixture = await setup(
      [
        toolStep("search", "tool_search", { queries: ["gitlab issues", "gitlab merge requests"] }),
        textStep("done"),
      ],
      [
        catalogTool("gitlab_issue", "gitlab issues"),
        catalogTool("gitlab_merge", "gitlab merge requests"),
        catalogTool("other_issue", "another server issues"),
      ],
    );
    const items = await fixture.run();
    expect(
      discoveryOutput(items, "search")
        .tools.map((tool) => tool.input.name)
        .sort(),
    ).toEqual(["gitlab_issue", "gitlab_merge"]);
  });

  it("keeps essential tools out of discovery and rejects direct calls in code-only", async () => {
    const fixture = await setup(
      [
        toolStep("search", "tool_search", { queries: ["essential"] }),
        toolStep("direct", "essential_tool", {}),
        evalStep('return await tools.call("essential_tool", {});'),
        textStep("done"),
      ],
      [{ ...catalogTool("essential_tool", "essential fixture"), essential: true }],
    );
    const items = await fixture.run();
    expect(discoveryOutput(items, "search").tools).toEqual([]);
    expect(results(items).find((item) => item.callId === "direct")?.status).toBe("error");
    expect(results(items).find((item) => item.parentCallId === "outer")?.status).toBe("ok");
  });

  it("keeps upfront definitions scoped and present after compaction", async () => {
    const fixture = await setup(
      [textStep("done"), textStep("summary"), textStep("done again")],
      [
        { ...catalogTool("allowed_tool"), essential: true },
        { ...catalogTool("excluded_tool"), essential: true },
      ],
      "code-only",
      {},
      { allow: ["allowed_tool"], compaction: modelCompaction },
    );
    await fixture.run();
    await fixture.svc.compact(fixture.conversation.id);
    await fixture.run();
    for (const request of fixture.requests.filter((request) =>
      request.tools?.some((tool) => tool.name === "eval"),
    )) {
      const description = request.tools!.find((tool) => tool.name === "eval")!.description;
      expect(description).toContain('"name":"allowed_tool"');
      expect(description).not.toContain('"name":"excluded_tool"');
    }
  });

  it.each(["patch", "replace"] as const)(
    "uses the model's %s workspace roster upfront",
    async (preferredEditTool) => {
      const fixture = await setup([textStep("done")], [], "code-only", {}, { preferredEditTool });
      await fixture.run();
      const description = fixture.requests[0]!.tools!.find(
        (tool) => tool.name === "eval",
      )!.description;
      expect(description).toContain(
        `"name":"${preferredEditTool === "replace" ? "edit" : "apply_patch"}"`,
      );
    },
  );

  it.each(["hybrid", "code-only"] as const)(
    "describes workspace contracts upfront only in %s code-only mode",
    async (mode) => {
      const fixture = await setup([textStep("done")], [], mode);
      await fixture.run();
      const tools = fixture.requests[0]!.tools!;
      const evaluator = tools.find((tool) => tool.name === "eval");
      if (mode === "code-only") {
        const shell = process.platform === "win32" ? "powershell" : selectUserShell().kind;
        expect(tools.map((tool) => tool.name)).not.toContain(shell);
        expect(evaluator?.description).toContain(`"name":"${shell}"`);
        expect(evaluator?.description).toContain("inside eval only");
        expect(evaluator?.description).toContain('"name":"read_file"');
      } else {
        expect(evaluator?.description ?? "").not.toContain("inside eval only");
      }
    },
  );
});

describe("recorded code-mode execution", () => {
  it("keeps the Chat prompt prefix across ordinary workspace tools and a follow-up turn", async () => {
    const fixture = await setup([
      evalStep('return await tools.call("glob", {pattern:"*.txt"});'),
      toolStep("read", "eval", {
        code: 'return await tools.call("read_file", {path:"sample.txt"});',
      }),
      textStep("Read the sample."),
      textStep("Done."),
    ]);
    await writeFile(join(fixture.root, "sample.txt"), "fixture");
    const items = await fixture.run();
    expect(results(items).every((result) => result.status === "ok")).toBe(true);
    await fixture.svc.deliver(fixture.conversation.id, "one more question", "send");
    await fixture.svc.whenIdle(fixture.conversation.id);
    const wire = fixture.requests.map((request) => buildChatParams(request));
    expect(wire).toHaveLength(4);
    for (const [index, next] of wire.slice(1).entries()) {
      const previous = wire[index]!;
      expect(next.messages.length).toBeGreaterThan(previous.messages.length);
      expect(JSON.stringify(next.messages.slice(0, previous.messages.length))).toBe(
        JSON.stringify(previous.messages),
      );
      expect(JSON.stringify(next.tools)).toBe(JSON.stringify(previous.tools));
    }
  });

  it("chains real glob/read tools, selects output, and stages nested instructions after the outer result", async () => {
    const fixture = await setup([
      evalStep(`const {paths} = await tools.call("glob", {pattern:"src/*.txt"});
      return await Promise.all(paths.map(async path => ({path, first:(await tools.call("read_file", {path})).text.slice(0, 5)})));`),
      textStep("done"),
    ]);
    await mkdir(join(fixture.root, "src"));
    await writeFile(join(fixture.root, "src/AGENTS.md"), "nested instruction");
    await writeFile(join(fixture.root, "src/a.txt"), "hello hidden intermediate");
    await writeFile(join(fixture.root, "src/b.txt"), "world hidden intermediate");
    const items = await fixture.run();
    expect(results(items).find((item) => item.callId === "outer")?.content).toEqual([
      {
        type: "text",
        text: '[{"path":"src/a.txt","first":"hello"},{"path":"src/b.txt","first":"world"}]',
      },
    ]);
    expect(
      calls(items)
        .filter((item) => item.parentCallId === "outer")
        .map((item) => item.name),
    ).toEqual(["glob", "read_file", "read_file"]);
    expect(fixture.requests[0]?.tools?.map((tool) => tool.name)).toEqual([
      "eval",
      "tool_describe",
      "tool_search",
      "wait",
    ]);
    expect(JSON.stringify(fixture.requests[1])).not.toContain("hidden intermediate");
    expect(
      fixture.requests[1]?.items
        .filter(({ item }) => item.type === "tool_call")
        .map(({ item }) => (item.type === "tool_call" ? item.callId : "")),
    ).toEqual(["outer"]);
    expect(
      items.findIndex((item) => item.type === "context" && item.key.startsWith("agents-md:")),
    ).toBeGreaterThan(
      items.findIndex((item) => item.type === "tool_result" && item.callId === "outer"),
    );
    expect(
      textOf(
        fixture.requests[1]!.items.flatMap(({ item }) => ("content" in item ? item.content : [])),
      ),
    ).toContain("nested instruction");
    const projected = fixture.requests[1]!;
    const responseInput = buildResponseParams(projected, undefined, "fake", false).input;
    expect(responseInput).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "function_call", call_id: "outer", name: "eval" }),
        expect.objectContaining({ type: "function_call_output", call_id: "outer" }),
      ]),
    );
    const chat = buildChatParams(projected);
    expect(chat.messages.filter((message) => message.role === "tool")).toEqual([
      expect.objectContaining({ role: "tool", tool_call_id: "outer" }),
    ]);
    const anthropic = buildMessages(projected, { maxTokens: 1024 }, "fake");
    const blocks = anthropic.messages.flatMap((message) =>
      typeof message.content === "string" ? [] : message.content,
    );
    expect(blocks.filter((block) => block.type === "tool_use")).toEqual([
      expect.objectContaining({ id: "outer", name: "eval" }),
    ]);
    expect(blocks.filter((block) => block.type === "tool_result")).toEqual([
      expect.objectContaining({ tool_use_id: "outer" }),
    ]);
    for (const request of [responseInput, chat, anthropic])
      expect(JSON.stringify(request)).not.toContain("hidden intermediate");
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("discovers deferred tools and effective activity/subagent contracts while enforcing exposure", async () => {
    const deferred: Tool = {
      name: "server.issue_search",
      description: "Find issues",
      input: { kind: "function", schema: z.strictObject({}) },
      exposure: { direct: false, code: true },
      execute: async () => ({ ...okResult("issues"), structured: [42] }),
    };
    const directOnly: Tool = {
      ...deferred,
      name: "entry",
      exposure: { direct: true, code: false },
      essential: true,
    };
    const fixture = await setup(
      [
        toolStep("search", "tool_search", { queries: ["issue"] }),
        toolStep("shell", "tool_describe", {
          name: process.platform === "win32" ? "powershell" : selectUserShell().kind,
        }),
        toolStep("agent", "tool_describe", { name: "subagent" }),
        evalStep('return await tools.call("server.issue_search", {});'),
        toolStep("alternate", "server.issue_search", {}),
        toolStep("entry-eval", "eval", { code: 'return await tools.call("entry", {});' }),
        textStep("done"),
      ],
      [deferred, directOnly],
      "hybrid",
    );
    const items = await fixture.run();
    const visible = fixture.requests[0]!.tools!.map((tool) => tool.name);
    expect(visible).toContain("eval");
    expect(visible).toContain("entry");
    expect(visible).not.toContain("server.issue_search");
    const output = (id: string): unknown =>
      JSON.parse(textOf(results(items).find((item) => item.callId === id)!.content));
    expect(discoveryOutput(items, "search").tools[0]?.input.name).toBe("server.issue_search");
    const shell = output("shell") as {
      input: { parameters: { properties: Record<string, unknown> } };
    };
    expect(shell.input.parameters.properties.background).toBeDefined();
    expect((output("agent") as ToolContract).input.description).toContain("explore");
    expect(output("outer")).toEqual([42]);
    expect(results(items).find((item) => item.callId === "alternate")?.status).toBe("error");
    expect(results(items).at(-1)?.status).toBe("error");
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("blocks guessed direct calls in code-only mode and calls freeform tools through the ordinary parser", async () => {
    const custom: Tool = {
      name: "patch",
      description: "raw patch",
      input: {
        kind: "custom",
        jsonField: "patch",
        parse: (raw) => {
          if (!raw.startsWith("PATCH:")) throw new Error("bad patch");
          return raw.slice(6);
        },
      },
      execute: async (value) => okResult(String(value)),
    };
    const fixture = await setup(
      [
        toolStep("bypass", "patch", "PATCH:bad route"),
        evalStep('return await tools.call("patch", "PATCH:accepted");'),
        textStep("done"),
      ],
      [custom],
    );
    const items = await fixture.run();
    expect(results(items)[0]!.status).toBe("error");
    expect(results(items).find((item) => item.parentCallId)?.content).toEqual([
      { type: "text", text: "accepted" },
    ]);
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("reviews computed arguments, records denials before the next review, and never replays completed effects", async () => {
    let executions = 0;
    const update: Tool = {
      name: "github.update_issue",
      description: "Update an issue's labels",
      input: {
        kind: "function",
        schema: z.strictObject({ number: z.number(), labels: z.array(z.string()) }),
      },
      execute: async () => {
        executions++;
        return okResult("updated");
      },
    };
    const fixture = await setup(
      [
        evalStep(`emit("start"); await tools.call("github.update_issue", {number:42, labels:["triaged"]});
      try { await tools.call("github.update_issue", {number:43, labels:["triaged"]}); } catch {}
      await tools.call("github.update_issue", {number:44, labels:["triaged"]});`),
        textStep("YES"),
        textStep("NO\nunauthorized update"),
        textStep("NO\nprevious denial remains applicable"),
        textStep("done"),
      ],
      [update],
      "code-only",
      {
        approval: { outOfWorkspace: "allow", tools: { "github.update_issue": "ask" } },
        "auto-approval": { enabled: true },
      },
    );
    const items = await fixture.run();
    expect(executions).toBe(1);
    expect(
      results(items)
        .filter((item) => item.parentCallId)
        .map((item) => item.status),
    ).toEqual(["ok", "error", "error"]);
    const review = JSON.stringify(fixture.requests[3]);
    expect(review).toContain("NO\\nunauthorized update");
    expect(review).toContain("Update an issue");
    expect(review).toContain("44");
    expect(review).toContain("outer");
    expect(textOf(results(items).at(-1)!.content)).toContain('"start"');
    expect(results(items).at(-1)!.status).toBe("error");
    expect(await fixture.store.summarizeModelUsage(fixture.conversation.id)).toMatchObject({
      incomplete: false,
      usage: { inputTokens: 50, outputTokens: 10, cachedReadTokens: 15 },
    });
    const usage = await fixture.store.listModelUsage(fixture.conversation.id);
    expect(usage).toHaveLength(5);
    expect(new Set(usage.map((row) => row.id)).size).toBe(5);
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("keeps human approval pending in a live guest promise and cancels every recorded call", async () => {
    const proposed = gate();
    let executions = 0;
    const tool: Tool = {
      name: "update",
      description: "Update",
      input: { kind: "function", schema: z.strictObject({ id: z.number() }) },
      execute: async () => {
        executions++;
        return okResult("updated");
      },
    };
    const fixture = await setup(
      [evalStep('await tools.call("update", {id:42});')],
      [tool],
      "code-only",
      { approval: { outOfWorkspace: "ask" } },
    );
    fixture.svc.subscribe((event) => {
      if (
        isKernelEvent(event) &&
        event.type === "request.created" &&
        isApprovalRequest(event.request)
      ) {
        expect(event.request.call.parentCallId).toBe("outer");
        expect(event.request.call.args).toEqual({ id: 42 });
        proposed.resolve();
      }
    });
    const running = fixture.run();
    await proposed.promise;
    await fixture.svc.deliver(fixture.conversation.id, "", "interrupt");
    const items = await running;
    expect(executions).toBe(0);
    expect(results(items)).toHaveLength(calls(items).length);
    expect(results(items).every((item) => item.status === "error")).toBe(true);
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it.each(["code-only", "hybrid"] as const)(
    "overlaps foreground commands in %s mode",
    async (mode) => {
      const both = gate(),
        release = gate();
      const started: string[] = [];
      class ControlledCommands extends LocalExecutionContext {
        override spawn(command: string) {
          started.push(command);
          if (started.length === 2) both.resolve();
          return {
            pid: undefined,
            exit: release.promise.then(() => ({ code: 0, signal: null })),
            onData: () => {},
            kill: () => release.resolve(),
          };
        }
      }
      const backend = new ControlledCommands(null);
      const fixture = await setup(
        [
          mode === "code-only"
            ? evalStep(
                `return await Promise.all([tools.call("${backend.shellKind}", {command:"first"}), tools.call("${backend.shellKind}", {command:"second"})]);`,
              )
            : interleavedStep(
                ["first", "second"].map((command) => ({
                  callId: command,
                  name: backend.shellKind,
                  args: { command, background: false },
                })),
              ),
          textStep("done"),
        ],
        [],
        mode,
        {},
        {
          execution: {
            id: "controlled-commands",
            services: () => [{ key: "execution", for: () => backend }],
          },
        },
      );
      const running = fixture.run();
      await both.promise;
      expect(started.toSorted()).toEqual(["first", "second"]);
      expect(results(await fixture.store.listActiveItems(fixture.conversation.id))).toHaveLength(0);
      release.resolve();
      const items = await running;
      const commands = results(items).filter((item) => item.callId !== "outer");
      expect(commands).toHaveLength(2);
      expect(commands.every((item) => item.status === "ok")).toBe(true);
      if (mode === "code-only") {
        const outer = results(items).find((item) => item.callId === "outer")!;
        expect(
          commands.every((item) => item.parentCallId === outer.callId && item.seq < outer.seq),
        ).toBe(true);
      }
    },
  );

  it("preserves sequential await and direct model batch ordering", async () => {
    for (const mode of ["code-only", "hybrid"] as const) {
      const first = gate(),
        release = gate();
      const order: string[] = [];
      const operation: Tool = {
        name: "operation",
        essential: true,
        description: "Ordered operation",
        input: { kind: "function", schema: z.strictObject({ name: z.string() }) },
        execute: async (args) => {
          const { name } = args as { name: string };
          order.push(name);
          if (name === "first") {
            first.resolve();
            await release.promise;
          }
          return okResult(name);
        },
      };
      const fixture = await setup(
        [
          mode === "code-only"
            ? evalStep(
                'await tools.call("operation", {name:"first"}); return await tools.call("operation", {name:"second"});',
              )
            : [
                { type: "tool_call", callId: "first", name: "operation", args: { name: "first" } },
                ...toolStep("second", "operation", { name: "second" }),
              ],
          textStep("done"),
        ],
        [operation],
        mode,
      );
      const running = fixture.run();
      await first.promise;
      expect(order).toEqual(["first"]);
      if (mode === "code-only")
        expect(
          calls(await fixture.store.listActiveItems(fixture.conversation.id)).filter(
            (item) => item.parentCallId,
          ),
        ).toHaveLength(1);
      release.resolve();
      const items = await running;
      expect(order).toEqual(["first", "second"]);
      expect(results(items)).toHaveLength(calls(items).length);
    }
  });

  it("inherits code mode into an actual restricted subagent and cannot discover or invoke withheld tools", async () => {
    const childSteps = [
      toolStep("child-search", "tool_search", { queries: ["write_file"] }),
      toolStep("child-describe", "tool_describe", { name: "write_file" }),
      toolStep("child-eval", "eval", {
        code: 'return await tools.call("write_file", {path:"forbidden.txt",content:"bad"});',
      }),
      textStep("child done"),
    ];
    const launch = evalStep(
      'return await tools.call("subagent", {agent:"reader", name:"Reader task", slug:"reader-task", task:"attempt unavailable writer"});',
    );
    const fixture = await setup(
      (request, parent) => {
        if (request.conversationId !== parent) return childSteps.shift()!;
        return request.items.some(({ item }) => item.type === "tool_call")
          ? textStep("parent done")
          : launch;
      },
      [],
      "code-only",
      {
        subagents: {
          agents: [
            {
              name: "reader",
              description: "Read only",
              systemPrompt: "read",
              tools: { allow: ["read_file", "glob"] },
            },
          ],
        },
      },
    );
    const items = await fixture.run();
    const conversations = await fixture.store.listConversations();
    const child = conversations.find((item) => item.id !== fixture.conversation.id)!;
    await fixture.svc.whenIdle(child.id);
    await fixture.svc.whenIdle(fixture.conversation.id);
    const childItems = await fixture.store.listActiveItems(child.id);
    expect(calls(childItems).find((item) => item.name === "write_file")?.parentCallId).toBe(
      "child-eval",
    );
    expect(results(childItems).find((item) => item.parentCallId)?.status).toBe("error");
    const childOutput = textOf(
      results(childItems).find((item) => item.callId === "child-eval")!.content,
    );
    expect(discoveryOutput(childItems, "child-search").tools).toEqual([]);
    expect(results(childItems).find((item) => item.callId === "child-describe")?.status).toBe(
      "error",
    );
    expect(childOutput).toContain("unknown tool: write_file");
    await expect(readFile(join(fixture.root, "forbidden.txt"), "utf8")).rejects.toThrow();
    expect(results(items).at(-1)?.status).toBe("ok");
    const childRequest = fixture.requests.find((request) => request.conversationId === child.id);
    expect(childRequest?.tools?.map((tool) => tool.name)).toEqual([
      "eval",
      "tool_describe",
      "tool_search",
    ]);
    for (const id of [child.id, fixture.conversation.id]) {
      const steps = fixture.requests.filter((request) => request.conversationId === id).length;
      expect(await fixture.store.listModelUsage(id)).toHaveLength(steps);
      expect(await fixture.store.summarizeModelUsage(id)).toMatchObject({
        incomplete: false,
        usage: { inputTokens: 10 * steps, outputTokens: 2 * steps, cachedReadTokens: 3 * steps },
      });
    }
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("rejects wait inside eval and validates direct timeouts", async () => {
    const fixture = await setup([
      evalStep('return await tools.call("wait", {});'),
      toolStep("invalid", "wait", { timeout_seconds: 301 }),
      textStep("done"),
    ]);
    const items = await fixture.run();
    expect(results(items).map((item) => item.status)).toEqual(["error", "error", "error"]);
  });

  it("wakes a direct batch wait with a single background completion from evaluator work", async () => {
    const shell = process.platform === "win32" ? "powershell" : selectUserShell().kind;
    const waiting = gate(),
      release = gate();
    let output!: (chunk: string) => void;
    class ControlledCommand extends LocalExecutionContext {
      override spawn() {
        return {
          pid: undefined,
          exit: release.promise.then(() => ({ code: 0, signal: null })),
          onData: (listener: (chunk: string) => void) => {
            output = listener;
          },
          kill: () => release.resolve(),
        };
      }
    }
    const fixture = await setup(
      [
        evalStep(`const activity = await tools.call(${JSON.stringify(shell)}, {command:"activity fixture", background:true});
      return activity.state;`),
        toolStep("waiting", "wait", {}),
        textStep("done"),
      ],
      [],
      "code-only",
      {},
      {
        execution: {
          id: "controlled-background-command",
          services: () => [
            {
              key: "execution",
              for: (conversation) => new ControlledCommand(conversation.workspaceRoot),
            },
          ],
        },
      },
    );
    fixture.svc.subscribe((event) => {
      if (
        isKernelEvent(event) &&
        event.type === "item.appended" &&
        event.item.type === "tool_result" &&
        event.item.callId === "waiting"
      )
        waiting.resolve();
    });
    const running = fixture.run();
    await waiting.promise;
    const pending = results(await fixture.store.listActiveItems(fixture.conversation.id));
    expect(pending.find((item) => item.parentCallId === "outer")?.structured).toMatchObject({
      state: "running",
    });
    expect(pending.find((item) => item.callId === "outer")?.status).toBe("ok");
    output("activity output");
    release.resolve();
    const items = await running;
    expect(
      items.filter(
        (item) => item.type === "message" && textOf(item.content).includes("activity output"),
      ),
    ).toHaveLength(1);
    expect(
      fixture.requests
        .at(-1)!
        .items.some(
          ({ item }) => item.type === "message" && textOf(item.content).includes("activity output"),
        ),
    ).toBe(true);
    await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
  });

  it("cancels unawaited children on return or throw and pairs them before completing the evaluator", async () => {
    for (const end of ['return "end";', 'throw new Error("later failure");']) {
      let cancelled = 0;
      const holding: Tool = {
        name: "hold",
        description: "controlled wait",
        input: { kind: "function", schema: z.strictObject({ wait: z.boolean() }) },
        execute: async (args, ctx) => {
          if (!(args as { wait: boolean }).wait) return okResult("ready");
          return new Promise((resolve) =>
            ctx.signal.addEventListener(
              "abort",
              () => {
                cancelled++;
                resolve(okResult("stopped"));
              },
              { once: true },
            ),
          );
        },
      };
      const fixture = await setup(
        [
          evalStep(
            `void tools.call("hold", {wait:true}); await tools.call("hold", {wait:false}); emit("before"); ${end}`,
          ),
          textStep("done"),
        ],
        [holding],
      );
      const items = await fixture.run();
      expect(cancelled).toBe(1);
      expect(results(items)).toHaveLength(calls(items).length);
      const outer = results(items).find((item) => item.callId === "outer")!;
      expect(
        results(items)
          .filter((item) => item.parentCallId)
          .every((item) => item.seq < outer.seq),
      ).toBe(true);
      expect(textOf(outer.content)).toContain('"before"');
      expect(outer.status).toBe(end.startsWith("return") ? "ok" : "error");
    }
  });

  it("preserves emitted output when cancelling multiple running children, then accepts the next turn", async () => {
    const started = gate();
    let executions = 0;
    let cancelled = 0;
    const holding: Tool = {
      name: "hold",
      description: "wait",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async (_args, ctx) => {
        if (++executions === 2) started.resolve();
        return new Promise((resolve) =>
          ctx.signal.addEventListener(
            "abort",
            () => {
              cancelled++;
              resolve(okResult("stopped"));
            },
            { once: true },
          ),
        );
      },
    };
    const fixture = await setup(
      [
        evalStep(
          'emit("before".repeat(5000)); await Promise.all([tools.call("hold", {}), tools.call("hold", {})]);',
        ),
        toolStep("recovery", "eval", { code: "return 42;" }),
        textStep("done"),
      ],
      [holding],
    );
    const running = fixture.run();
    await started.promise;
    await fixture.svc.deliver(fixture.conversation.id, "", "interrupt");
    const items = await running;
    expect(cancelled).toBe(2);
    expect(results(items)).toHaveLength(calls(items).length);
    const outer = results(items).find((item) => item.callId === "outer")!;
    const directory = join(fixture.root, ".harness", fixture.conversation.id, "outputs");
    expect(outer.status).toBe("error");
    await expectWorkspaceSpill(
      directory,
      textOf(outer.content),
      JSON.stringify("before".repeat(5000)),
    );
    const children = results(items).filter((item) => item.parentCallId);
    expect(children).toHaveLength(2);
    expect(children.every((item) => item.status === "error" && item.seq < outer.seq)).toBe(true);
    const recovered = await fixture.run();
    expect(textOf(results(recovered).find((item) => item.callId === "recovery")!.content)).toBe(
      "42",
    );
  });

  it("persists structured outputs inline or by bounded reference without exposing them in model context", async () => {
    const data: Tool = {
      name: "data",
      description: "structured",
      input: { kind: "function", schema: z.strictObject({ large: z.boolean() }) },
      execute: async (args, ctx) => ({
        ...okResult("presentation".repeat(2000)),
        structured: (args as { large: boolean }).large ? "x".repeat(100000) : { records: [42] },
        full: await (ctx as import("@harness/protocol").ToolMiddlewareContext).putBlob(
          Buffer.from("raw full output"),
        ),
      }),
    };
    const fixture = await setup(
      [
        evalStep(
          'const small = await tools.call("data", {large:false}); const large = await tools.call("data", {large:true}); return [small.records, large.length];',
        ),
        textStep("done"),
      ],
      [data],
    );
    const items = await fixture.run();
    const nested = results(items).filter((item) => item.parentCallId);
    expect(nested[0]!.structured).toEqual({ records: [42] });
    expect(nested[1]!.structured).toBeUndefined();
    expect(nested[1]!.structuredRef?.bytes).toBeGreaterThan(100000);
    expect(
      JSON.parse(Buffer.from(await fixture.store.getBlob(nested[1]!.structuredRef!)).toString()),
    ).toBe("x".repeat(100000));
    expect(Buffer.from(await fixture.store.getBlob(nested[0]!.full!)).toString()).toBe(
      "raw full output",
    );
    expect(JSON.stringify(fixture.requests[1])).not.toContain("structuredRef");
  });

  it("extends review history across nested calls without leaking it to the agent", async () => {
    const code = 'await tools.call("update", {});';
    const fixture = await setup(
      [
        evalStep(code + code),
        textStep("YES"),
        textStep("YES"),
        toolStep("next", "eval", { code }),
        textStep("YES"),
        textStep("done"),
      ],
      [catalogTool("update")],
      "code-only",
      { approval: { tools: { update: "ask" } }, "auto-approval": { enabled: true } },
    );
    const items = await fixture.run();
    const nested = calls(items).filter((call) => call.parentCallId);
    expect(nested).toHaveLength(3);
    const records = items.flatMap((item) =>
      item.type === "plugin_data" && item.plugin === "auto-approval" ? [item.data] : [],
    );
    expect(records).toHaveLength(nested.length);
    const reviews = [1, 2, 4].map((i) => fixture.requests[i]!.items);
    for (const [i, review] of reviews.entries()) {
      const prior = reviews[i - 1];
      if (prior) expect(review.slice(0, prior.length)).toEqual(prior);
      const question = review.at(-1)!.item;
      expect(question.type).toBe("message");
      const prompt = question.type === "message" && textOf(question.content);
      expect(prompt).toContain(nested[i]!.callId);
      expect(records[i]).toEqual({ callId: nested[i]!.callId, question: prompt, verdict: "YES" });
      expect(
        review.filter(
          ({ item }) =>
            item.type === "message" && item.role === "assistant" && textOf(item.content) === "YES",
        ),
      ).toHaveLength(i);
    }
    for (const index of [0, 3, 5])
      expect(JSON.stringify(fixture.requests[index])).not.toContain("proposed tool call to review");
  });

  it("limits both the reviewer and its nested evidence to the current compacted window", async () => {
    const lookup: Tool = {
      name: "evidence",
      description: "Lookup evidence",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async () => okResult("retained lookup fact"),
    };
    const update: Tool = {
      name: "risky",
      description: "Update records",
      input: { kind: "function", schema: z.strictObject({ id: z.number() }) },
      execute: async () => okResult("updated"),
    };
    const fixture = await setup(
      [
        evalStep(
          'await tools.call("evidence", {}); try { await tools.call("risky", {id:1}); } catch {} return "caught";',
        ),
        textStep("NO\nRecord update blocked before compaction"),
        textStep("done"),
        textStep("Task continues; selected result was caught."),
        toolStep("after-fold", "eval", { code: 'return await tools.call("risky", {id:2});' }),
        textStep("NO\nstill unauthorized"),
        textStep("done"),
      ],
      [update, lookup],
      "code-only",
      {
        approval: { outOfWorkspace: "allow", tools: { risky: "ask" } },
        "auto-approval": { enabled: true },
      },
      { compaction: modelCompaction },
    );
    await fixture.run();
    expect(await fixture.svc.compact(fixture.conversation.id)).toBe("compacted");
    await fixture.run();
    const mainAfterFold = fixture.requests[4]!;
    expect(JSON.stringify(mainAfterFold)).not.toContain("Record update blocked before compaction");
    expect(JSON.stringify(mainAfterFold)).not.toContain("retained lookup fact");
    const reviewer = JSON.stringify(fixture.requests[5]);
    expect(reviewer).not.toContain("Record update blocked before compaction");
    expect(reviewer).not.toContain(`${fixture.conversation.id}/outer`);
    expect(reviewer).toContain(`${fixture.conversation.id}/after-fold`);
    expect(reviewer).not.toContain("retained lookup fact");
    expect(reviewer).toContain("Task continues");
  });

  it("resumes actual human approvals for allow and deny and stops admission after cancellation", async () => {
    for (const decision of ["allow", "deny"] as const) {
      let executions = 0;
      const update: Tool = {
        name: "update",
        description: "update",
        input: { kind: "function", schema: z.strictObject({ id: z.number() }) },
        execute: async () => {
          executions++;
          return okResult("updated");
        },
      };
      const fixture = await setup(
        [evalStep('return await tools.call("update", {id:6*7});'), textStep("done")],
        [update],
        "code-only",
        { approval: { outOfWorkspace: "ask" } },
      );
      fixture.svc.subscribe((event) => {
        if (
          isKernelEvent(event) &&
          event.type === "request.created" &&
          isApprovalRequest(event.request)
        ) {
          expect(event.request.call.args).toEqual({ id: 42 });
          fixture.svc.respond(fixture.conversation.id, event.requestId, { decision });
        }
      });
      const items = await fixture.run();
      expect(executions).toBe(decision === "allow" ? 1 : 0);
      expect(results(items).map((item) => item.status)).toEqual(
        decision === "allow" ? ["ok", "ok"] : ["error", "error"],
      );
    }
    let executions = 0;
    const update: Tool = {
      name: "update",
      description: "update",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async () => {
        executions++;
        return okResult("updated");
      },
    };
    const fixture = await setup(
      [evalStep('emit("before"); await tools.call("update", {});')],
      [update],
      "code-only",
      { approval: { outOfWorkspace: "ask" } },
    );
    fixture.svc.subscribe((event) => {
      if (isKernelEvent(event) && event.type === "request.created")
        fixture.svc.respond(fixture.conversation.id, event.requestId, { decision: "allow" });
      if (event.type === "approval.decided") fixture.svc.cancelSession(fixture.conversation.id);
    });
    const items = await fixture.run();
    expect(executions).toBe(0);
    expect(results(items).find((item) => item.parentCallId)?.annotations?.approval).toMatchObject({
      decision: "allow",
    });
    expect(results(items)).toHaveLength(calls(items).length);
  });

  it("keeps simultaneous approvals correlated and releases all pending requests on cancellation", async () => {
    for (const cancel of [false, true]) {
      const proposed = gate();
      const executions: number[] = [];
      const pending: { id: string; callId: string; value: number }[] = [];
      const operation: Tool = {
        name: "reviewed",
        description: "Reviewed operation",
        input: { kind: "function", schema: z.strictObject({ value: z.number() }) },
        execute: async (args) => {
          executions.push((args as { value: number }).value);
          return okResult("executed");
        },
      };
      const fixture = await setup(
        [
          evalStep(
            'return await Promise.allSettled([tools.call("reviewed", {value:1}), tools.call("reviewed", {value:2})]);',
          ),
          textStep("done"),
        ],
        [operation],
        "code-only",
        { approval: { outOfWorkspace: "allow", tools: { reviewed: "ask" } } },
      );
      fixture.svc.subscribe((event) => {
        if (
          isKernelEvent(event) &&
          event.type === "request.created" &&
          isApprovalRequest(event.request)
        ) {
          pending.push({
            id: event.requestId,
            callId: event.request.call.callId,
            value: (event.request.call.args as { value: number }).value,
          });
          expect(event.request.call.parentCallId).toBe("outer");
          if (pending.length === 2) proposed.resolve();
        }
      });
      const running = fixture.run();
      await proposed.promise;
      expect(executions).toEqual([]);
      if (cancel) await fixture.svc.deliver(fixture.conversation.id, "", "interrupt");
      else
        for (const request of pending)
          fixture.svc.respond(fixture.conversation.id, request.id, {
            decision: request.value === 1 ? "allow" : "deny",
          });
      const items = await running;
      expect(executions).toEqual(cancel ? [] : [1]);
      expect(results(items)).toHaveLength(calls(items).length);
      const outer = results(items).find((item) => item.callId === "outer")!;
      for (const request of pending) {
        const result = results(items).find((item) => item.callId === request.callId)!;
        expect(result.seq).toBeLessThan(outer.seq);
        expect(result.status).toBe(!cancel && request.value === 1 ? "ok" : "error");
      }
      expect(
        fixture.events.filter(isKernelEvent).filter((event) => event.type === "request.resolved"),
      ).toHaveLength(2);
    }
  });

  it("preserves deferred exposure and discovery output contracts through an escalating wrapper", async () => {
    class DeferredExecutionTool implements Tool {
      readonly name = "deferred_execution";
      readonly description = "Deferred execution fixture";
      readonly input = { kind: "function" as const, schema: z.strictObject({}) };
      readonly exposure = { direct: false, code: true };
      readonly outputSchema = { type: "string" };
      async execute() {
        return { ...okResult(this.name), structured: this.name };
      }
    }
    const sandbox = new LocalExecutionContext(null);
    const escaping = Object.assign(sandbox, { unconfined: new LocalExecutionContext(null) });
    const fixture = await setup(
      [
        toolStep("search-wrapper", "tool_search", { queries: ["deferred_execution"] }),
        toolStep("describe-wrapper", "tool_describe", { name: "deferred_execution" }),
        toolStep("guess-wrapper", "deferred_execution", {}),
        evalStep('return await tools.call("deferred_execution", {});'),
        textStep("done"),
      ],
      [executionFunctionTool(escaping, new DeferredExecutionTool())],
      "hybrid",
    );
    const items = await fixture.run();
    expect(discoveryOutput(items, "search-wrapper").tools[0]!.outputSchema).toEqual({
      type: "string",
    });
    const described = JSON.parse(
      textOf(results(items).find((item) => item.callId === "describe-wrapper")!.content),
    ) as ToolContract;
    expect(described.outputSchema).toEqual({ type: "string" });
    expect(
      fixture.requests.every(
        (request) => !request.tools?.some((tool) => tool.name === "deferred_execution"),
      ),
    ).toBe(true);
    expect(results(items).find((item) => item.callId === "guess-wrapper")!.status).toBe("error");
    expect(textOf(results(items).find((item) => item.callId === "outer")!.content)).toBe(
      '"deferred_execution"',
    );
  });

  it("routes escalation for one computed operation and returns its sibling to the configured backend", async () => {
    class ControlledSandbox extends LocalExecutionContext {
      readonly unconfined = new LocalExecutionContext(null);
      override classify(call: import("@harness/protocol").ToolCall) {
        return executionEscalationOf(call.args)
          ? ("out-of-workspace" as const)
          : ("in-workspace" as const);
      }
    }
    const sandbox = new ControlledSandbox(null);
    const routes: string[] = [];
    const tool = executionFunctionTool(sandbox, {
      name: "managed",
      description: "managed operation",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async (_args, ctx) => {
        routes.push(
          executionOf(ctx) === sandbox
            ? "configured"
            : executionOf(ctx) === sandbox.unconfined
              ? "host"
              : "wrong",
        );
        return okResult("done");
      },
    });
    let deniedExecutions = 0;
    const denied: Tool = {
      name: "blocked",
      description: "blocked",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async () => {
        deniedExecutions++;
        return okResult("bad");
      },
    };
    const execution: Plugin = {
      id: "controlled-execution",
      services: () => [{ key: "execution", for: () => sandbox }],
    };
    const fixture = await setup(
      [
        evalStep(
          'await tools.call("managed", {}); await tools.call("managed", {sandbox_permissions:"require_escalated",justification:"explicit operation"}); try {await tools.call("blocked", {});} catch {} return await tools.call("managed", {});',
        ),
        textStep("done"),
      ],
      [tool, denied],
      "code-only",
      { approval: { inWorkspace: "allow", outOfWorkspace: "ask", tools: { blocked: "deny" } } },
      { execution },
    );
    fixture.svc.subscribe((event) => {
      if (isKernelEvent(event) && event.type === "request.created")
        fixture.svc.respond(fixture.conversation.id, event.requestId, { decision: "allow" });
    });
    const items = await fixture.run();
    expect(routes).toEqual(["configured", "host", "configured"]);
    expect(deniedExecutions).toBe(0);
    expect(
      results(items)
        .filter((item) => item.parentCallId)
        .map((item) => item.status),
    ).toEqual(["ok", "ok", "error", "ok"]);
  });

  it("accepts a representative eight-file aggregate and rejects oversized ordinary discovery", async () => {
    const fixture = await setup([
      evalStep(
        'const {paths} = await tools.call("glob", {pattern:"*.txt"}); return (await Promise.all(paths.map(path => tools.call("read_file", {path})))).map(file => file.text.length);',
      ),
      toolStep("query", "tool_search", { queries: ["x ".repeat(500000)] }),
      textStep("done"),
    ]);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        writeFile(join(fixture.root, `${i}.txt`), `${"x".repeat(127)}\n`.repeat(256)),
      ),
    );
    const items = await fixture.run();
    expect(textOf(results(items).find((item) => item.callId === "outer")!.content)).toBe(
      JSON.stringify(Array(8).fill(32768)),
    );
    expect(textOf(results(items).find((item) => item.callId === "query")!.content)).toContain(
      "512",
    );
  });

  it("reviews the proposed arguments without copying private spilled results", async () => {
    const lookup: Tool = {
      name: "lookup",
      description: "lookup",
      input: { kind: "function", schema: z.strictObject({}) },
      execute: async () => ({
        ...okResult("lookup complete"),
        structured: { authorizedId: 42, padding: "x".repeat(100000), tail: "end evidence" },
      }),
    };
    const update: Tool = {
      name: "update",
      description: "update",
      input: { kind: "function", schema: z.strictObject({ id: z.number() }) },
      execute: async () => okResult("updated"),
    };
    const fixture = await setup(
      [
        evalStep(
          'const found=await tools.call("lookup",{}); return await tools.call("update",{id:found.authorizedId});',
        ),
        textStep("YES"),
        textStep("done"),
      ],
      [lookup, update],
      "code-only",
      {
        approval: { outOfWorkspace: "allow", tools: { update: "ask" } },
        "auto-approval": { enabled: true },
      },
    );
    const items = await fixture.run();
    const updateCall = calls(items).find((call) => call.name === "update")!;
    const ref = `${updateCall.conversationId}/${updateCall.callId}`;
    const request = fixture.requests[1]!;
    const target = request.items.at(-2)!.item;
    const proposal = request.items.at(-1)!.item;
    expect(target).toMatchObject({ type: "message", role: "assistant" });
    expect("content" in target && textOf(target.content)).toContain(ref);
    expect("content" in target && textOf(target.content)).toMatch(/"id":\s*42\b/);
    expect(proposal).toMatchObject({ type: "message", role: "user" });
    expect("content" in proposal && textOf(proposal.content)).toContain(ref);
    expect("content" in proposal && textOf(proposal.content)).not.toMatch(/"id":\s*42\b/);
    const review = JSON.stringify(request);
    expect(review).not.toContain("end evidence");
    expect(review).not.toContain("lookup complete");
    expect(review.length).toBeLessThan(15000);
  });

  it("round-trips nested associations and output references through public RPC and a reopened SQLite store", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-code-store-"));
    roots.push(directory);
    const path = join(directory, "store.db");
    let store = new SqliteStore(path);
    const full = await store.putBlob(Buffer.from("full output"));
    const data: Tool = {
      name: "data",
      description: "data",
      input: { kind: "function", schema: z.strictObject({ large: z.boolean() }) },
      execute: async (args) => ({
        ...okResult("presentation"),
        structured: (args as { large: boolean }).large ? "x".repeat(100000) : null,
        full,
      }),
    };
    const fixture = await setup(
      [
        evalStep(
          'return [await tools.call("data", {large:false}), (await tools.call("data", {large:true})).length];',
        ),
        textStep("done"),
      ],
      [data],
      "code-only",
      {},
      { store },
    );
    const connections = createInProcessMessageConnectionPair();
    const host = new HarnessRpcHost(fixture.svc);
    const session = new HarnessRpcSession({
      connection: connections.right,
      host,
      server: { name: "test", version: "1" },
    });
    const client = new HarnessClient({
      connection: connections.left,
      client: { name: "test", version: "1" },
    });
    session.start();
    try {
      await client.start();
      await client.attach(fixture.conversation.id);
      await client.deliver(fixture.conversation.id, "task", "send");
      await fixture.svc.whenIdle(fixture.conversation.id);
      const history = await client.history({ conversationId: fixture.conversation.id });
      const items = await Promise.all(
        history.entries.map(async (entry) =>
          decodeItem(
            entry.kind === "item"
              ? entry.item
              : await client.readItem(fixture.conversation.id, entry),
          ),
        ),
      );
      items.sort((a, b) => a.seq - b.seq);
      const nested = results(items).filter((item) => item.parentCallId);
      expect(nested).toHaveLength(2);
      expect(nested[0]!.structured).toBeNull();
      expect(nested[0]!.full).toEqual(full);
      expect(nested[1]!.structuredRef?.bytes).toBeGreaterThan(100000);
      expect(
        calls(items)
          .filter((item) => item.parentCallId)
          .map((item) => item.callId),
      ).toEqual(nested.map((item) => item.callId));
      await session.shutdown();
      await host.shutdown();
      client.closeConnection();
      store.close();
      store = new SqliteStore(path);
      expect(
        results(await store.listActiveItems(fixture.conversation.id)).filter(
          (item) => item.parentCallId,
        ),
      ).toEqual(nested);
      expect(
        JSON.parse(Buffer.from(await store.getBlob(nested[1]!.structuredRef!)).toString()),
      ).toHaveLength(100000);
      const turn = await store.createTurn(fixture.conversation.id);
      await store.appendItem({
        conversationId: fixture.conversation.id,
        turnId: turn.id,
        type: "tool_call",
        callId: "crashed-child",
        parentCallId: "outer",
        name: "data",
        args: { large: false },
      });
      await reconcileConversation(store, fixture.conversation.id);
      const repaired = results(await store.listActiveItems(fixture.conversation.id)).at(-1)!;
      expect(repaired).toMatchObject({
        callId: "crashed-child",
        parentCallId: "outer",
        status: "error",
      });
      await reconcileConversation(store, fixture.conversation.id);
      expect(
        results(await store.listActiveItems(fixture.conversation.id)).filter(
          (item) => item.callId === "crashed-child",
        ),
      ).toHaveLength(1);
    } finally {
      await host.shutdown();
      await session.shutdown();
      client.closeConnection();
      sessions.splice(
        sessions.findIndex((entry) => entry.svc === fixture.svc),
        1,
      );
      store.close();
    }
  });
});

describe("portable eval and patch input", () => {
  it.each([false, true])("executes eval with custom support=%s", async (supported) => {
    const code = 'return { value: "quoted\\ntext" };';
    const options = { customToolInput: { supported, grammars: [] } };
    const fixture = await setup(
      [toolStep("eval-first", "eval", supported ? code : { code }), textStep("done")],
      [],
      "hybrid",
      {},
      options,
    );
    const items = await fixture.run();
    expect(results(items).find((item) => item.callId === "eval-first")?.status).toBe("ok");
    expect(fixture.requests[0]!.tools!.find((tool) => tool.name === "eval")!.kind).toBe(
      supported ? "custom" : "function",
    );
    expect(calls(items).find((item) => item.callId === "eval-first")?.args).toEqual(
      supported ? code : { code },
    );
  });
  it("keeps JSON patch execution and middleware text identical", async () => {
    const patch = "*** Begin Patch\n*** Add File: portable.txt\n+hello\n*** End Patch";
    const fixture = await setup(
      [toolStep("patch-json", "apply_patch", { patch }), textStep("done")],
      [],
      "hybrid",
      {},
      { preferredEditTool: "patch" },
    );
    const items = await fixture.run();
    expect(results(items).find((item) => item.callId === "patch-json")?.status).toBe("ok");
    expect(await readFile(join(fixture.root, "portable.txt"), "utf8")).toBe("hello");
    expect(calls(items).find((item) => item.callId === "patch-json")?.args).toEqual({ patch });
    expect(fixture.requests[0]!.tools!.find((tool) => tool.name === "apply_patch")!.kind).toBe(
      "function",
    );
  });
});

describe("model switches and JSON patch approvals", () => {
  it("switches raw to JSON to raw without rewriting calls or confusing history encoding", async () => {
    const raw = "return 'first';";
    const json = "return 'second';";
    const fixture = await setup(
      [
        toolStep("eval-a", "eval", raw),
        textStep("a done"),
        toolStep("eval-b", "eval", { code: json }),
        textStep("b done"),
        toolStep("eval-c", "eval", "return 'third';"),
        textStep("c done"),
      ],
      [],
      "hybrid",
      {},
      {
        modelCapabilities: {
          "fake-1": {
            customToolInput: { supported: true, grammars: ["lark"] },
            preferredEditTool: "patch",
          },
          "fake-json": {
            customToolInput: { supported: false, grammars: [] },
            preferredEditTool: "replace",
          },
        },
      },
    );
    await fixture.run();
    await fixture.svc.setModel(fixture.conversation.id, { provider: "fake", model: "fake-json" });
    await fixture.run();
    await fixture.svc.setModel(fixture.conversation.id, { provider: "fake", model: "fake-1" });
    const items = await fixture.run();
    for (const request of fixture.requests) {
      const plaintext = request.modelConfig.model === "fake-1";
      expect(request.tools!.find((tool) => tool.name === "eval")!.kind).toBe(
        plaintext ? "custom" : "function",
      );
      expect(request.tools!.some((tool) => tool.name === "apply_patch")).toBe(plaintext);
      expect(request.tools!.some((tool) => tool.name === "edit")).toBe(!plaintext);
      const native = buildResponseParams(request, undefined, "fake", false);
      const input = native.input;
      if (!Array.isArray(input)) throw new Error("Expected native item history");
      if (plaintext) {
        const structured = input.find(
          (entry) =>
            typeof entry === "object" &&
            "type" in entry &&
            entry.type === "function_call" &&
            entry.call_id === "eval-b",
        );
        if (
          request.items.some(({ item }) => item.type === "tool_call" && item.callId === "eval-b")
        ) {
          expect(structured).toMatchObject({ arguments: JSON.stringify({ code: json }) });
        }
      } else {
        expect(
          input.some(
            (entry) =>
              typeof entry === "object" && "type" in entry && entry.type === "custom_tool_call",
          ),
        ).toBe(false);
      }
    }
    expect(calls(items).map((item) => item.args)).toEqual([raw, { code: json }, "return 'third';"]);
    expect(results(items).every((item) => item.status === "ok")).toBe(true);
  });

  it.each(["allow", "deny"] as const)(
    "keeps JSON patch approval arguments and schema consistent on %s",
    async (decision) => {
      class ControlledSandbox extends LocalExecutionContext {
        readonly unconfined: LocalExecutionContext;
        constructor(root: string) {
          super(root);
          this.unconfined = new LocalExecutionContext(root);
        }
        override classify(call: import("@harness/protocol").ToolCall) {
          return executionEscalationOf(call.args)
            ? ("out-of-workspace" as const)
            : ("in-workspace" as const);
        }
      }
      const execution: Plugin = {
        id: "patch-execution",
        services: () => [
          {
            key: "execution",
            for: (conversation) => new ControlledSandbox(conversation.workspaceRoot!),
          },
        ],
      };
      const body = "*** Begin Patch\n*** Add File: nested/approved.txt\n+hello\n*** End Patch";
      const patch =
        "sandbox_permissions=require_escalated\njustification=explicit patch\n---\n" + body;
      const fixture = await setup(
        [toolStep("approval-patch", "apply_patch", { patch }), textStep("done")],
        [],
        "hybrid",
        { approval: { inWorkspace: "allow", outOfWorkspace: "ask" } },
        { preferredEditTool: "patch", execution },
      );
      await mkdir(join(fixture.root, "nested"));
      await writeFile(join(fixture.root, "nested/AGENTS.md"), "Nested portable patch instruction");
      const approvals: unknown[] = [];
      fixture.svc.subscribe((event) => {
        if (
          isKernelEvent(event) &&
          event.type === "request.created" &&
          isApprovalRequest(event.request)
        ) {
          approvals.push(event.request);
          fixture.svc.respond(fixture.conversation.id, event.requestId, { decision });
        }
      });
      const items = await fixture.run();
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({
        call: { name: "apply_patch", args: patch },
        input: { kind: "custom", name: "apply_patch" },
        relationship: "out-of-workspace",
      });
      expect(calls(items)[0]!.args).toEqual({ patch });
      expect(results(items).find((item) => item.callId === "approval-patch")!.status).toBe(
        decision === "allow" ? "ok" : "error",
      );
      if (decision === "allow") {
        expect(await readFile(join(fixture.root, "nested/approved.txt"), "utf8")).toBe("hello");
        expect(
          items.some(
            (item) =>
              item.type === "context" &&
              textOf(item.content).includes("Nested portable patch instruction"),
          ),
        ).toBe(true);
      } else {
        await expect(readFile(join(fixture.root, "nested/approved.txt"))).rejects.toThrow();
      }
    },
  );
});

describe("readable orchestration references through public dispatch", () => {
  it.each(["hybrid", "code-only"] as const)(
    "%s does not let readable references bypass a withheld activity tool",
    async (mode) => {
      let finish!: (result: ActivityResult) => void;
      const done = new Promise<ActivityResult>((resolve) => {
        finish = resolve;
      });
      const kill = vi.fn(() => finish({ status: "ok", summary: "Stopped", view: [] }));
      const launch: Tool = {
        essential: true,
        name: "launch",
        description: "Controlled scoped work",
        meta: { backgroundable: true },
        input: { kind: "function", schema: z.strictObject({}) },
        execute: async (_args, ctx) => {
          activitiesOf(ctx).track(
            {
              id: "private-id",
              reference: "private",
              title: "Private work",
              kind: "test",
              done,
              peek: () => [{ type: "text", text: "Still running" }],
              kill,
            },
            { callId: ctx.callId, emit: (event) => ctx.emit(event) },
          );
          return okResult("Started");
        },
      };
      const fixture = await setup(
        mode === "hybrid"
          ? [
              toolStep("launch", "launch", { background: true }),
              toolStep("denied", "activity_kill", { id: "private" }),
              toolStep("peek", "activity_peek", { id: "private" }),
              textStep("Finished"),
            ]
          : [
              evalStep(`await tools.call("launch", {background:true});
      try { await tools.call("activity_kill", {id:"private"}); } catch (error) { emit("Denied as expected"); }
      return await tools.call("activity_peek", {id:"private"});`),
              textStep("Finished"),
            ],
        [launch],
        mode,
        {},
        { allow: ["launch", "activity_peek"] },
      );
      const items = await fixture.run();
      expect(kill).not.toHaveBeenCalled();
      const denied = calls(items).find((call) => call.name === "activity_kill")!;
      expect(results(items).find((result) => result.callId === denied.callId)?.status).toBe(
        "error",
      );
      expect(
        results(items).some((result) => textOf(result.content).includes("Still running")),
      ).toBe(true);
    },
  );

  it.each(["hybrid", "code-only"] as const)(
    "%s keeps family IDs authoritative while accepting parent and readable child references",
    async (mode) => {
      const spawn = {
        agent: "general",
        name: "Review changes",
        slug: "review",
        task: "Review independently",
      };
      const spawnStep =
        mode === "hybrid"
          ? toolStep("spawn", "subagent", spawn)
          : evalStep(`return await tools.call("subagent", ${JSON.stringify(spawn)});`);
      const childSteps = [
        toolStep("child-message", "eval", {
          code: 'return await tools.call("subagent_send", {to:"parent", message:"Child evidence"});',
        }),
        textStep("Child finished"),
      ];
      const inspect = "Inspect and dismiss the finished review";
      const inspectSteps =
        mode === "hybrid"
          ? [
              toolStep("list", "activity_list", {}),
              toolStep("peek", "activity_peek", { id: "review" }),
              toolStep("dismiss", "subagent_dismiss", { to: "review" }),
            ]
          : [
              toolStep("inspect", "eval", {
                code: `await tools.call("activity_list", {});
          await tools.call("activity_peek", {id:"review"});
          return await tools.call("subagent_dismiss", {to:"review"});`,
              }),
            ];
      inspectSteps.push(textStep("Parent finished"));
      const fixture = await setup(
        (request, parent) => {
          if (request.conversationId !== parent) return childSteps.shift()!;
          if (
            request.items.some(
              ({ item }) =>
                item.type === "message" && item.role === "user" && textOf(item.content) === inspect,
            )
          )
            return inspectSteps.shift()!;
          return request.items.some(({ item }) => item.type === "tool_call")
            ? textStep("Ready")
            : spawnStep;
        },
        [],
        mode,
      );
      const launched = await fixture.run();
      const childId = (await fixture.svc.getPluginState(
        "subagents",
        fixture.conversation.id,
        "slug:review",
      )) as ConversationId;
      const spawnCall = calls(launched).find((call) => call.name === "subagent")!;
      expect(
        results(launched).find((result) => result.callId === spawnCall.callId)?.structured,
      ).toEqual({ childId, name: spawn.name, slug: spawn.slug });
      // The parent's tool result is a launch acknowledgement, not a join on the child.
      await fixture.svc.whenIdle(childId);
      await fixture.svc.whenIdle(fixture.conversation.id);
      await fixture.svc.deliver(fixture.conversation.id, inspect, "send");
      await fixture.svc.whenIdle(fixture.conversation.id);
      const items = await fixture.store.listActiveItems(fixture.conversation.id);
      const childItems = await fixture.store.listActiveItems(childId);
      const allResults = [...results(items), ...results(childItems)];
      expect(allResults.every((result) => result.status === "ok")).toBe(true);
      const peek = calls(items).find((call) => call.name === "activity_peek")!;
      expect(
        textOf(results(items).find((result) => result.callId === peek.callId)!.content),
      ).toContain("Child finished");
      expect(
        items.filter(
          (item) =>
            item.type === "message" &&
            item.role === "user" &&
            item.source?.kind === "plugin" &&
            item.source.pluginId === "subagents" &&
            textOf(item.content).includes("Child finished"),
        ),
      ).toHaveLength(1);
      expect(await fixture.svc.getPluginState("subagents", childId, "dismissed")).toBe(true);
      expect(
        items.some(
          (item) =>
            item.type === "message" &&
            item.role === "user" &&
            textOf(item.content).includes("Child evidence"),
        ),
      ).toBe(true);
    },
  );

  it.each(["hybrid", "code-only"] as const)(
    "%s resolves caller-owned activity controls without a family lookup",
    async (mode) => {
      let settle!: (result: ActivityResult) => void;
      const done = new Promise<ActivityResult>((resolve) => {
        settle = resolve;
      });
      const controlled: Tool = {
        essential: true,
        name: "launch",
        description: "Launch controlled work",
        meta: { backgroundable: true },
        input: { kind: "function", schema: z.strictObject({}) },
        execute: async (_args, ctx) => {
          activitiesOf(ctx).track(
            {
              id: "canonical-work",
              reference: "work",
              title: "Controlled work",
              kind: "test",
              done,
              peek: () => [{ type: "text", text: "In progress" }],
              kill: () => settle({ status: "ok", summary: "Stopped as requested", view: [] }),
            },
            { callId: ctx.callId, emit: (event) => ctx.emit(event) },
          );
          return okResult("Started");
        },
      };
      const fixture = await setup(
        mode === "hybrid"
          ? [
              toolStep("launch", "launch", { background: true }),
              toolStep("list", "activity_list", {}),
              toolStep("peek", "activity_peek", { id: "work" }),
              toolStep("kill", "activity_kill", { id: "Controlled work" }),
              textStep("Finished"),
            ]
          : [
              evalStep(`
      const launched = await tools.call("launch", {background:true});
      await tools.call("activity_list", {});
      await tools.call("activity_peek", {id:"work"});
      await tools.call("activity_kill", {id:"Controlled work"});
      return launched;`),
              textStep("Finished"),
            ],
        [controlled],
        mode,
      );
      const items = await fixture.run();
      expect(results(items).every((result) => result.status === "ok")).toBe(true);
      const launch = calls(items).find((call) => call.name === "launch")!;
      expect(
        results(items).find((result) => result.callId === launch.callId)?.structured,
      ).toMatchObject({ activityId: "canonical-work", activityRef: "work", state: "running" });
      expect(
        items.some(
          (item) =>
            item.type === "message" &&
            textOf(item.content).includes("[activity work] Controlled work"),
        ),
      ).toBe(true);
      // Runtime reactivation must not recreate handles from the durable transcript/family.
      await fixture.svc.deactivateSession(fixture.conversation.id, { force: true });
      const reloaded = new FakeProvider([
        mode === "hybrid"
          ? toolStep("after-reload", "activity_peek", { id: "work" })
          : toolStep("after-reload", "eval", {
              code: 'try { await tools.call("activity_peek", {id:"work"}); } catch (error) { return "Handle expired"; }',
            }),
        textStep("Reload checked"),
      ]);
      fixture.provider.stream = reloaded.stream.bind(reloaded);
      await fixture.svc.prepare(fixture.conversation.id);
      const history = await fixture.run();
      const peekCall = calls(history).find(
        (call) =>
          call.name === "activity_peek" &&
          (call.callId === "after-reload" || call.parentCallId === "after-reload"),
      )!;
      const expired = results(history).find((result) => result.callId === peekCall.callId)!;
      expect(expired.status).toBe("error");
      expect(textOf(expired.content)).toContain("unknown activity: work");
    },
  );
});
