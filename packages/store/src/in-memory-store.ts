import {
  QuestionInputError,
  MAX_PENDING_QUESTIONS,
  validateQuestionResponse,
  type QuestionRequest,
  type QuestionResponse,
  type StoredQuestion,
} from "@harness/protocol";
import { conversationProjectRoot } from "@harness/protocol";
import type {
  ManagedWorktree,
  Clock,
  ConversationPageCursor,
  ConversationListOptions,
  ConversationProject,
  ConversationProjectCursor,
  ContextBuild,
  ConversationId,
  ConversationOverrides,
  ConversationRecord,
  IdGenerator,
  ChildOwnership,
  Item,
  ItemAppend,
  ItemId,
  ModelUsage,
  ModelUsageSummary,
  NewContextBuild,
  NewConversationRecord,
  NewItem,
  NewModelUsage,
  OutputRef,
  ProviderPayload,
  Store,
  ByteRange,
  SeqRange,
  Turn,
  TurnId,
  TurnStatus,
} from "@harness/protocol";
import { summarizeUsageRows, summarizeTurnUsage } from "@harness/protocol";
import { systemClock, uuidIdGenerator } from "./defaults.ts";
import { prepareItemBatch } from "./append.ts";

const pluginStateKey = (plugin: string, conversationId: ConversationId, key: string): string =>
  `${plugin} ${conversationId} ${key}`;

/** Reference, non-durable Store. The contract suite (testkit) holds the spec. */
export class InMemoryStore implements Store {
  readonly #questions = new Map<string, StoredQuestion>();
  readonly #pendingQuestions = new Map<ConversationId, Map<string, StoredQuestion>>();
  readonly #worktrees = new Map<string, ManagedWorktree>();
  readonly #conversations = new Map<ConversationId, ConversationRecord>();
  readonly #children = new Map<ConversationId, Set<ConversationId>>();
  readonly #items = new Map<ConversationId, Item[]>();
  readonly #byId = new Map<ItemId, Item>();
  readonly #turns = new Map<TurnId, Turn>();
  readonly #payloads = new Map<ItemId, ProviderPayload>();
  readonly #pluginState = new Map<string, unknown>();
  readonly #pluginScopes = new Map<string, string>();
  readonly #blobs = new Map<string, Uint8Array>();
  readonly #contextBuilds: ContextBuild[] = [];
  readonly #modelUsage: ModelUsage[] = [];
  #counter = 0;

  constructor(
    private readonly ids: IdGenerator = uuidIdGenerator,
    private readonly clock: Clock = systemClock,
  ) {}

  async createQuestion(request: QuestionRequest): Promise<QuestionRequest> {
    if (!this.#conversations.has(request.conversationId)) throw new Error("Unknown conversation");
    let pending = this.#pendingQuestions.get(request.conversationId);
    if (!pending)
      this.#pendingQuestions.set(
        request.conversationId,
        (pending = new Map<string, StoredQuestion>()),
      );
    if (pending.size >= MAX_PENDING_QUESTIONS)
      throw new QuestionInputError("Too many pending question requests");
    if (this.#questions.has(request.id)) throw new Error("Duplicate question request ID");
    const record = { request: structuredClone(request), deliveryPending: false };
    this.#questions.set(request.id, record);
    pending.set(request.id, record);
    return structuredClone(record.request);
  }
  async listPendingQuestions(conversationId: ConversationId): Promise<StoredQuestion[]> {
    return structuredClone([...(this.#pendingQuestions.get(conversationId)?.values() ?? [])]);
  }
  async resolveQuestion(
    conversationId: ConversationId,
    id: string,
    response: QuestionResponse,
  ): Promise<{ request: QuestionRequest; changed: boolean }> {
    const record = this.#questions.get(id);
    if (!record || record.request.conversationId !== conversationId)
      throw new QuestionInputError("Unknown question request");
    if (record.request.response)
      return { request: structuredClone(record.request), changed: false };
    validateQuestionResponse(record.request, response);
    record.request.response = structuredClone(response);
    record.deliveryPending = true;
    this.recordUserInput(conversationId);
    return { request: structuredClone(record.request), changed: true };
  }
  async appendQuestionResponse(id: string, input: NewItem): Promise<Item | undefined> {
    const record = this.#questions.get(id);
    if (!record || record.request.conversationId !== input.conversationId)
      throw new Error("Unknown question request");
    if (!record.deliveryPending) return undefined;
    const item = this.#appendItem(input);
    record.deliveryPending = false;
    this.#pendingQuestions.get(input.conversationId)?.delete(id);
    return item;
  }

  async putManagedWorktree(worktree: ManagedWorktree): Promise<void> {
    this.#worktrees.set(worktree.path, { ...worktree });
  }
  async getManagedWorktree(path: string): Promise<ManagedWorktree | undefined> {
    return this.#worktrees.get(path);
  }
  async listManagedWorktrees(limit: number, before?: string): Promise<ManagedWorktree[]> {
    return [...this.#worktrees.values()]
      .filter((tree) => !before || tree.path > before)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, limit);
  }
  async deleteManagedWorktree(path: string): Promise<void> {
    this.#worktrees.delete(path);
  }

  closeThread(id: ConversationId): ConversationId[] {
    const branch = [id];
    for (const member of branch) {
      const record = this.#conversations.get(member);
      if (!record) throw new Error(`unknown conversation: ${member}`);
      this.#conversations.set(member, { ...record, closed: true });
      for (const child of this.#children.get(member) ?? []) branch.push(child);
    }
    return branch;
  }

  async createConversation(input: NewConversationRecord): Promise<ConversationRecord> {
    const createdAt = this.clock.now();
    const record: ConversationRecord = {
      id: this.ids.conversationId(),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      workspaceRoot: input.workspaceRoot,
      ...(input.originalWorkspaceRoot
        ? { originalWorkspaceRoot: input.originalWorkspaceRoot }
        : {}),
      overrides: input.overrides,
      head: input.initialHead ?? null,
      title: null,
      createdAt,
      lastUsedAt: createdAt,
    };
    if (input.parentId) {
      const parent = this.#conversations.get(input.parentId);
      if (!parent || parent.closed)
        throw new Error("Cannot create a child of an absent or closed thread");
      if (record.head !== null && !this.#byId.has(record.head))
        throw new Error(`unknown initial head: ${record.head}`);
      if (input.childState) {
        const { plugin, key, value, parentIndexKey } = input.childState;
        const index = pluginStateKey(plugin, parent.id, parentIndexKey);
        if (this.#pluginState.has(index)) throw new Error("Parent plugin index already exists");
        const mark = pluginStateKey(plugin, record.id, key);
        const stored: unknown = JSON.parse(JSON.stringify(value));
        this.#pluginState.set(mark, stored);
        this.#pluginScopes.set(mark, parent.id);
        this.#pluginState.set(index, record.id);
      }
      const children = this.#children.get(parent.id) ?? new Set<ConversationId>();
      children.add(record.id);
      this.#children.set(parent.id, children);
    }
    this.#conversations.set(record.id, record);
    this.#items.set(record.id, []);
    return record;
  }

  async forkConversation(
    sourceId: ConversationId,
    userMessageId: ItemId,
    overrides: ConversationOverrides,
  ): Promise<ConversationRecord> {
    const source = this.#conversations.get(sourceId);
    if (!source) throw new Error(`unknown conversation: ${sourceId}`);
    const user = this.#byId.get(userMessageId);
    if (user?.type !== "message" || user.role !== "user")
      throw new Error("fork target must be a user message");
    const createdAt = this.clock.now();
    const record: ConversationRecord = {
      id: this.ids.conversationId(),
      workspaceRoot: source.workspaceRoot,
      ...(source.originalWorkspaceRoot
        ? { originalWorkspaceRoot: source.originalWorkspaceRoot }
        : {}),
      overrides,
      head: user.group ? this.#byId.get(user.group.first)!.parent : user.parent,
      title: source.title,
      createdAt,
      lastUsedAt: createdAt,
      fork: { conversationId: sourceId, userMessageId },
    };
    this.#conversations.set(record.id, record);
    this.#items.set(record.id, []);
    return record;
  }

  async updateConversationTitle(
    id: ConversationId,
    title: string,
    expected: string | null,
  ): Promise<boolean> {
    const record = this.#conversations.get(id);
    if (!record) throw new Error(`unknown conversation: ${id}`);
    if (record.title !== expected) return false;
    this.#conversations.set(id, { ...record, title });
    return true;
  }

  async updateConversationWorkspace(
    id: ConversationId,
    workspaceRoot: string,
  ): Promise<ConversationRecord> {
    const record = this.#conversations.get(id);
    if (!record) throw new Error(`unknown conversation: ${id}`);
    if (!record.workspaceRoot) throw new Error("Projectless conversations cannot switch worktrees");
    const updated = {
      ...record,
      workspaceRoot,
      originalWorkspaceRoot: record.originalWorkspaceRoot ?? record.workspaceRoot,
    };
    this.#conversations.set(id, updated);
    return updated;
  }

  async getConversation(id: ConversationId): Promise<ConversationRecord | undefined> {
    return this.#conversations.get(id);
  }

  snapshotConversations(ids: readonly ConversationId[]): Map<ConversationId, ConversationRecord> {
    const records = new Map<ConversationId, ConversationRecord>();
    for (const id of ids) {
      const record = this.#conversations.get(id);
      if (record) records.set(id, record);
    }
    return records;
  }

  async deleteConversationIfEmpty(id: ConversationId, owner?: ChildOwnership): Promise<void> {
    const conversation = this.#conversations.get(id);
    if (
      !conversation ||
      conversation.parentId !== owner?.parentId ||
      conversation.closed ||
      this.#children.get(id)?.size ||
      conversation.head !== (owner?.initialHead ?? null) ||
      this.#items.get(id)?.length
    )
      return;
    for (const turn of this.#turns.values()) {
      if (turn.conversationId === id) return;
    }
    if (conversation.parentId) {
      this.#children.get(conversation.parentId)?.delete(id);
      if (owner?.childState) {
        const { plugin, key, parentIndexKey } = owner.childState;
        const mark = pluginStateKey(plugin, id, key);
        this.#pluginState.delete(mark);
        this.#pluginScopes.delete(mark);
        const index = pluginStateKey(plugin, conversation.parentId, parentIndexKey);
        if (this.#pluginState.get(index) === id) this.#pluginState.delete(index);
      }
    }
    this.#children.delete(id);
    this.#conversations.delete(id);
    this.#items.delete(id);
  }

  async updateConversationOverrides(
    id: ConversationId,
    patch: ConversationOverrides,
  ): Promise<void> {
    const record = this.#conversations.get(id);
    if (!record) {
      throw new Error(`unknown conversation: ${id}`);
    }
    this.#conversations.set(id, { ...record, overrides: { ...record.overrides, ...patch } });
  }

  async listConversations(): Promise<ConversationRecord[]> {
    return this.#sortedConversations();
  }

  async listConversationPage(
    limit: number,
    before?: ConversationPageCursor,
    options: ConversationListOptions = {},
  ): Promise<ConversationRecord[]> {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
    const recent = options.order === "lastUsed";
    if (before && recent !== "lastUsedAt" in before) throw new Error("cursor order mismatch");
    const value = (record: ConversationRecord) => (recent ? record.lastUsedAt : record.createdAt);
    const cutoff = before
      ? "lastUsedAt" in before
        ? before.lastUsedAt
        : before.createdAt
      : undefined;
    return [...this.#conversations.values()]
      .filter(
        (record) =>
          (options.workspaceRoot === undefined || record.workspaceRoot === options.workspaceRoot) &&
          (options.projectRoot === undefined ||
            conversationProjectRoot(record) === options.projectRoot) &&
          (!options.includedState ||
            this.#pluginScopes.get(
              pluginStateKey(options.includedState.plugin, record.id, options.includedState.key),
            ) === options.includedState.scope) &&
          (!options.excludedState ||
            !this.#pluginState.has(
              pluginStateKey(options.excludedState.plugin, record.id, options.excludedState.key),
            )) &&
          (before === undefined ||
            value(record) < cutoff! ||
            (value(record) === cutoff && record.id < before.id)),
      )
      .sort((a, b) => value(b) - value(a) || b.id.localeCompare(a.id))
      .slice(0, limit);
  }

  recordUserInput(id: ConversationId): number {
    const record = this.#conversations.get(id);
    if (!record) throw new Error(`unknown conversation: ${id}`);
    const lastUsedAt = this.clock.now();
    this.#conversations.set(id, { ...record, lastUsedAt });
    return lastUsedAt;
  }

  async listConversationProjects(
    limit: number,
    before?: ConversationProjectCursor,
    excludedState?: { plugin: string; key: string },
  ): Promise<ConversationProject[]> {
    const groups = new Map<string, number>();
    for (const record of this.#conversations.values()) {
      if (
        record.workspaceRoot === null ||
        (excludedState &&
          this.#pluginState.has(pluginStateKey(excludedState.plugin, record.id, excludedState.key)))
      )
        continue;
      const root = conversationProjectRoot(record)!;
      groups.set(root, Math.max(groups.get(root) ?? -Infinity, record.lastUsedAt));
    }
    return [...groups]
      .map(([workspaceRoot, lastUsedAt]) => ({ workspaceRoot, lastUsedAt }))
      .filter(
        (project) =>
          !before ||
          project.lastUsedAt < before.lastUsedAt ||
          (project.lastUsedAt === before.lastUsedAt &&
            Buffer.compare(Buffer.from(project.workspaceRoot), Buffer.from(before.workspaceRoot)) <
              0),
      )
      .sort(
        (a, b) =>
          b.lastUsedAt - a.lastUsedAt ||
          Buffer.compare(Buffer.from(b.workspaceRoot), Buffer.from(a.workspaceRoot)),
      )
      .slice(0, limit);
  }

  async appendItem(input: NewItem): Promise<Item> {
    return this.#appendItem(input);
  }
  #appendItem(input: NewItem): Item {
    return this.#appendBatch([input])[0]!;
  }
  async appendItems(inputs: readonly ItemAppend[]): Promise<Item[]> {
    return this.#appendBatch(inputs);
  }
  #appendBatch(inputs: readonly ItemAppend[]): Item[] {
    const batch = prepareItemBatch(inputs, this.ids);
    if (!batch.length) return [];
    const conversationId = batch[0]!.conversationId;
    const conversation = this.#conversations.get(conversationId);
    const log = this.#items.get(conversationId);
    if (!conversation || !log) throw new Error(`unknown conversation: ${conversationId}`);
    let parent = conversation.head;
    let seq = Math.max(log.at(-1)?.seq ?? -1, parent ? this.#byId.get(parent)!.seq : -1);
    const items: Item[] = [];
    for (const input of batch) {
      items.push({
        ...input,
        seq: ++seq,
        parent,
        createdAt: this.clock.now(),
      });
      parent = input.id;
    }
    for (const item of items) {
      log.push(item);
      this.#byId.set(item.id, item);
    }
    this.#conversations.set(conversationId, { ...conversation, head: parent });
    return items;
  }

  async listOwnedItems(conversationId: ConversationId, range?: SeqRange): Promise<Item[]> {
    const log = this.#items.get(conversationId) ?? [];
    const from = range?.fromSeq ?? 0;
    const to = range?.toSeq ?? Number.POSITIVE_INFINITY;
    return log.filter((i) => i.seq >= from && i.seq <= to);
  }

  async setHead(conversationId: ConversationId, itemId: ItemId): Promise<ItemId> {
    const conversation = this.#conversations.get(conversationId);
    if (!conversation) {
      throw new Error(`unknown conversation: ${conversationId}`);
    }
    const item = this.#byId.get(itemId);
    if (!item) {
      throw new Error(`unknown item: ${itemId}`);
    }
    const head = item.group?.last ?? item.id;
    this.#conversations.set(conversationId, { ...conversation, head });
    return head;
  }

  async listActiveItems(conversationId: ConversationId): Promise<Item[]> {
    const conversation = this.#conversations.get(conversationId);
    const chain: Item[] = [];
    for (let id = conversation?.head ?? null; id !== null;) {
      const item = this.#byId.get(id);
      if (!item) throw new Error(`missing history item: ${id}`);
      chain.push(item);
      id = item.parent;
    }
    return chain.reverse();
  }

  async getItem(itemId: ItemId): Promise<Item | undefined> {
    return this.#byId.get(itemId);
  }

  async listItemAncestors(start: ItemId | null, limit: number): Promise<Item[]> {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
    const page: Item[] = [];
    for (let id = start; id !== null && page.length < limit;) {
      const item = this.#byId.get(id);
      if (!item) throw new Error(`unknown item: ${id}`);
      page.push(item);
      id = item.parent;
    }
    return page;
  }

  async createTurn(conversationId: ConversationId): Promise<Turn> {
    if (this.#activeTurn(conversationId)) {
      throw new Error(`conversation ${conversationId} already has a running turn`);
    }
    const turn: Turn = {
      id: this.ids.turnId(),
      conversationId,
      status: "running",
      createdAt: this.clock.now(),
    };
    this.#turns.set(turn.id, turn);
    return turn;
  }

  async updateTurn(id: TurnId, status: TurnStatus): Promise<Turn> {
    const turn = this.#turns.get(id);
    if (!turn) {
      throw new Error(`unknown turn: ${id}`);
    }
    const updated: Turn = { ...turn, status };
    this.#turns.set(updated.id, updated);
    return updated;
  }

  async getActiveTurn(conversationId: ConversationId): Promise<Turn | undefined> {
    return this.#activeTurn(conversationId);
  }

  async getLatestTurn(conversationId: ConversationId): Promise<Turn | undefined> {
    return [...this.#turns.values()]
      .filter((turn) => turn.conversationId === conversationId)
      .at(-1);
  }

  async recordContextBuild(input: NewContextBuild): Promise<ContextBuild> {
    const build: ContextBuild = {
      ...input,
      id: `cb-${++this.#counter}`,
      createdAt: this.clock.now(),
    };
    this.#contextBuilds.push(build);
    return build;
  }

  async getContextBuild(id: string): Promise<ContextBuild | undefined> {
    return this.#contextBuilds.find((build) => build.id === id);
  }

  async recordModelUsage(input: NewModelUsage): Promise<ModelUsage> {
    const record: ModelUsage = {
      ...input,
      id: `mu-${++this.#counter}`,
      createdAt: this.clock.now(),
    };
    this.#modelUsage.push(record);
    return record;
  }

  async listModelUsage(conversationId: ConversationId): Promise<ModelUsage[]> {
    return this.#modelUsage.filter((u) => u.conversationId === conversationId);
  }

  async summarizeModelUsage(conversationId: ConversationId): Promise<ModelUsageSummary> {
    const summary = summarizeUsageRows(
      this.#modelUsage.filter((row) => row.conversationId === conversationId),
    );
    const terminal = [...this.#turns.values()].findLast(
      (turn) => turn.conversationId === conversationId && turn.status !== "running",
    );
    return {
      ...summary,
      ...(terminal
        ? {
            lastTurn: summarizeTurnUsage(
              terminal,
              this.#modelUsage.filter((row) => row.turnId === terminal.id),
            ),
          }
        : {}),
    };
  }

  async putProviderPayload(payload: ProviderPayload): Promise<void> {
    this.#payloads.set(payload.itemId, payload);
  }

  async getProviderPayloads(itemIds: ItemId[]): Promise<ProviderPayload[]> {
    const out: ProviderPayload[] = [];
    for (const id of itemIds) {
      const payload = this.#payloads.get(id);
      if (payload) out.push(payload);
    }
    return out;
  }

  async putPluginState(
    plugin: string,
    conversationId: ConversationId,
    key: string,
    value: unknown,
    scope?: string,
  ): Promise<void> {
    if (scope !== undefined)
      this.#pluginScopes.set(pluginStateKey(plugin, conversationId, key), scope);
    this.#pluginState.set(pluginStateKey(plugin, conversationId, key), value);
  }

  async getPluginState(
    plugin: string,
    conversationId: ConversationId,
    key: string,
  ): Promise<unknown> {
    return this.#pluginState.get(pluginStateKey(plugin, conversationId, key));
  }

  async getPluginStateSize(plugin: string): Promise<number> {
    const prefix = `${plugin} `;
    let bytes = 0;
    for (const [key, value] of this.#pluginState) {
      if (key.startsWith(prefix)) bytes += Buffer.byteLength(JSON.stringify(value), "utf8");
    }
    return bytes;
  }

  async deletePluginState(plugin: string): Promise<void> {
    const prefix = `${plugin} `;
    for (const key of this.#pluginState.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.#pluginState.delete(key);
      this.#pluginScopes.delete(key);
    }
  }

  async putBlob(bytes: Uint8Array): Promise<OutputRef> {
    const id = `blob-${++this.#counter}`;
    this.#blobs.set(id, bytes.slice());
    return {
      id,
      bytes: bytes.byteLength,
      contentType: "application/octet-stream",
    };
  }

  async getBlob(ref: OutputRef, range?: ByteRange): Promise<Uint8Array> {
    const bytes = this.#blobs.get(ref.id);
    if (!bytes) {
      throw new Error(`unknown blob: ${ref.id}`);
    }
    if (!range) return bytes.slice();
    return bytes.slice(range.offset, range.offset + range.length);
  }

  #activeTurn(conversationId: ConversationId): Turn | undefined {
    for (const turn of this.#turns.values()) {
      if (turn.conversationId === conversationId && turn.status === "running") {
        return turn;
      }
    }
    return undefined;
  }

  #sortedConversations(): ConversationRecord[] {
    return [...this.#conversations.values()].sort(
      (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
  }
}
