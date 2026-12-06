import { z } from "zod";
import type { CodeEvaluator, Tool, ToolMode, ToolContract } from "@harness/protocol";
import { ToolSet } from "./registry.ts";
import { BoundedToolOutput, OUTPUT_SPILL_SERVICE, type OpenOutputSpill } from "./tool-output.ts";
import { isDiscoveryTool } from "./tool-discovery.ts";

export const EVALUATOR_NAME = "eval";
const DESCRIPTION = `Run an async JavaScript function body in a fresh, isolated environment.
To invoke a discovered tool: const result = await tools.call("exact_tool_name", args); return result;
Tool names are strings passed to tools.call, not JavaScript globals or direct function calls.
This is a function body, not a REPL: use return or emit to expose results.
Use await and return a JSON value. Discover tool definitions using the ordinary tool_search and
tool_describe tools before writing code; tools.call is the only guest tool API.
await tools.call(name, args) invokes a normal governed Harness tool. For custom tools pass a string.
Calls return structured JSON when available, otherwise {content, status, full?, annotations?}.
Image results always use that wrapper, with optional structured data in structured.
Forward images with emitContent(result.content); do not serialize image data into text.
Failures and denials throw an Error with a result property; caught errors may be handled deliberately.
emit(value) appends JSON output; emitContent(blocks) forwards supported content blocks.
Emitted output survives a later error. Only emitted values and the return value reach the main model.
Each tools.call starts an operation. Await sequentially for order or use Promise.all for concurrent
work. Await all work: outstanding
calls are cancelled when the body ends. Background activity results mean running, not completed;
inspect with activity_peek or return control to the model to wait for input. No filesystem, network, process, imports, timers, or credentials
are ambient. Discover tools on demand; unavailable names cannot bypass scope. Computation, memory,
output, and tool submissions are bounded. No replay, rollback, or persistent variables.`;

export function upfrontTools(tools: ToolSet): ToolContract[] {
  return tools
    .schemas()
    .filter((schema) => tools.exposes(schema.name, "code") && tools.get(schema.name).essential)
    .map((schema) => tools.contract(schema.name)!);
}

export function evaluatorTool(
  evaluator: CodeEvaluator,
  upfront: ToolContract[] = [],
  names: string[] = [],
): Tool {
  return {
    name: EVALUATOR_NAME,
    description:
      DESCRIPTION +
      (upfront.length
        ? `\nThe following tools are already described for use inside eval only. Invoke them with await tools.call(name, args), not as direct calls. For example: await tools.call(${JSON.stringify(upfront[0]!.input.name)}, args).\n${JSON.stringify(upfront)}`
        : "") +
      (names.length
        ? `\nDeferred tools (invoke only through tools.call inside eval, never as direct function calls): ${JSON.stringify(names)}. Use tool_describe to inspect arguments before calling them with tools.call.`
        : ""),
    input: {
      kind: "custom",
      jsonField: "code",
      parse: (raw) =>
        z
          .string()
          .max(64 * 1024)
          .parse(raw),
    },
    exposure: { direct: true, code: false },
    execute: async (args, ctx) => {
      if (!ctx.codeTools) throw new Error("evaluator invocation bridge missing");
      const spill = ctx.service(OUTPUT_SPILL_SERVICE) as OpenOutputSpill | undefined;
      const output = new BoundedToolOutput(() => spill?.(ctx, "prefix"));
      let result;
      let content;
      try {
        result = await evaluator.evaluate(args as string, ctx.codeTools, ctx.signal, (blocks) =>
          output.append(blocks),
        );
      } finally {
        content = await output.finish();
      }
      return {
        ...result,
        ...(output.overflow && { preserveModelView: true }),
        forModel: [...content, ...result.forModel],
      };
    },
  };
}

export function modelSchemas(tools: ToolSet, mode: ToolMode) {
  return tools.schemas().filter((schema) => allowsDirect(tools, schema.name, mode));
}

/** Capture both views from the same scoped roster for the lifetime of this turn/workspace. */
export function agentRequestTools(tools: ToolSet, mode: ToolMode) {
  const schemas = modelSchemas(tools, mode);
  const names = new Set(schemas.map((schema) => schema.name));
  for (const tool of tools.values()) if (tools.exposes(tool.name, "code")) names.add(tool.name);
  return { schemas, names: [...names] };
}

export function allowsDirect(tools: ToolSet, name: string, mode: ToolMode): boolean {
  return (
    tools.exposes(name, "direct") &&
    (name === EVALUATOR_NAME ||
      name === "wait" ||
      isDiscoveryTool(name) ||
      (mode === "hybrid" && tools.get(name).essential === true))
  );
}
