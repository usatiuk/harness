import type { ZodType } from "zod";
import type {
  ModelCapabilities,
  ModelIdentity,
  ModelMiddleware,
  ModelProvider,
  ModelInvoker,
} from "./model.ts";
import type { JsonValue } from "./rpc.ts";
import type { ToolCall, Tool, ToolMiddleware, ToolContractResolver } from "./tools.ts";
import type { ContentBlock } from "./content.ts";
import type { Conversation } from "./conversation.ts";
import type { ConversationId, TurnId } from "./ids.ts";
import type { DeliveryInput } from "./delivery.ts";
import type { Item } from "./items.ts";
import type { HarnessEvent, PluginEvent } from "./events.ts";
import type { CompactionStrategy } from "./policies.ts";
import type { RequestMiddleware } from "./requests.ts";
import type { ProviderTypeContributions } from "./provider-instance.ts";

/** Capabilities for a plugin reacting to a persisted delivery. Background work belongs
 * to its service: supply its cancellation signal and drain it in dispose. */
export interface ConversationInputContext {
  conversation: Conversation;
  rootConversationId: ConversationId;
  input: DeliveryInput;
  item: Item;
  signal: AbortSignal;
  model(signal: AbortSignal): ModelInvoker;
  updateTitle(title: string, expected: string | null): Promise<void>;
}

/**
 * Builds a per-conversation service a plugin hangs off `ctx.service(key)` — the single
 * mechanism for per-conversation plugin substrate (the execution backend is one, keyed
 * `"execution"`). The kernel calls `for`, caches the result for the loaded runtime, and
 * never inspects it; tools narrow the opaque value with a typed accessor. A provider that owns
 * live resources may dispose its value when that conversation tree is deactivated.
 */
export interface ServiceProvider {
  /** Workspace services are replaced when a conversation switches its execution directory. */
  readonly scope?: "workspace";
  readonly key: string;
  for(conversation: Conversation): unknown;
  /** Opt into warming the service on open and before publishing a workspace replacement. */
  prepare?(
    service: unknown,
    signal: AbortSignal,
    emit: (event: PluginEvent) => void,
  ): void | Promise<void>;
  /** Runs after an input is persisted, before agent work resumes. */
  onInput?(service: unknown, context: ConversationInputContext): void | Promise<void>;
  /** Prompt cancellation of service-owned work; dispose still owns drainage. */
  cancel?(service: unknown): void;
  /**
   * Optional graceful-close policy check after the root scope has stopped admitting new work.
   * The service must not independently start work after this point. This does not authorize
   * disposal; `dispose` must still safely own all resource cleanup.
   */
  blocksDeactivation?(service: unknown): boolean;
  dispose?(service: unknown): void | Promise<void>;
}

/** Read-only event subscriber. The only fan-out; must never mutate state. */
export interface Observer {
  onEvent(event: HarnessEvent): void;
}

export interface PluginPolicies {
  compaction?: CompactionStrategy;
  /** Replaces default truncation at this plugin's position in the middleware chain. */
  output?: ToolMiddleware;
}

/** Per-conversation context supplied when a plugin resolves its turn-local tool roster. */
export interface ToolContributionContext {
  service(key: string): unknown;
}

/**
 * The single extension surface. A plugin contributes typed capabilities; it never
 * touches control flow.
 */
export type PluginContextItem =
  // Supplying data couples the notice to its namespaced plugin_data record for branch selection.
  // Set inherit to false for agent-local facts. Their paired data follows the same scope.
  | { type: "context"; key: string; content: ContentBlock[]; data?: JsonValue; inherit?: boolean }
  | { type: "plugin_data"; data: JsonValue };

export interface ConversationContext {
  service(key: string): unknown;
  active(): Promise<readonly Item[]>;
}

/** One acquired turn. */
export interface TurnStartContext {
  conversation: Conversation;
  turnId: TurnId;
}

export type ContextBoundary =
  | { type: "window" | "turn" | "workspace" }
  | { type: "tools"; calls: readonly ToolCall[] }
  /** Sample a candidate agent request before retries. If notices trigger a fold, the fresh
   * window is sampled instead; only contributions to the selected window are persisted. */
  | ({ type: "agentRequest" } & AgentRequestContext);

export interface AgentRequestContext {
  readonly conversationId: ConversationId;
  /** Scoped names callable directly or through code discovery on this request. */
  readonly toolNames: readonly string[];
  model: ModelIdentity;
  /** Pre-contribution compaction decision; omitted if no threshold, or already at it. */
  capacity?: import("./usage.ts").CompactionCapacity;
}

export interface Plugin extends ProviderTypeContributions {
  /** Attach turn-owned resources before the turn starts producing work. */
  onTurnStart?(ctx: TurnStartContext): void | Promise<void>;
  contextItems?(ctx: ConversationContext, boundary: ContextBoundary): Promise<PluginContextItem[]>;
  onCompact?(ctx: ConversationContext): Promise<JsonValue[]>;
  readonly id: string;
  providers?(): ModelProvider[];
  tools?(caps: ModelCapabilities, ctx: ToolContributionContext): Tool[];
  /** Resolve callable documentation for direct declarations and code discovery alike. */
  toolContracts?(): ToolContractResolver[];
  /** Wraps tool execution, outermost first. Absence of any gate = allow. */
  toolMiddleware?(): ToolMiddleware[];
  /** Wraps each model step, outermost first (retry / cache / model-fallback). */
  modelMiddleware?(): ModelMiddleware[];
  /** Wraps blocking host interactions, outermost first; the UI request is terminal. */
  requestMiddleware?(): RequestMiddleware[];
  /** Per-conversation services hung off `ctx.service(key)`; keys must be unique host-wide. */
  services?(): ServiceProvider[];
  policies?(): PluginPolicies;
  observers?(): Observer[];
}

/**
 * Reads a plugin's resolved per-conversation config slice (already validated +
 * defaulted at creation). Handed to a `PluginDefinition` at construction so config
 * reaches the plugin without widening `ToolContext`.
 */
export interface ConfigReader {
  get<C = unknown>(pluginId: string, conversationId: ConversationId): Promise<C>;
}

/**
 * A config-owning plugin: declares its `plugins.<id>` schema (validated centrally,
 * unknown keys rejected) and is built from a `ConfigReader`. Plugins needing no
 * config are plain `Plugin`s.
 */
export interface PluginDefinition extends ProviderTypeContributions {
  readonly id: string;
  readonly configSchema: ZodType;
  /** Host startup configuration cannot be supplied by projects/profiles/conversations. */
  readonly configScope?: "global";
  /** Copy this plugin's effective parent slice into a child's durable overrides. */
  readonly inheritConfig?: boolean;
  create(reader: ConfigReader): Plugin;
}

/** A host accepts either: a plain `Plugin`, or a config-owning `PluginDefinition`. */
export type PluginEntry = Plugin | PluginDefinition;

export const isPluginDefinition = (entry: PluginEntry): entry is PluginDefinition =>
  "create" in entry;
