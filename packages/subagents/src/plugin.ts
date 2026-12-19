import type { ZodType } from "zod";
import { activitiesOf } from "@harness/activities";
import { textOf } from "@harness/protocol";
import type {
  AgentRequestContext,
  TurnStartContext,
  ConfigReader,
  ConversationRunner,
  ToolContractResolver,
  Plugin,
  PluginDefinition,
  ToolSchema,
} from "@harness/protocol";
import { subagentsConfigSchema, type AgentDef, type SubagentsConfig } from "./config.ts";
import { createSpawnOperation, depthOf, type SpawnRequest } from "./spawn.ts";
import { SubagentDismissTool, SubagentListTool, SubagentSendTool } from "./messages.ts";
import { SubagentTool } from "./tool.ts";
import { SubagentActivity } from "./activity.ts";
import { ROSTER_PAGE_SIZE, rosterMember, rosterPage, spawnMark } from "./family.ts";

/** Renders the catalog as the parent-facing roster appended to the tool description / `agent` arg. */
function roster(agents: AgentDef[]): string {
  return agents.map((a) => `- ${a.name}: ${a.description}`).join("\n");
}

/**
 * At the turn boundary, enriches the `subagent` contract from the conversation's catalog: constrains `agent`
 * to configured names and appends the roster. Drops the tool when no agents are configured, so the
 * model never sees a callable it can't use. Declarations and discovery share this turn's contract.
 */
export function subagentContractResolver(reader: ConfigReader): ToolContractResolver {
  return async (contract, ctx) => {
    if (contract.input.name !== "subagent") return contract;
    const cfg = (await reader.get<SubagentsConfig>("subagents", ctx.conversationId)) ?? {};
    const agents = cfg.agents ?? [];
    return agents.length === 0 ? null : { ...contract, input: withRoster(contract.input, agents) };
  };
}

/** Constrain the agent name and include its description in the tool catalog. */
function withRoster(tool: ToolSchema, agents: AgentDef[]): ToolSchema {
  if (tool.kind !== "function") return tool;
  const params = tool.parameters;
  const properties = { ...(params.properties as Record<string, unknown>) };
  const list = roster(agents);
  properties.agent = {
    type: "string",
    enum: agents.map((a) => a.name),
    description: `The agent to delegate to.\n${list}`,
  };
  return {
    ...tool,
    description: `${tool.description}\n\nAvailable agents:\n${list}`,
    parameters: { ...params, properties },
  };
}

async function rosterNotice(
  runner: ConversationRunner,
  reader: ConfigReader,
  { conversationId, toolNames }: AgentRequestContext,
) {
  const spawn = toolNames.includes("subagent");
  const list = toolNames.includes("subagent_list");
  if (!spawn && !list) return;
  const rows = await rosterPage(runner, conversationId, ROSTER_PAGE_SIZE + 1);
  if (!spawn && !rows.length) return;
  const more = rows.length > ROSTER_PAGE_SIZE;
  const visible = list ? rows.slice(0, ROSTER_PAGE_SIZE) : [];
  const children = await Promise.all(
    visible.map(async (row) => {
      const { slug, name, status } = await rosterMember(runner, row);
      return { slug, name, status: row.closed ? "closed" : status };
    }),
  );
  let capacity = "Spawning unavailable.";
  if (spawn) {
    const { maxDepth, maxChildren } = await reader.get<SubagentsConfig>(
      "subagents",
      conversationId,
    );
    const depth = await depthOf(runner, conversationId, maxDepth);
    if (depth >= maxDepth) capacity = `Depth limit reached (${maxDepth}); cannot spawn.`;
    else {
      const running = children.filter((child) => child.status === "running").length;
      const free = Math.max(0, maxChildren - rows.length);
      const usage = more
        ? `At least ${rows.length} direct children (limit ${maxChildren}).`
        : `${rows.length}/${maxChildren} direct slots used (${list ? `${running} running, ` : ""}${free} free).`;
      capacity = `${usage} Depth ${depth}/${maxDepth}. Finished children count until dismissed.`;
    }
  }
  const lines = [`Subagents: ${capacity}`];
  for (const { slug, name, status } of children)
    lines.push(`- ${slug} (${status}): ${JSON.stringify(name.replace(/\s+/gu, " "))}`);
  if (list && more) lines.push("Partial roster; use subagent_list for more.");
  if (visible.some((row) => !row.closed) && toolNames.includes("subagent_send"))
    lines.push("Reuse open children with subagent_send.");
  if (rows.length && toolNames.includes("subagent_dismiss"))
    lines.push("subagent_dismiss permanently closes a subtree.");
  return lines.join("\n");
}

/** Service-owned catalog and spawn admission, shared by tools and programmatic callers. */
export class SubagentsDefinition implements PluginDefinition {
  readonly id = "subagents";
  readonly configSchema: ZodType = subagentsConfigSchema;
  #spawn?: ReturnType<typeof createSpawnOperation>;

  constructor(private readonly runner: () => ConversationRunner) {}

  create(reader: ConfigReader): Plugin {
    if (this.#spawn) throw new Error("Subagents definition already registered");
    this.#spawn = createSpawnOperation(reader, this.runner);
    return {
      id: this.id,
      tools: () => [
        new SubagentListTool(this.runner),
        new SubagentDismissTool(this.runner),
        new SubagentSendTool(this.runner),
        new SubagentTool(this),
      ],
      onTurnStart: (ctx) => this.#trackTurn(ctx),
      toolContracts: () => [subagentContractResolver(reader)],
      contextItems: async (ctx, boundary) => {
        if (boundary.type !== "agentRequest") return [];
        const previous = (await ctx.active()).findLast(
          (item) => item.type === "context" && item.key === this.id,
        );
        const notice = await rosterNotice(this.runner(), reader, boundary);
        if (!notice && !previous) return [];
        const text = notice ?? "Subagents: spawning unavailable; no visible children.";
        if (previous?.type === "context" && textOf(previous.content) === text) return [];
        return [
          { type: "context", key: this.id, inherit: false, content: [{ type: "text", text }] },
        ];
      },
    };
  }

  async #trackTurn({ conversation, turnId }: TurnStartContext) {
    const parentId = conversation.parentId;
    if (!parentId) return;
    const runner = this.runner();
    const mark = await spawnMark(runner, conversation.id);
    if (!mark) return;
    if (mark.parent.conversationId !== parentId) throw new Error("Subagent parent mismatch");
    const owner = await runner.scope(parentId, this.id);
    const manager = activitiesOf(owner);
    manager.track(
      new SubagentActivity({
        runner,
        childId: conversation.id,
        turnId,
        title: mark.name ?? mark.agent,
        reference: mark.slug ?? conversation.id,
      }),
      { emit: owner.emit },
    );
    manager.notifyOnExit(turnId, owner.deliver);
  }

  spawn(request: SpawnRequest) {
    if (!this.#spawn) throw new Error("Subagents definition is not registered");
    return this.#spawn(request);
  }
}
