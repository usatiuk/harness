import { toToolSchema } from "./tools.ts";
import type {
  CompactionStrategy,
  ModelCapabilities,
  ModelMiddleware,
  Observer,
  Plugin,
  ServiceProvider,
  Tool,
  ToolContributionContext,
  ToolMiddleware,
  ToolContractResolver,
  ToolContractContext,
} from "@harness/protocol";
import { ProviderRegistry, ToolSet } from "./registry.ts";
import { noCompaction, truncateMiddleware } from "./policies.ts";
import type { RegisteredRequestMiddleware } from "./compose.ts";

/** The single composed instance of each policy slot. */
export interface ResolvedPolicies {
  compaction: CompactionStrategy;
}

function pick<T>(slot: string, contributed: T[], fallback: T): T {
  if (contributed.length === 0) return fallback;
  if (contributed.length === 1) return contributed[0]!;
  throw new Error(`multiple ${slot} contributions; composition not yet supported`);
}

/**
 * Composes plugin contributions into the fixed registries and policy slots the
 * loop consults. This is mechanism — it never touches control flow.
 */
export class PluginHost {
  readonly providers = new ProviderRegistry();
  /** Per-plugin tool contributors; resolved against the active model's capabilities per turn. */
  readonly #toolContributors: readonly ((
    caps: ModelCapabilities,
    ctx: ToolContributionContext,
  ) => Tool[])[];
  readonly observers: readonly Observer[];
  readonly policies: ResolvedPolicies;
  /** Per-conversation service providers by key, for `ctx.service(key)`. */
  readonly services: ReadonlyMap<string, ServiceProvider>;
  /** Outer→inner; contributed first (registration order), default truncate innermost. */
  readonly toolMiddleware: readonly ToolMiddleware[];
  /** Outer→inner (registration order); absence = direct provider stream. */
  readonly modelMiddleware: readonly ModelMiddleware[];
  /** Outer→inner (registration order); the correlated host/UI request is terminal. */
  readonly requestMiddleware: readonly RegisteredRequestMiddleware[];
  readonly #contractResolvers: readonly ToolContractResolver[];

  constructor(readonly plugins: readonly Plugin[]) {
    const observers: Observer[] = [];
    const compaction: CompactionStrategy[] = [];
    const services = new Map<string, ServiceProvider>();
    const toolContributors: ((caps: ModelCapabilities, ctx: ToolContributionContext) => Tool[])[] =
      [];
    const toolMiddleware: ToolMiddleware[] = [];
    let hasOutputPolicy = false;
    const modelMiddleware: ModelMiddleware[] = [];
    const requestMiddleware: RegisteredRequestMiddleware[] = [];
    const contractResolvers: ToolContractResolver[] = [];
    const registered = new Set<string>();

    for (const plugin of plugins) {
      if (registered.has(plugin.id)) throw new Error(`duplicate plugin id: ${plugin.id}`);
      registered.add(plugin.id);
      const contributedToolMiddleware = plugin.toolMiddleware?.() ?? [];
      for (const provider of plugin.providers?.() ?? []) {
        this.providers.register(provider);
      }
      if (plugin.tools) toolContributors.push(plugin.tools.bind(plugin));
      contractResolvers.push(...(plugin.toolContracts?.() ?? []));
      toolMiddleware.push(...contributedToolMiddleware);
      modelMiddleware.push(...(plugin.modelMiddleware?.() ?? []));
      for (const middleware of plugin.requestMiddleware?.() ?? [])
        requestMiddleware.push({ plugin: plugin.id, middleware });
      observers.push(...(plugin.observers?.() ?? []));

      for (const service of plugin.services?.() ?? []) {
        if (services.has(service.key)) {
          throw new Error(`duplicate service key: ${service.key}`);
        }
        services.set(service.key, service);
      }

      const policies = plugin.policies?.() ?? {};
      if (policies.compaction) compaction.push(policies.compaction);
      if (policies.output) {
        if (hasOutputPolicy) throw new Error("multiple output policies");
        hasOutputPolicy = true;
        toolMiddleware.push(policies.output);
      }
    }

    this.#toolContributors = toolContributors;
    this.observers = observers;
    this.policies = {
      compaction: pick("compaction", compaction, noCompaction),
    };
    this.services = services;
    if (!hasOutputPolicy) toolMiddleware.push(truncateMiddleware());
    this.toolMiddleware = toolMiddleware;
    this.modelMiddleware = modelMiddleware;
    this.requestMiddleware = requestMiddleware;
    this.#contractResolvers = contractResolvers;
  }

  async resolveContracts(tools: ToolSet, ctx: ToolContractContext): Promise<ToolSet> {
    const available: Tool[] = [];
    const contracts = [];
    for (const tool of tools.values()) {
      let contract = tools.contract(tool.name)!;
      let withheld = false;
      for (const resolve of this.#contractResolvers) {
        const resolved = await resolve(contract, ctx);
        if (!resolved) {
          withheld = true;
          break;
        }
        if (resolved.input.name !== tool.name || resolved.input.kind !== contract.input.kind) {
          throw new Error(`tool contract resolver changed identity: ${tool.name}`);
        }
        contract = resolved;
      }
      if (!withheld) {
        available.push(tool);
        contracts.push(contract);
      }
    }
    return new ToolSet(available, contracts);
  }

  /**
   * The tools to offer the active model, narrowed to the conversation's `tools.allow` scope when set.
   * Withholding (not executing) is the point: it scopes a subagent's tool set and bounds recursion
   * structurally — a disallowed call is rejected by the dispatch's `unknown tool` path, no tool-side guard.
   */
  toolsFor(
    caps: ModelCapabilities,
    ctx: ToolContributionContext,
    allow?: readonly string[],
  ): ToolSet {
    const tools = this.#toolContributors.flatMap((contribute) => contribute(caps, ctx));
    const selected = allow ? tools.filter((tool) => allow.includes(tool.name)) : tools;
    return new ToolSet(
      selected,
      selected.map((tool) => ({
        input: toToolSchema(tool, caps),
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      })),
    );
  }
}
