import { describe, expect, it, vi } from "vitest";
import {
  textOf,
  type ConfigReader,
  type ContentBlock,
  type Conversation,
  type ConversationId,
  type Item,
  type ModelInvocationResult,
  type ModelHistoryItem,
  type ModelRequest,
  type RequestMiddlewareContext,
} from "@harness/protocol";
import type { ApprovalRequest, ApprovalResponse } from "@harness/approval";
import {
  createAutoApprovalPlugin,
  defaultReviewContext,
  isAutoApprovalEvent,
} from "./auto-approval.ts";

const text = (value: string): ContentBlock[] => [{ type: "text", text: value }];
const conversation = {
  id: "c" as ConversationId,
  workspaceRoot: "/work",
  overrides: {},
  head: null,
  title: null,
  createdAt: 0,
  lastUsedAt: 0,
  config: {
    instructions: "",
    model: { provider: "fake", model: "main" },
    plugins: {},
  },
} satisfies Conversation;

const item = (over: Partial<ModelHistoryItem>): ModelHistoryItem =>
  ({
    id: `i-${String(over.type)}`,
    conversationId: "c",
    turnId: "t",
    seq: 0,
    parent: null,
    createdAt: 0,
    ...over,
  }) as ModelHistoryItem;

const approvalRequest: ApprovalRequest = {
  kind: "approval",
  call: { callId: "call-1", name: "bash", args: { command: "echo hi" } },
  relationship: "unknown",
};

const result = (answer: string): ModelInvocationResult => ({
  content: text(answer),
  outputItems: [],
  usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0 },
  cacheReadReported: false,
  modelConfig: { provider: "fake", model: "main" },
});

function setup(config: unknown, invoke = vi.fn(async () => result("YES"))) {
  const reader: ConfigReader = { get: <C>() => Promise.resolve(config as C) };
  const middleware = createAutoApprovalPlugin().create(reader).requestMiddleware!()[0]!;
  const events: unknown[] = [];
  const ctx: RequestMiddlewareContext = {
    conversation,
    turnId: "t" as RequestMiddlewareContext["turnId"],
    signal: new AbortController().signal,
    appendData: vi.fn(async () => {}),
    history: async () => [
      item({ type: "message", role: "user", content: text("please run it") }),
      item({
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        args: { command: "echo hi" },
      }),
    ],
    service: () => undefined,
    emit: (event) => events.push(event),
    models: { invoke },
  };
  return { middleware, ctx, events, invoke };
}

describe("auto approval request middleware", () => {
  it("keeps the conversation prefix stable as nested decisions roll off", async () => {
    const { middleware, ctx, invoke } = setup({ enabled: true });
    const nested = (n: number): Item[] => [
      item({
        type: "tool_call",
        callId: "child-" + n,
        parentCallId: "eval",
        name: "update",
        args: { n, body: "x".repeat(2000) },
      }),
      item({
        type: "tool_result",
        callId: "child-" + n,
        parentCallId: "eval",
        status: "ok",
        content: text("hidden"),
        annotations: { approval: { decision: "allow", responder: "auto" } },
      }),
    ];
    const items = [
      item({ type: "message", role: "user", content: text("keep this restriction ".repeat(1000)) }),
    ];
    const window = [...nested(0), ...items, ...[1, 2, 3, 4].flatMap(nested)];
    ctx.history = async () => window;
    for (const n of [5, 6]) {
      const call = {
        ...approvalRequest.call,
        callId: "child-" + n,
        parentCallId: "eval",
        args: { command: "proposal-" + n },
      };
      window.push(
        item({
          type: "tool_call",
          ...call,
          args: { ...call.args, justification: "publish release " + n },
        }),
      );
      await middleware.wrap({ ...approvalRequest, call }, ctx, vi.fn());
      window.push(nested(n)[1]!);
    }
    const [first, second] = (invoke.mock.calls as unknown as Array<[ModelRequest]>).map(
      ([req]) => req.items,
    );
    expect(second!.slice(0, 2)).toEqual(first!.slice(0, 2));
    expect(second![1]!.item).toEqual(items[0]);
    expect(second!.at(-1)!.item).toMatchObject({ role: "user" });
    const rendered = JSON.stringify(second);
    expect(rendered).not.toContain("hidden");
    expect(rendered).not.toContain("child-0");
    expect(rendered).toContain("child-1");
    expect(rendered).toContain("x".repeat(2000));
    expect(rendered.match(/proposal-6/g)).toHaveLength(1);
    const target = JSON.stringify(second!.at(-2));
    expect(target).toContain("publish release 6");
    expect(target).toContain("c/eval");
    expect(target).toContain("c/child-6");
    expect(JSON.stringify(second!.at(-1))).toContain("c/child-6");
    expect(rendered.match(/allow by auto/g)).toHaveLength(5);
  });

  it("passes through when disabled", async () => {
    const { middleware, ctx, invoke } = setup({ enabled: false });
    const next = vi.fn(async () => ({ decision: "allow" }));
    await expect(middleware.wrap(approvalRequest, ctx, next)).resolves.toEqual({
      decision: "allow",
    });
    expect(next).toHaveBeenCalledWith(approvalRequest);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("short-circuits YES and emits reviewing progress", async () => {
    const { middleware, ctx, events, invoke } = setup({ enabled: true });
    const next = vi.fn();
    await expect(middleware.wrap(approvalRequest, ctx, next)).resolves.toMatchObject({
      decision: "allow",
      responder: "auto",
      model: { provider: "fake", model: "main" },
    });
    expect(next).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledOnce();
    const reviewerRequest = (invoke.mock.calls as unknown as Array<[ModelRequest]>)[0]?.[0];
    expect(reviewerRequest?.items[0]?.item).toMatchObject({ role: "system" });
    expect(reviewerRequest?.items.at(-1)?.item).toMatchObject({ role: "user" });
    expect(events.filter((event) => isAutoApprovalEvent(event as never))).toMatchObject([
      { type: "auto-approval.reviewing", callId: "call-1" },
    ]);
  });

  it("uses an explicitly configured reviewer model", async () => {
    const { middleware, ctx, invoke } = setup({
      enabled: true,
      model: { provider: "fake", model: "reviewer", preset: "low" },
    });
    await middleware.wrap(approvalRequest, ctx, vi.fn());
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        modelConfig: { provider: "fake", model: "reviewer", preset: "low" },
      }),
      expect.objectContaining({ purpose: "auto-approval" }),
    );
  });

  it("returns a justified NO and never falls through", async () => {
    const invoke = vi.fn(async () => result("NO\nCommand exceeds the requested scope."));
    const { middleware, ctx } = setup({ enabled: true }, invoke);
    await expect(middleware.wrap(approvalRequest, ctx, vi.fn())).resolves.toMatchObject({
      decision: "deny",
      responder: "auto",
      reason: "Command exceeds the requested scope.",
    });
  });

  it("only approves an exact YES response", async () => {
    for (const answer of ["YES\nThis is safe.", "YES: safe", "yes", "YESTERDAY"]) {
      const state = setup(
        { enabled: true },
        vi.fn(async () => result(answer)),
      );
      const response = await state.middleware.wrap(approvalRequest, state.ctx, vi.fn());
      expect(response).toMatchObject({ decision: "deny" });
      expect((response as { reason?: string }).reason).toContain("not exactly YES");
    }
  });

  it("denies malformed output and provider failures", async () => {
    const malformed = setup(
      { enabled: true },
      vi.fn(async () => result("maybe")),
    );
    await expect(
      malformed.middleware.wrap(approvalRequest, malformed.ctx, vi.fn()),
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "reviewer response was not exactly YES: maybe",
    });

    const failed = setup(
      { enabled: true },
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(
      failed.middleware.wrap(approvalRequest, failed.ctx, vi.fn()),
    ).resolves.toMatchObject({ decision: "deny", reason: "review failed: offline" });
  });

  it("denies an unexpected reviewer tool call", async () => {
    const unexpected = result("YES");
    unexpected.outputItems.push({
      type: "tool_call",
      callId: "review-call",
      name: "echo",
      args: {},
    });
    const state = setup(
      { enabled: true },
      vi.fn(async () => unexpected),
    );
    await expect(state.middleware.wrap(approvalRequest, state.ctx, vi.fn())).resolves.toMatchObject(
      {
        decision: "deny",
        reason: "review failed: reviewer returned an unsupported tool call",
      },
    );
  });
});

describe("inspection input boundary", () => {
  it("rejects a verdict if the deadline expires while saving the boundary", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const { middleware, ctx } = setup({ enabled: true });
      ctx.appendData = async () => deadline.abort();
      const verdict = (await middleware.wrap(approvalRequest, ctx, vi.fn())) as ApprovalResponse;
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain("timed out");
    } finally {
      timeout.mockRestore();
    }
  });

  it("shares one deadline across individually short model calls and reads", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("deadline")), ms);
      return controller.signal;
    });
    const signals: AbortSignal[] = [];
    try {
      const invoke = vi.fn(async (_request?: unknown, options?: { signal?: AbortSignal }) => {
        signals.push(options!.signal!);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const output = result("YES");
        output.outputItems = [
          {
            type: "tool_call",
            callId: `read-${signals.length}`,
            name: "read_file",
            args: { path: "script.sh" },
          },
        ];
        return output;
      });
      const { middleware, ctx } = setup({ enabled: true, timeoutSeconds: 0.1 }, invoke);
      ctx.service = () => ({
        workspaceRoot: "/work",
        shellKind: "bash",
        read: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return new TextEncoder().encode("script");
        },
      });
      const reviewing = middleware.wrap(approvalRequest, ctx, vi.fn());
      await vi.advanceTimersByTimeAsync(100);
      await expect(reviewing).resolves.toMatchObject({
        decision: "deny",
        reason: `review failed: review timed out after 0.1 seconds (auto-approval limit for ${approvalRequest.call.name})`,
      });
      expect(signals.length).toBeGreaterThanOrEqual(2);
      expect(new Set(signals).size).toBe(1);
      expect(timeout).toHaveBeenCalledOnce();
      expect(timeout).toHaveBeenCalledWith(100);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops waiting for an ordinary read when the review expires", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("deadline")), ms);
      return controller.signal;
    });
    try {
      const output = result("YES");
      output.outputItems = [
        { type: "tool_call", callId: "pending-read", name: "read_file", args: { path: "file" } },
      ];
      const { middleware, ctx } = setup(
        { enabled: true, timeoutSeconds: 0.1 },
        vi.fn(async () => output),
      );
      const read = vi.fn(() => new Promise<Uint8Array>(() => {}));
      ctx.service = () => ({ shellKind: "bash", read });
      const reviewing = middleware.wrap(approvalRequest, ctx, vi.fn());
      await vi.advanceTimersByTimeAsync(100);
      await expect(reviewing).resolves.toMatchObject({
        decision: "deny",
        reason: `review failed: review timed out after 0.1 seconds (auto-approval limit for ${approvalRequest.call.name})`,
      });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "bash", args: { command: "echo hi" } },
    { name: "read_file", args: { path: "script.sh", limit: 0 } },
    { name: "read_file", args: { path: "script.sh", offset: -1 } },
    { name: "read_file", args: { path: "script.sh", extra: true } },
  ])("rejects an invalid batch before any read: $name $args", async (invalid) => {
    const output = result("YES");
    output.outputItems = [
      { type: "tool_call", callId: "valid", name: "read_file", args: { path: "script.sh" } },
      { type: "tool_call", callId: "invalid", ...invalid },
    ];
    const { middleware, ctx } = setup(
      { enabled: true },
      vi.fn(async () => output),
    );
    const read = vi.fn();
    ctx.service = () => ({ workspaceRoot: "/work", read });
    await expect(middleware.wrap(approvalRequest, ctx, vi.fn())).resolves.toMatchObject({
      decision: "deny",
    });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("defaultReviewContext", () => {
  it("shares full direct calls across sibling reviews and identifies each target by ID", () => {
    const body = "a".repeat(5000) + "middle of write" + "b".repeat(5000);
    const write = { callId: "a", name: "write", args: { body } };
    const read = { callId: "b", name: "read", args: { path: "other.txt" } };
    const items = [write, read].map((call) => item({ type: "tool_call", ...call }));
    const review = (call: ApprovalRequest["call"]) =>
      defaultReviewContext({
        conversation,
        window: items,
        request: { kind: "approval", call },
      });
    const a = review(write);
    const b = review(read);
    expect(a.slice(0, -1)).toEqual(b.slice(0, -1));
    const history = a.slice(0, -1).map(({ item }) => {
      expect(item).toMatchObject({ role: "assistant" });
      return "content" in item ? textOf(item.content) : "";
    });
    expect(history).toHaveLength(2);
    expect(history[0]).toContain("c/a");
    expect(history[1]).toContain("c/b");
    expect(history[0]).toContain(body);
    expect(history[1]).toContain("other.txt");
    expect(JSON.stringify(a.at(-1))).toContain("c/a");
    expect(JSON.stringify(b.at(-1))).toContain("c/b");
    expect(JSON.stringify(a.at(-1))).not.toContain("middle of write");
  });

  it("preserves model-facing tool output in order and omits reasoning", () => {
    const output: ContentBlock[] = [
      ...text("h".repeat(2000)),
      {
        type: "image",
        mediaType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
      },
      ...text("full output saved in /work/result.txt"),
    ];
    const items = [
      item({ type: "message", role: "user", content: text("do it") }),
      item({ type: "reasoning", content: text("secret thought") }),
      item({ type: "context", key: "agents", content: text("repo context") }),
      item({ type: "tool_call", callId: "old", name: "read", args: { path: "x" } }),
      item({ type: "tool_result", callId: "old", status: "ok", content: output }),
      item({
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        args: { command: "echo hi" },
      }),
    ];
    const selected = defaultReviewContext({
      conversation,
      window: items,
      request: approvalRequest,
    });
    const rendered = selected
      .map(({ item: selectedItem }) =>
        "content" in selectedItem ? textOf(selectedItem.content) : "",
      )
      .join("\n");
    expect(rendered).toContain("do it");
    expect(rendered).toContain(conversation.workspaceRoot);
    expect(rendered).not.toContain("secret thought");
    expect(rendered).toContain("repo context");
    const result = selected[3]!.item;
    expect(result.type === "message" && result.content.slice(1)).toEqual(output);
  });

  it("keeps prior denial context but labels it as a non-executed approval opinion", () => {
    const items = [
      item({
        type: "tool_call",
        callId: "old",
        name: "bash",
        args: { command: "ls" },
      }),
      item({
        type: "tool_result",
        callId: "old",
        status: "error",
        content: text("tool denied by auto-approval"),
        annotations: {
          approval: {
            decision: "deny",
            responder: "auto",
            relationship: "unknown",
            reason: "It looked risky.",
          },
        },
      }),
      item({ type: "tool_call", ...approvalRequest.call }),
    ];
    const selected = defaultReviewContext({
      conversation,
      window: items,
      request: approvalRequest,
    });
    const rendered = selected
      .map(({ item: selectedItem }) =>
        "content" in selectedItem ? textOf(selectedItem.content) : "",
      )
      .join("\n");
    expect(rendered).toContain("[prior approval denial; tool was not executed]");
    expect(rendered).toContain("It looked risky.");
    expect(rendered).toContain("tool denied by auto-approval");
  });
});

it("passes ask-human directly to the human prompt even with auto-review enabled", async () => {
  const { middleware, ctx, invoke, events } = setup({ enabled: true });
  const next = vi.fn(async () => ({ decision: "deny", responder: "human" }));
  await expect(
    middleware.wrap({ ...approvalRequest, allowAutoApproval: false }, ctx, next),
  ).resolves.toMatchObject({ responder: "human" });
  expect(invoke).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});
