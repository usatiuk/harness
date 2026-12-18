import type { HarnessService } from "./service.ts";
import type {
  Conversation,
  Item,
  ModelInfo,
  ModelPricing,
  ModelUsageSummary,
  Usage,
  WireConversation,
  WireConversationConfig,
  WireItem,
  WireModelInfo,
  WireUsageSummary,
  ConversationPageCursor,
  ConversationListOptions,
} from "@harness/protocol";
import {
  jsonValueSchema,
  wireConversationSchema,
  wireItemSchema,
  withoutHistoryMetadata,
  wireModelInfoSchema,
  wireUsageSummarySchema,
} from "@harness/protocol";

export const projectUsage = (usage: Usage) => ({
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  cachedReadTokens: usage.cachedReadTokens,
  cacheWriteTokens:
    usage.cacheWriteTokens === undefined
      ? null
      : Object.fromEntries(
          Object.entries(usage.cacheWriteTokens).map(([ttl, count]) => [String(ttl), count]),
        ),
});

export const projectUsageSummary = (summary: ModelUsageSummary): WireUsageSummary =>
  wireUsageSummarySchema.parse({
    usage: projectUsage(summary.usage),
    incomplete: summary.incomplete,
    cost: summary.cost,
    costIncomplete: summary.costIncomplete ?? false,
    lastInputTokens: summary.lastInputTokens ?? null,
    ...(summary.contextMeasurements ? { contextMeasurements: summary.contextMeasurements } : {}),
    ...(summary.cacheRead ? { cacheRead: summary.cacheRead } : {}),
    agentContext: summary.agentContext
      ? {
          ...summary.agentContext,
          usage: summary.agentContext.usage ? projectUsage(summary.agentContext.usage) : null,
          ...(summary.agentContext.lastRequest
            ? {
                lastRequest: {
                  ...summary.agentContext.lastRequest,
                  usage: summary.agentContext.lastRequest.usage
                    ? projectUsage(summary.agentContext.lastRequest.usage)
                    : null,
                },
              }
            : {}),
        }
      : null,
    lastTurn: summary.lastTurn
      ? { ...summary.lastTurn, usage: projectUsage(summary.lastTurn.usage) }
      : null,
  });

export const projectConversationConfig = (
  config: Conversation["config"],
): WireConversationConfig => ({
  instructions: config.instructions,
  compaction: config.compaction ?? null,
  model: {
    provider: config.model.provider,
    model: config.model.model,
    preset: config.model.preset ?? null,
  },
  tools:
    config.tools === undefined
      ? null
      : {
          allow: config.tools.allow ?? null,
          mode: config.tools.mode ?? "hybrid",
          showNames: config.tools.showNames ?? true,
        },
  plugins: jsonValueSchema.parse(config.plugins ?? {}) as Record<
    string,
    ReturnType<typeof jsonValueSchema.parse>
  >,
});

export const projectConversation = (conversation: Conversation): WireConversation =>
  wireConversationSchema.parse({
    id: conversation.id,
    workspaceRoot: conversation.workspaceRoot,
    originalWorkspaceRoot: conversation.originalWorkspaceRoot ?? null,
    title: conversation.title,
    overrides: jsonValueSchema.parse(conversation.overrides),
    head: conversation.head,
    createdAt: conversation.createdAt,
    lastUsedAt: conversation.lastUsedAt,
    config: projectConversationConfig(conversation.config),
  });

export const projectItem = (canonical: Item): WireItem => {
  const item = withoutHistoryMetadata(canonical);
  if (item.type === "provider_output" && item.cacheWarning) {
    const { model, usage } = item.cacheWarning;
    return wireItemSchema.parse({ ...item, cacheWarning: { model, usage: projectUsage(usage) } });
  }
  return wireItemSchema.parse(
    item.type === "tool_result"
      ? {
          ...item,
          annotations: item.annotations ?? null,
          structured: item.structured === undefined ? null : { value: item.structured },
        }
      : item.type === "message"
        ? { ...item, phase: item.phase === undefined ? null : { value: item.phase } }
        : item,
  );
};

const projectRateCard = (pricing: ModelPricing) => ({
  input: pricing.input,
  output: pricing.output,
  cachedRead: pricing.cachedRead ?? null,
  cacheWrite: pricing.cacheWrite ?? null,
});

export const projectModelInfo = (model: ModelInfo): WireModelInfo =>
  wireModelInfoSchema.parse({
    provider: model.provider,
    model: model.model,
    label: model.label ?? null,
    supportsImages: model.supportsImages ?? null,
    presets: (model.presets ?? []).map((preset) => ({
      value: preset.value,
      label: preset.label ?? null,
    })),
    defaultPreset: model.defaultPreset ?? null,
    contextWindow: model.contextWindow ?? null,
    maxInputTokens: model.maxInputTokens ?? null,
    maxOutputTokens: model.maxOutputTokens ?? null,
    reasoning: model.reasoning
      ? {
          supported: model.reasoning.supported ?? null,
          adaptiveThinking: model.reasoning.adaptiveThinking ?? null,
          legacyThinking: model.reasoning.legacyThinking ?? null,
          alwaysOn: model.reasoning.alwaysOn ?? null,
          effortLevels: model.reasoning.effortLevels ?? null,
          defaultEffort: model.reasoning.defaultEffort ?? null,
        }
      : null,
    pricing: model.pricing
      ? {
          ...projectRateCard(model.pricing),
          longContext: model.pricing.longContext
            ? {
                ...projectRateCard(model.pricing.longContext),
                threshold: model.pricing.longContext.threshold,
              }
            : null,
        }
      : null,
  });

export async function projectConversationPage(
  service: HarnessService,
  limit: number,
  before?: ConversationPageCursor,
  options: ConversationListOptions = {},
) {
  const records = await service.listConversationPage(limit, before, options);
  const conversations: WireConversation[] = [];
  for (const record of records) {
    const conversation = await service.getConversation(record.id);
    if (conversation !== undefined) conversations.push(projectConversation(conversation));
  }
  const last = records.at(-1);
  return {
    conversations,
    nextCursor:
      records.length < limit || last === undefined
        ? null
        : options.order === "lastUsed"
          ? { lastUsedAt: last.lastUsedAt, id: last.id }
          : { createdAt: last.createdAt, id: last.id },
  };
}
