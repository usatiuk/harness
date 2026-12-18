import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { ConversationId, NewItem, TurnId } from "@harness/protocol";
import { modelHistoryItem } from "@harness/protocol";
import { counterIdGenerator, fixedClock, newConversationInput } from "@harness/testkit";
import { storeContract } from "@harness/testkit/contract";
import { STORE_SCHEMA_VERSION } from "./schema.ts";
import { SqliteStore } from "./sqlite-store.ts";

// The shared contract suite — same one that proves InMemoryStore (in-memory ≡ sqlite).
storeContract("SqliteStore", () => new SqliteStore(":memory:", counterIdGenerator(), fixedClock()));

// Reconstruct prior formats so the production migrations run against their real constraints.
const downgradeToSchema17 = (db: BetterSqlite3.Database) =>
  db.exec(
    "ALTER TABLE model_usage DROP COLUMN compaction_capacity;" +
      "ALTER TABLE items DROP CONSTRAINT items_turn_owner; ALTER TABLE items ALTER COLUMN turn_id SET NOT NULL;",
  );
const downgradeToSchema16 = (db: BetterSqlite3.Database) => {
  downgradeToSchema17(db);
  db.exec(
    "DROP TRIGGER thread_admission; DROP INDEX conversations_thread_parent; ALTER TABLE conversations DROP COLUMN thread_parent; ALTER TABLE conversations DROP COLUMN closed;",
  );
};
const downgradeToSchema11 = (db: BetterSqlite3.Database) => {
  downgradeToSchema16(db);
  db.exec(
    "DROP TABLE questions; DROP INDEX plugin_state_scope; ALTER TABLE plugin_state DROP COLUMN scope; DROP INDEX turns_latest; ALTER TABLE model_usage DROP COLUMN attempts;",
  );
};

const record = () =>
  newConversationInput({
    instructions: "be helpful",
    model: { provider: "fake", model: "fake-1" },
  });

const toolResult = (conversationId: ConversationId, turnId: TurnId, callId: string): NewItem => ({
  conversationId,
  turnId,
  type: "tool_result",
  callId,
  content: [{ type: "text", text: "out" }],
  status: "ok",
});

// Durable-only invariants: cross-process atomicity and on-disk persistence.
describe("SqliteStore (durable-only)", () => {
  const dirs: string[] = [];
  const tempDb = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "harness-sqlite-"));
    dirs.push(dir);
    return join(dir, "store.db");
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reads legacy notice scope while honoring explicit scope for the same key", async () => {
    const path = tempDb();
    const store = new SqliteStore(path);
    const { id: conversationId } = await store.createConversation(record());
    const { id: turnId } = await store.createTurn(conversationId);
    const notice: NewItem = {
      conversationId,
      turnId,
      type: "context",
      key: "sandbox",
      content: [],
    };
    const legacy = await store.appendItem(notice);
    await store.appendItem({ ...notice, inherit: true });
    store.close();
    const db = new BetterSqlite3(path);
    db.prepare("UPDATE items SET body=json_remove(body,'$.inherit') WHERE id=?").run(legacy.id);
    db.close();
    const reopened = new SqliteStore(path);
    try {
      expect(await reopened.listActiveItems(conversationId)).toMatchObject([
        { inherit: false },
        { inherit: true },
      ]);
    } finally {
      reopened.close();
    }
  });

  it("reopens grouped history but rehydrates model selections without its store metadata", async () => {
    const path = tempDb();
    const before = new SqliteStore(path);
    const conversation = await before.createConversation(record());
    const { id: turnId } = await before.createTurn(conversation.id);
    const common = { conversationId: conversation.id, turnId };
    const [notice, checkpoint] = await before.appendItems([
      [
        { ...common, type: "context", key: "notice", content: [{ type: "text", text: "updated" }] },
        { ...common, type: "plugin_data", plugin: "example", data: { recorded: true } },
      ],
    ]);
    const selection = modelHistoryItem(notice!)!;
    expect(selection).not.toHaveProperty("group");
    expect(selection).not.toHaveProperty("inherit");
    const build = await before.recordContextBuild({
      conversationId: conversation.id,
      tools: [],
      cacheMode: "explicit",
      items: [{ fromLog: true, item: selection, cacheBreakpoint: true }],
    });
    before.close();
    const reopened = new SqliteStore(path);
    try {
      expect(await reopened.getItem(notice!.id)).toMatchObject({
        group: { first: notice!.id, last: checkpoint!.id },
      });
      expect(await reopened.setHead(conversation.id, notice!.id)).toBe(checkpoint!.id);
      expect(await reopened.listActiveItems(conversation.id)).toEqual([notice, checkpoint]);
      expect(await reopened.getContextBuild(build.id)).toEqual(build);
    } finally {
      reopened.close();
    }
  });

  it("preserves turn ownership and item ancestry across the v17 between-turn message upgrade", async () => {
    const path = tempDb();
    const original = new SqliteStore(path);
    const conversation = await original.createConversation(record());
    const turn = await original.createTurn(conversation.id);
    const answer = await original.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    });
    await original.updateTurn(turn.id, "completed");
    original.close();
    const previous = new BetterSqlite3(path);
    downgradeToSchema17(previous);
    previous.pragma("user_version = 17");
    previous.close();

    const upgraded = new SqliteStore(path);
    const empty = await upgraded.createConversation(record());
    const base = await upgraded.appendItem({
      conversationId: empty.id,
      turnId: null,
      type: "message",
      role: "system",
      content: [{ type: "text", text: "base" }],
    });
    const message = await upgraded.appendItem({
      conversationId: conversation.id,
      turnId: null,
      type: "message",
      role: "user",
      source: { kind: "plugin", pluginId: "subagents" },
      content: [{ type: "text", text: "reply" }],
    });
    upgraded.close();
    const raw = new BetterSqlite3(path);
    try {
      expect(() =>
        raw.prepare("UPDATE items SET turn_id = NULL WHERE id = ?").run(answer.id),
      ).toThrow(/CHECK constraint failed/);
    } finally {
      raw.close();
    }
    const reopened = new SqliteStore(path);
    try {
      expect(await reopened.listActiveItems(conversation.id)).toEqual([answer, message]);
      expect(message).toMatchObject({ parent: answer.id, turnId: null });
      expect(await reopened.listActiveItems(empty.id)).toEqual([base]);
      expect(await reopened.getLatestTurn(empty.id)).toBeUndefined();
      const fork = await reopened.forkConversation(conversation.id, message.id, {});
      expect(await reopened.listActiveItems(fork.id)).toEqual([answer]);
      expect(await reopened.getLatestTurn(conversation.id)).toMatchObject({
        id: turn.id,
        status: "completed",
      });
    } finally {
      reopened.close();
    }
  });

  it("upgrades a populated v15 window and its auxiliary prompt in place", async () => {
    const path = tempDb(),
      before = new SqliteStore(path);
    const conversation = await before.createConversation(record());
    const turn = await before.createTurn(conversation.id);
    const fold = await before.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "compaction",
      content: [{ type: "text", text: "summary" }],
    });
    before.close();
    const previous = new BetterSqlite3(path);
    previous
      .prepare("UPDATE items SET body=json_remove(body,'$.windowStart') WHERE id=?")
      .run(fold.id);
    previous
      .prepare("INSERT INTO context_builds(id,conversation_id,created_at,data) VALUES (?,?,?,?)")
      .run(
        "prior",
        conversation.id,
        1,
        JSON.stringify({
          conversationId: conversation.id,
          purpose: "agent",
          tools: [],
          items: [{ item: { ...fold, windowStart: undefined } }],
          instructions: [{ type: "text", text: "previous base" }],
          prompt: "summarize",
        }),
      );
    previous
      .prepare(
        "UPDATE conversations SET overrides=json_set(overrides,'$.instructions',?) WHERE id=?",
      )
      .run("configured base", conversation.id);
    downgradeToSchema16(previous);
    previous.pragma("user_version = 15");
    previous.close();
    const store = new SqliteStore(path);
    try {
      const [first, summary] = await store.listActiveItems(conversation.id);
      expect(first).toMatchObject({
        type: "message",
        role: "system",
        content: [{ type: "text", text: "configured base" }],
      });
      expect(summary).toMatchObject({ id: fold.id, windowStart: first!.id });
      const build = await store.getContextBuild("prior");
      expect(build?.items.map((entry) => entry.item)).toMatchObject([
        { type: "message", role: "system", content: [{ text: "previous base" }] },
        { type: "compaction", id: fold.id, windowStart: fold.id },
        { type: "message", role: "user", content: [{ text: "summarize" }] },
      ]);
      const fresh = await store.createConversation(record());
      expect(await store.listActiveItems(fresh.id)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("upgrades schema 12 additively while preserving conversation history", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const conversation = await first.createConversation(record());
    const turn = await first.createTurn(conversation.id);
    const item = await first.appendItem({
      conversationId: conversation.id,
      turnId: turn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "Keep history" }],
    });
    first.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema16(old);
    old.exec(
      "DROP TABLE questions; ALTER TABLE model_usage DROP COLUMN attempts; PRAGMA user_version = 12",
    );
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      expect(await upgraded.getConversation(conversation.id)).toMatchObject({ head: item.id });
      expect(await upgraded.listActiveItems(conversation.id)).toMatchObject([
        { type: "message", role: "system" },
        { id: item.id, content: item.type === "message" ? item.content : [] },
      ]);
      expect(await upgraded.listPendingQuestions(conversation.id)).toEqual([]);
      await upgraded.createQuestion({
        id: "new-question",
        conversationId: conversation.id,
        callId: "ask",
        createdAt: 1,
        response: null,
        questions: [{ id: "q", prompt: "Question?", options: null, selection: "single" }],
      });
      expect(await upgraded.listPendingQuestions(conversation.id)).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  });

  it("upgrades schema 13 additively while preserving usage accounting", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const conversation = await first.createConversation(record());
    const turn = await first.createTurn(conversation.id);
    const recorded = await first.recordModelUsage({
      conversationId: conversation.id,
      turnId: turn.id,
      contextBuildId: null,
      provider: "fake",
      model: "fake-1",
      usage: { inputTokens: 1, outputTokens: 2, cachedReadTokens: 0 },
      cost: null,
    });
    first.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema16(old);
    old.exec("ALTER TABLE model_usage DROP COLUMN attempts; PRAGMA user_version = 13");
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      const legacy = await upgraded.listModelUsage(conversation.id);
      expect(legacy).toEqual([recorded]);
      // Rows predating retry accounting stay "attempts unknown", never 0 or a guess.
      expect(legacy[0]).not.toHaveProperty("attempts");
      await upgraded.recordModelUsage({
        conversationId: conversation.id,
        turnId: turn.id,
        contextBuildId: null,
        provider: "fake",
        model: "fake-1",
        usage: null,
        cost: null,
        attempts: 3,
      });
      expect((await upgraded.listModelUsage(conversation.id)).at(-1)).toMatchObject({
        usage: null,
        attempts: 3,
      });
    } finally {
      upgraded.close();
    }
  });

  it("upgrades schema 14 without losing attempts and accepts zero-provider accounting", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const conversation = await first.createConversation(record());
    const turn = await first.createTurn(conversation.id);
    const input = {
      conversationId: conversation.id,
      turnId: turn.id,
      contextBuildId: null,
      provider: "fake",
      model: "fake-1",
      usage: null,
      cost: null,
    };
    const known = await first.recordModelUsage({ ...input, attempts: 3 });
    const unknown = await first.recordModelUsage(input);
    first.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema16(old);
    old.exec(`ALTER TABLE model_usage RENAME COLUMN attempts TO saved_attempts;
      ALTER TABLE model_usage ADD COLUMN attempts INTEGER CHECK(attempts >= 1);
      UPDATE model_usage SET attempts = saved_attempts;
      ALTER TABLE model_usage DROP COLUMN saved_attempts;
      PRAGMA user_version = 14;`);
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      expect(await upgraded.listModelUsage(conversation.id)).toEqual([known, unknown]);
      await upgraded.recordModelUsage({ ...input, attempts: 0 });
      expect((await upgraded.listModelUsage(conversation.id)).at(-1)).toMatchObject({
        usage: null,
        attempts: 0,
      });
      expect(await upgraded.getConversation(conversation.id)).toEqual(conversation);
    } finally {
      upgraded.close();
    }
  });

  it("rolls back response consumption when appending the canonical message fails", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const conversation = await store.createConversation(record());
      await store.createQuestion({
        id: "question",
        conversationId: conversation.id,
        callId: "ask",
        createdAt: 1,
        response: null,
        questions: [{ id: "q", prompt: "Question?", options: null, selection: "single" }],
      });
      await store.resolveQuestion(conversation.id, "question", { status: "dismissed" });
      const input = {
        conversationId: conversation.id,
        turnId: "missing" as TurnId,
        type: "message" as const,
        role: "user" as const,
        content: [{ type: "text" as const, text: "Dismissed" }],
      };
      await expect(store.appendQuestionResponse("question", input)).rejects.toThrow();
      expect(await store.listPendingQuestions(conversation.id)).toMatchObject([
        { deliveryPending: true },
      ]);
      const turn = await store.createTurn(conversation.id);
      expect(
        await store.appendQuestionResponse("question", { ...input, turnId: turn.id }),
      ).toBeDefined();
      expect(
        await store.appendQuestionResponse("question", { ...input, turnId: turn.id }),
      ).toBeUndefined();
      expect(await store.listPendingQuestions(conversation.id)).toEqual([]);
      expect(await store.listActiveItems(conversation.id)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("retains input origin after reopen and leaves legacy messages unclassified", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const conversation = await first.createConversation(record());
    const turn = await first.createTurn(conversation.id);
    const message = {
      conversationId: conversation.id,
      turnId: turn.id,
      type: "message" as const,
      role: "user" as const,
      content: [{ type: "text" as const, text: "result" }],
    };
    const legacy = await first.appendItem(message);
    const background = await first.appendItem({
      ...message,
      source: { kind: "plugin", pluginId: "subagent" },
    });
    first.close();
    const reopened = new SqliteStore(path);
    try {
      expect(await reopened.listActiveItems(conversation.id)).toEqual([legacy, background]);
    } finally {
      reopened.close();
    }
  });

  it("persists a shared fork and upgrades schema 8 without copying history", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const source = await first.createConversation(record());
    const turn = await first.createTurn(source.id);
    const prefix = await first.appendItem({
      conversationId: source.id,
      turnId: turn.id,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "prefix" }],
    });
    const user = await first.appendItem({
      conversationId: source.id,
      turnId: turn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "edit me" }],
    });
    first.close();
    const db = new BetterSqlite3(path);
    downgradeToSchema11(db);
    db.exec(
      "DROP INDEX conversations_project_recent; ALTER TABLE conversations DROP COLUMN fork_origin; ALTER TABLE conversations DROP COLUMN original_workspace_root; DROP TABLE managed_worktrees; PRAGMA user_version = 8",
    );
    db.close();
    const upgraded = new SqliteStore(path);
    const fork = await upgraded.forkConversation(source.id, user.id, {});
    upgraded.close();
    const reopened = new SqliteStore(path);
    try {
      expect((await reopened.getConversation(fork.id))?.fork).toEqual({
        conversationId: source.id,
        userMessageId: user.id,
      });
      expect(await reopened.listActiveItems(fork.id)).toMatchObject([
        { type: "message", role: "system" },
        { id: prefix.id },
      ]);
      expect(await reopened.listOwnedItems(fork.id)).toEqual([]);
      expect(await reopened.listActiveItems(source.id)).toMatchObject([
        { type: "message", role: "system" },
        { id: prefix.id },
        { id: user.id },
      ]);
    } finally {
      reopened.close();
    }
  });

  it("closes only marked legacy dismissals and their descendants on v16 upgrade", async () => {
    const path = tempDb();
    const before = new SqliteStore(path);
    const root = await before.createConversation(record());
    const childOf = async (parentId: ConversationId) => {
      const child = await before.createConversation(record());
      await before.putPluginState(
        "subagents",
        child.id,
        "spawn",
        {
          parent: { conversationId: parentId, callId: "spawn" },
          agent: "general",
        },
        parentId,
      );
      return child;
    };
    const dismissed = await childOf(root.id);
    const nested = await childOf(dismissed.id);
    const sibling = await childOf(root.id);
    await before.putPluginState("subagents", dismissed.id, "dismissed", true);
    before.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema16(old);
    old.pragma("user_version = 16");
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      for (const id of [dismissed.id, nested.id]) {
        expect((await upgraded.getConversation(id))?.closed).toBe(true);
        await expect(upgraded.createConversation({ ...record(), parentId: id })).rejects.toThrow(
          /closed/i,
        );
      }
      for (const id of [root.id, sibling.id])
        await expect(
          upgraded.createConversation({ ...record(), parentId: id }),
        ).resolves.toMatchObject({ parentId: id });
    } finally {
      upgraded.close();
    }
  });

  it("upgrades schema 11 and indexes existing subagent parentage", async () => {
    const path = tempDb();
    const before = new SqliteStore(path);
    const parent = await before.createConversation(record());
    const child = await before.createConversation(record());
    await before.putPluginState("subagents", child.id, "spawn", {
      parent: { conversationId: parent.id, callId: "call" },
      agent: "explore",
    });
    before.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema11(old);
    old.pragma("user_version = 11");
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      expect(
        (
          await upgraded.listConversationPage(5, undefined, {
            includedState: { plugin: "subagents", key: "spawn", scope: parent.id },
          })
        ).map((row) => row.id),
      ).toEqual([child.id]);
      expect(upgraded.closeThread(parent.id)).toContain(child.id);
    } finally {
      upgraded.close();
    }
    const resumed = new SqliteStore(path);
    try {
      expect(await resumed.getConversation(child.id)).toMatchObject({
        parentId: parent.id,
        closed: true,
      });
      await expect(resumed.createConversation({ ...record(), parentId: child.id })).rejects.toThrow(
        /closed/i,
      );
    } finally {
      resumed.close();
    }
    const db = new BetterSqlite3(path);
    try {
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT conversation_id FROM plugin_state WHERE plugin = ? AND key = ? AND scope = ?",
        )
        .all("subagents", "spawn", parent.id) as { detail: string }[];
      expect(plan.some((step) => step.detail.includes("plugin_state_scope"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("upgrades schema 10 with indexed project grouping without changing execution paths", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const tree = await first.createConversation({
      workspaceRoot: "/trees/one",
      originalWorkspaceRoot: "/project",
      overrides: {},
    });
    first.close();
    const old = new BetterSqlite3(path);
    downgradeToSchema11(old);
    old.exec("DROP INDEX conversations_project_recent; PRAGMA user_version = 10");
    old.close();
    const upgraded = new SqliteStore(path);
    try {
      expect(await upgraded.getConversation(tree.id)).toEqual(tree);
      expect(
        (await upgraded.listConversationPage(5, undefined, { projectRoot: "/project" })).map(
          (record) => record.id,
        ),
      ).toEqual([tree.id]);
      expect(
        (await upgraded.listConversationProjects(5)).map((project) => project.workspaceRoot),
      ).toEqual(["/project"]);
    } finally {
      upgraded.close();
    }
    const checked = new BetterSqlite3(path);
    try {
      const plan = checked
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM conversations WHERE coalesce(original_workspace_root, workspace_root) = ? ORDER BY last_used_at DESC, id DESC LIMIT 5",
        )
        .all("/project") as { detail: string }[];
      expect(plan.some((step) => step.detail.includes("conversations_project_recent"))).toBe(true);
      expect(checked.pragma("user_version", { simple: true })).toBe(STORE_SCHEMA_VERSION);
    } finally {
      checked.close();
    }
  });
  it("rejects a duplicate tool_result for the same callId (partial unique index)", async () => {
    const store = new SqliteStore(":memory:", counterIdGenerator(), fixedClock());
    const conv = await store.createConversation(record());
    const turn = await store.createTurn(conv.id);
    await store.appendItem(toolResult(conv.id, turn.id, "call-1"));
    await expect(store.appendItem(toolResult(conv.id, turn.id, "call-1"))).rejects.toThrow();
  });

  it("persists items across a reopen", async () => {
    const path = tempDb();
    const first = new SqliteStore(path);
    const conv = await first.createConversation(record());
    const turn = await first.createTurn(conv.id);
    const item = await first.appendItem({
      conversationId: conv.id,
      turnId: turn.id,
      type: "message",
      role: "user",
      content: [{ type: "text", text: "survives restart" }],
    });
    first.close();

    const reopened = new SqliteStore(path);
    const items = await reopened.listOwnedItems(conv.id);
    expect(items).toEqual([item]);
    reopened.close();
  });

  it("upgrades v7 recency from creation time and preserves it and titles across restart", async () => {
    const path = tempDb();
    const before = new SqliteStore(path, counterIdGenerator(), fixedClock(100));
    const conversation = await before.createConversation(record());
    await before.updateConversationTitle(conversation.id, "Existing title", null);
    before.close();
    const previous = new BetterSqlite3(path);
    downgradeToSchema11(previous);
    previous.exec(
      "DROP INDEX conversations_project_recent; DROP INDEX conversations_recent; DROP INDEX conversations_workspace_recent; ALTER TABLE conversations DROP COLUMN last_used_at; ALTER TABLE conversations DROP COLUMN fork_origin; ALTER TABLE conversations DROP COLUMN original_workspace_root; DROP TABLE managed_worktrees;",
    );
    previous.pragma("user_version = 7");
    previous.close();
    const upgraded = new SqliteStore(path, counterIdGenerator(), fixedClock(200));
    expect(await upgraded.getConversation(conversation.id)).toMatchObject({
      title: "Existing title",
      lastUsedAt: conversation.createdAt,
    });
    const timestamp = upgraded.recordUserInput(conversation.id);
    upgraded.close();
    const restarted = new SqliteStore(path);
    try {
      expect(await restarted.getConversation(conversation.id)).toMatchObject({
        title: "Existing title",
        lastUsedAt: timestamp,
      });
    } finally {
      restarted.close();
    }
  });

  it("paginates tied folder paths in SQLite binary order", async () => {
    const store = new SqliteStore(":memory:", counterIdGenerator(), { now: () => 1 });
    try {
      for (const workspaceRoot of ["/a", "/_a", "/A", "/\ue000", "/😀"])
        await store.createConversation({ ...record(), workspaceRoot });
      const seen: string[] = [];
      let cursor: { workspaceRoot: string; lastUsedAt: number } | undefined;
      do {
        const page = await store.listConversationProjects(1, cursor);
        if (!page.length) break;
        seen.push(page[0]!.workspaceRoot);
        cursor = page[0];
      } while (cursor !== undefined);
      expect(seen).toEqual(
        ["/a", "/_a", "/A", "/\ue000", "/😀"].sort((a, b) =>
          Buffer.compare(Buffer.from(b), Buffer.from(a)),
        ),
      );
    } finally {
      store.close();
    }
  });

  it.each([0, 2, 999])(
    "rejects an unsupported database format %i without rewriting it",
    (version) => {
      const path = tempDb();
      const raw = new BetterSqlite3(path);
      raw.exec("CREATE TABLE obsolete (value INTEGER); INSERT INTO obsolete VALUES (42)");
      raw.pragma(`user_version = ${version}`);
      raw.close();
      const original = readFileSync(path);
      expect(() => new SqliteStore(path, undefined, undefined, { exclusive: true })).toThrow(
        "Upgrade Harness to a compatible server",
      );
      expect(readFileSync(path)).toEqual(original);
      const check = new BetterSqlite3(path);
      try {
        expect(check.pragma("user_version", { simple: true })).toBe(version);
        expect(check.prepare("SELECT value FROM obsolete").get()).toEqual({ value: 42 });
      } finally {
        check.close();
      }
    },
  );
  it("holds SQLite exclusion before admission and leaves a rejected database unchanged", () => {
    const path = tempDb();
    const raw = new BetterSqlite3(path);
    raw.exec("CREATE TABLE preserved (value TEXT); INSERT INTO preserved VALUES ('untouched')");
    raw.pragma("user_version = 3");
    raw.close();
    const original = readFileSync(path);
    const rejection = new Error("Selected server changed");
    expect(
      () =>
        new SqliteStore(path, undefined, undefined, {
          exclusive: true,
          beforeInitialize: () => {
            const rival = new BetterSqlite3(path);
            try {
              rival.pragma("busy_timeout = 0");
              expect(() => rival.prepare("SELECT value FROM preserved").get()).toThrow(
                "database is locked",
              );
            } finally {
              rival.close();
            }
            throw rejection;
          },
        }),
    ).toThrow(rejection);
    expect(readFileSync(path)).toEqual(original);
    // Rejection released the ownership lock without running the v3 migration.
    const reopened = new BetterSqlite3(path);
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(3);
      expect(reopened.prepare("SELECT value FROM preserved").get()).toEqual({ value: "untouched" });
    } finally {
      reopened.close();
    }
  });
  it.each([3, 5, 6])(
    "upgrades schema v%s additively and preserves history with unknown context input",
    async (version) => {
      const path = tempDb();
      const before = new SqliteStore(path);
      const conv = await before.createConversation(record());
      const turn = await before.createTurn(conv.id);
      const item = await before.appendItem({
        conversationId: conv.id,
        turnId: turn.id,
        type: "message",
        role: "user",
        content: [{ type: "text", text: "preserved" }],
      });
      await before.recordModelUsage({
        conversationId: conv.id,
        turnId: turn.id,
        contextBuildId: null,
        provider: "fake",
        model: "fake-1",
        usage: { inputTokens: 8, outputTokens: 2, cachedReadTokens: 0 },
        cost: null,
      });
      await before.updateTurn(turn.id, "completed");
      before.close();
      const previous = new BetterSqlite3(path);
      downgradeToSchema11(previous);
      previous.exec(
        version === 3
          ? "DROP INDEX model_usage_agent; DROP INDEX model_usage_turn; DROP INDEX turns_terminal; ALTER TABLE model_usage DROP COLUMN purpose; ALTER TABLE model_usage DROP COLUMN request_duration_ms; ALTER TABLE model_usage DROP COLUMN provider_usage; ALTER TABLE model_usage DROP COLUMN cost_incomplete; ALTER TABLE model_usage DROP COLUMN input_tokens_are_context;"
          : version === 5
            ? "ALTER TABLE model_usage DROP COLUMN input_tokens_are_context;"
            : "SELECT 1;",
      );
      previous.exec(
        "DROP INDEX conversations_project_recent; DROP INDEX conversations_recent; DROP INDEX conversations_workspace_recent; ALTER TABLE conversations DROP COLUMN last_used_at; ALTER TABLE conversations DROP COLUMN title; ALTER TABLE conversations DROP COLUMN fork_origin; ALTER TABLE conversations DROP COLUMN original_workspace_root; DROP TABLE managed_worktrees;",
      );
      previous.pragma(`user_version = ${version}`);
      previous.close();
      const after = new SqliteStore(path);
      try {
        expect(await after.listOwnedItems(conv.id)).toMatchObject([
          { type: "message", role: "system" },
          { id: item.id },
        ]);
        expect((await after.getConversation(conv.id))?.title).toBeNull();
        await after.updateConversationTitle(conv.id, "Saved title", null);
        expect((await after.summarizeModelUsage(conv.id)).lastTurn).toMatchObject({
          turnId: turn.id,
          usage: { inputTokens: 8, outputTokens: 2 },
          agentOutputTokens: null,
          agentDurationMs: null,
        });
        expect((await after.listModelUsage(conv.id))[0]).not.toHaveProperty("requestDurationMs");
        expect((await after.listModelUsage(conv.id))[0]?.inputTokensAreContext ?? true).toBe(
          version >= 6,
        );
        expect((await after.listModelUsage(conv.id))[0]).toMatchObject({
          usage: { inputTokens: 8, outputTokens: 2, cachedReadTokens: 0 },
        });
      } finally {
        after.close();
      }
      const reopened = new SqliteStore(path);
      try {
        expect((await reopened.getConversation(conv.id))?.title).toBe("Saved title");
        expect(await reopened.listOwnedItems(conv.id)).toMatchObject([
          { type: "message", role: "system" },
          { id: item.id },
        ]);
      } finally {
        reopened.close();
      }
    },
  );
});
