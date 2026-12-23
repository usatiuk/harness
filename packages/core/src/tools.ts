import { z } from "zod";
import {
  errorResult,
  type Tool,
  type ToolResult,
  type ToolSchema,
  type ModelCapabilities,
} from "@harness/protocol";

/** The wire schema a provider renders for a tool, derived from its `input`. */
export function toToolSchema(tool: Tool, caps?: ModelCapabilities): ToolSchema {
  if (tool.input.kind === "json-schema") {
    return {
      kind: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.input.schema,
    };
  }
  if (tool.input.kind === "function") {
    // The model supplies the parser's input. For pipelines/defaults/transforms, the output schema
    // describes the already-parsed value and can differ from the wire contract.
    const parameters = z.toJSONSchema(tool.input.schema, { io: "input" }) as Record<
      string,
      unknown
    >;
    delete parameters.$schema;
    return { kind: "function", name: tool.name, description: tool.description, parameters };
  }
  if (caps && !caps.customToolInput.supported) {
    const field = tool.input.jsonField;
    return {
      kind: "function",
      name: tool.name,
      description: tool.description,
      parameters: {
        type: "object",
        properties: { [field]: { type: "string" } },
        required: [field],
        additionalProperties: false,
      },
    };
  }
  const grammar = tool.input.grammar;
  return {
    kind: "custom",
    name: tool.name,
    description: tool.description,
    ...(grammar && (!caps || caps.customToolInput.grammars.includes(grammar.syntax))
      ? { grammar }
      : {}),
  };
}

const clipped = (text: string, limit: number) =>
  text.length > limit ? text.slice(0, limit) + "…" : text;

/** Validates raw call args against the tool's `input`; `execute` only ever runs on `ok` data. */
export function parseToolArgs(
  tool: Tool,
  rawArgs: unknown,
): { ok: true; data: unknown } | { ok: false; result: ToolResult } {
  const { input } = tool;
  const invalid = (detail: string) => ({
    ok: false as const,
    result: errorResult(
      `Invalid arguments for ${clipped(tool.name, 160)}: ${clipped(detail, 512)}`,
    ),
  });
  try {
    if (input.kind === "function") return { ok: true, data: input.schema.parse(rawArgs) };
    if (input.kind === "json-schema") return { ok: true, data: input.parse(rawArgs) };
    const text = customToolText(tool, rawArgs);
    if (text === undefined)
      return invalid(`expected text or an object with only a "${input.jsonField}" string field`);
    return { ok: true, data: input.parse(text) };
  } catch (error) {
    const field = input.kind === "custom" ? input.jsonField : "";
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]!;
      const path = z.core.toDotPath(field ? [field, ...issue.path] : issue.path);
      return invalid(path ? `${path}: ${issue.message}` : issue.message);
    }
    if (input.kind === "function" || !(error instanceof Error)) throw error;
    return invalid(field ? `${field}: ${error.message}` : error.message);
  }
}

/** Both supported wire encodings share one parser and middleware-visible text value. */
export function customToolText(tool: Tool, args: unknown): string | undefined {
  if (tool.input.kind !== "custom") return undefined;
  if (typeof args === "string") return args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const field = tool.input.jsonField;
  return Object.keys(record).length === 1 && typeof record[field] === "string"
    ? record[field]
    : undefined;
}
