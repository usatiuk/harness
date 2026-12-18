import type { Conversation } from "./conversation.ts";
import type { TurnId } from "./ids.ts";
import type { Item } from "./items.ts";
import type { ModelHistoryItem, ModelInvoker } from "./model.ts";
import type { PluginEvent } from "./events.ts";

/** Open request envelope; the request owner validates the payload for its `kind`. */
export interface InteractionRequest {
  kind: string;
  [key: string]: unknown;
}

/** Host-only lifetime options; never part of the interaction payload. */
export interface RequestOptions {
  timeoutMs?: number;
}

export class InteractionTimeoutError extends Error {
  constructor() {
    super("interaction timed out");
    this.name = "InteractionTimeoutError";
  }
}

/** The terminal request transport or the next inner request middleware. */
export type RequestHandler = (request: InteractionRequest) => Promise<unknown>;

/** Conversation-scoped capabilities common to every blocking host interaction. */
export interface RequestMiddlewareContext {
  conversation: Conversation;
  turnId: TurnId;
  signal: AbortSignal;
  /** Current agent-visible history and its underlying scoped window, including nested calls. */
  history(): Promise<{ items: readonly ModelHistoryItem[]; window: readonly Item[] }>;
  service(key: string): unknown;
  /** Emit ephemeral progress for this interaction; durable meaning belongs in the request owner. */
  emit(event: PluginEvent): void;
  models: ModelInvoker;
}

/**
 * Wraps a correlated host interaction. `next` may be skipped or called once; the
 * core rejects a second call so middleware cannot accidentally create two prompts.
 */
export interface RequestMiddleware {
  readonly id: string;
  wrap(
    request: InteractionRequest,
    ctx: RequestMiddlewareContext,
    next: RequestHandler,
  ): Promise<unknown>;
}
