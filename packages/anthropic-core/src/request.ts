import { getSystemMessage } from "@harness/protocol";
import { toolCallKey } from "@harness/protocol";
import type Anthropic from "@anthropic-ai/sdk";
import {
  textOf,
  type ContentBlock,
  type ModelRequest,
  type ProviderPayload,
  type ToolSchema,
} from "@harness/protocol";
import { readThinkingPayload, readBlockPayload, completedSearchFilter } from "./payload.ts";

type MessageParam = Anthropic.Messages.MessageParam;
type ContentBlockParam = Anthropic.Messages.ContentBlockParam;
type ToolUnion = Anthropic.Messages.ToolUnion;

const imageContent = (
  content: ContentBlock[],
): (Anthropic.Messages.TextBlockParam | Anthropic.Messages.ImageBlockParam)[] =>
  !content.some((block) => block.type === "image")
    ? [{ type: "text", text: textOf(content) }]
    : content.map((block) =>
        block.type === "text"
          ? { type: "text", text: block.text }
          : {
              type: "image",
              source: { type: "base64", media_type: block.mediaType, data: block.data },
            },
      );
const toolContent = (content: ContentBlock[]) =>
  content.some((block) => block.type === "image") ? imageContent(content) : textOf(content);

const EPHEMERAL: Anthropic.Messages.CacheControlEphemeral = { type: "ephemeral" };

/** Per-request knobs the provider resolves from the model + selection and the builder renders. */
export interface AnthropicRequestConfig {
  /** Required by the Messages API; the provider supplies a per-model default. */
  maxTokens: number;
  thinking?: Anthropic.Messages.ThinkingConfigParam;
  effort?: Anthropic.Messages.OutputConfig["effort"];
  /** Sampling knobs config-defined providers map from their presets. */
  temperature?: number;
  topP?: number;
  /** Freeform fields merged into the request body for backends that accept them. */
  extraBody?: Record<string, unknown>;
}

/** A reasoning item's payload → a thinking/redacted block, or `undefined` when it can't replay. */
function thinkingBlock(
  provider: string,
  model: string,
  payload?: ProviderPayload,
): ContentBlockParam | undefined {
  // Replayable only with our own opaque blob (signature-validated). A mismatched/absent payload
  // is dropped — exactly Anthropic's "a different model drops thinking" behavior.
  const stored = readThinkingPayload(payload, provider, model);
  if (!stored) return undefined;
  return stored.kind === "thinking"
    ? { type: "thinking", thinking: stored.thinking, signature: stored.signature }
    : { type: "redacted_thinking", data: stored.data };
}

/**
 * Maps the log's items onto Anthropic messages. Consecutive items of one side merge into a single
 * message: assistant-side items (reasoning, assistant text, tool calls) into one assistant message
 * in their original emission order; user-side
 * items (user/system messages, tool results, compaction, context) into one user message — so a
 * parallel tool turn's results share one message, and there's no developer/system role on the wire.
 */
function toMessages(request: ModelRequest, provider: string, markerLimit: number): MessageParam[] {
  const model = request.modelConfig.model;
  const messages: MessageParam[] = [];
  const marked: (Anthropic.Messages.TextBlockParam | Anthropic.Messages.ImageBlockParam)[] = [];
  let assistant: ContentBlockParam[] = [];
  let user: ContentBlockParam[] = [];
  const rawCallIds = new Set(
    request.items.flatMap(({ item }) =>
      item.type === "tool_call" && typeof item.args === "string" ? [toolCallKey(item)] : [],
    ),
  );

  const flushAssistant = (): void => {
    // A rewind may select a call's item without its later result. Never send
    // unmatched server work back to the provider as resumable history.
    assistant = assistant.filter(completedSearchFilter(assistant));
    // A lone thinking block (no text or tool_use to attach to) can't replay — Anthropic rejects it.
    if (
      assistant.some((block) => block.type !== "thinking" && block.type !== "redacted_thinking")
    ) {
      messages.push({ role: "assistant", content: assistant });
    }
    assistant = [];
  };
  const flushUser = (): void => {
    if (user.length > 0) {
      // Native results must precede historical custom results and any other user content.
      messages.push({
        role: "user",
        content: [
          ...user.filter((block) => block.type === "tool_result"),
          ...user.filter((block) => block.type !== "tool_result"),
        ],
      });
    }
    user = [];
  };

  const opening = getSystemMessage(request.items);
  for (const { item, payload, cacheBreakpoint } of request.items) {
    if (item === opening) continue;
    const native = readBlockPayload(payload, provider, model);
    if (
      native &&
      (item.type === "reasoning" ||
        (item.type === "message" && item.role === "assistant") ||
        item.type === "tool_call")
    ) {
      flushUser();
      const rawCall = item.type === "tool_call" && rawCallIds.has(toolCallKey(item));
      assistant.push(
        ...native.filter(
          (block) => !rawCall || block.type !== "tool_use" || block.id !== item.callId,
        ),
      );
      if (!rawCall) continue;
    }
    switch (item.type) {
      case "reasoning": {
        flushUser();
        const block = thinkingBlock(provider, model, payload);
        if (block) assistant.push(block);
        break;
      }
      case "message": {
        let last:
          Anthropic.Messages.TextBlockParam | Anthropic.Messages.ImageBlockParam | undefined;
        if (item.role === "assistant") {
          flushUser();
          const t = textOf(item.content);
          if (t) {
            last = { type: "text", text: t };
            assistant.push(last);
          }
        } else {
          flushAssistant();
          const blocks = imageContent(item.content);
          user.push(...blocks);
          last = blocks.findLast((block) => block.type === "image" || block.text.length > 0);
        }
        if (cacheBreakpoint && last) marked.push(last);
        break;
      }
      case "tool_call":
        flushUser();
        assistant.push(
          rawCallIds.has(toolCallKey(item))
            ? { type: "text", text: `Tool ${item.name}: ${String(item.args)}` }
            : { type: "tool_use", id: item.callId, name: item.name, input: item.args },
        );
        break;
      case "tool_result":
        flushAssistant();
        if (rawCallIds.has(toolCallKey(item))) user.push(...imageContent(item.content));
        else
          user.push({
            type: "tool_result",
            tool_use_id: item.callId,
            content: toolContent(item.content),
            ...(item.status === "error" ? { is_error: true } : {}),
          });
        break;
      case "compaction":
      case "context":
        flushAssistant();
        user.push({ type: "text", text: textOf(item.content) });
        break;
    }
  }
  flushAssistant();
  flushUser();
  if (marked.length) {
    for (const block of marked.slice(-markerLimit)) block.cache_control = EPHEMERAL;
  } else if (!request.cacheMode) markLastCacheable(messages);
  return messages;
}

/**
 * Anthropic narrows JSON Schema for custom tools by requiring an explicit top-level object type.
 * Validate that the provider-neutral schema fits that contract; schema generation remains Zod's
 * responsibility rather than being repaired while rendering the request.
 */
function isInputSchema(
  parameters: Record<string, unknown>,
): parameters is Anthropic.Messages.Tool.InputSchema {
  return parameters.type === "object";
}

function toInputSchema(
  parameters: Record<string, unknown>,
  toolName: string,
): Anthropic.Messages.Tool.InputSchema {
  if (!isInputSchema(parameters)) {
    throw new Error(
      `anthropic function tool '${toolName}' requires a top-level object input schema`,
    );
  }
  for (const keyword of ["oneOf", "allOf", "anyOf"] as const) {
    if (parameters[keyword] !== undefined) {
      throw new Error(
        `anthropic function tool '${toolName}' does not support top-level ${keyword}`,
      );
    }
  }
  return parameters;
}

/** A Harness tool schema → an Anthropic tool. */
function toTool(schema: ToolSchema): ToolUnion {
  if (schema.kind === "function") {
    return {
      name: schema.name,
      description: schema.description,
      input_schema: toInputSchema(schema.parameters, schema.name),
    };
  }
  // Anthropic accepts function schemas; routing a freeform tool here is a wiring bug.
  throw new Error(`anthropic cannot render custom tool: ${schema.name}`);
}

/** Marks the last cacheable block (text/tool_use/tool_result) as an ephemeral cache breakpoint. */
function markLastCacheable(messages: MessageParam[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]!.content;
    if (typeof content === "string") continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j]!;
      if (
        (block.type === "text" && block.text) ||
        block.type === "tool_use" ||
        block.type === "tool_result"
      ) {
        block.cache_control = EPHEMERAL;
        return;
      }
    }
  }
}

/** Maps a harness `ModelRequest` onto native Messages streaming params. */
export function buildMessages(
  request: ModelRequest,
  config: AnthropicRequestConfig,
  provider: string,
): Anthropic.Messages.MessageCreateParamsStreaming {
  // System and tools form the static, cache-stable prefix; one breakpoint on the last system
  // block caches both (tools render before system in Anthropic's cache hierarchy).
  const instructions = textOf(getSystemMessage(request.items)?.content ?? []);
  const system: Anthropic.Messages.TextBlockParam[] | undefined = instructions
    ? [{ type: "text", text: instructions, cache_control: EPHEMERAL }]
    : undefined;
  const automatic = request.cacheMode === "implicit" || config.extraBody?.cache_control;
  const messages = toMessages(request, provider, 4 - (system ? 1 : 0) - (automatic ? 1 : 0));

  const tools = request.tools?.map(toTool) ?? [];
  if (
    request.providerOptions &&
    typeof request.providerOptions === "object" &&
    !Array.isArray(request.providerOptions) &&
    request.providerOptions.webSearch === true
  )
    tools.push({ type: "web_search_20250305", name: "web_search" });

  return {
    model: request.modelConfig.model,
    max_tokens: config.maxTokens,
    messages,
    stream: true,
    ...(request.cacheMode === "implicit" ? { cache_control: EPHEMERAL } : {}),
    ...(system ? { system } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(request.toolChoice ? { tool_choice: { type: request.toolChoice } } : {}),
    ...(config.thinking ? { thinking: config.thinking } : {}),
    ...(config.effort ? { output_config: { effort: config.effort } } : {}),
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...(config.topP !== undefined ? { top_p: config.topP } : {}),
    ...(config.extraBody ? config.extraBody : {}),
  };
}
