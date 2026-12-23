import { describe, expect, it } from "vitest";
import { z } from "zod";
import { textOf, type Tool, type ModelCapabilities } from "@harness/protocol";
import { parseToolArgs, toToolSchema } from "./tools.ts";

const fnTool: Tool<{ path: string }> = {
  name: "read",
  description: "read a file",
  input: { kind: "function", schema: z.strictObject({ path: z.string() }) },
  execute: () => Promise.resolve({ forModel: [], status: "ok" }),
};

// A custom tool whose `parse` splits on commas; throws on an empty string.
const customTool: Tool<string[]> = {
  name: "list",
  description: "comma list",
  input: {
    kind: "custom",
    jsonField: "text",
    grammar: { syntax: "lark", definition: "GRAMMAR" },
    parse: (raw) => {
      if (raw === "") throw new Error("empty");
      return raw.split(",");
    },
  },
  execute: () => Promise.resolve({ forModel: [], status: "ok" }),
};

describe("toToolSchema", () => {
  it("derives a function schema's JSON Schema parameters, sans $schema", () => {
    const schema = toToolSchema(fnTool);
    expect(schema.kind).toBe("function");
    if (schema.kind !== "function") throw new Error("expected function");
    expect(schema).toMatchObject({ name: "read", description: "read a file" });
    expect(schema.parameters).not.toHaveProperty("$schema");
    expect(schema.parameters.type).toBe("object");
  });

  it("describes a parser pipeline's model input rather than its validated output", () => {
    const input = z.strictObject({
      command: z.enum(["view", "create"]),
      path: z.string(),
      file_text: z.string().optional(),
    });
    const output = z.discriminatedUnion("command", [
      z.strictObject({ command: z.literal("view"), path: z.string() }),
      z.strictObject({
        command: z.literal("create"),
        path: z.string(),
        file_text: z.string(),
      }),
    ]);
    const tool: Tool<z.infer<typeof output>> = {
      name: "editor",
      description: "edit",
      input: { kind: "function", schema: input.pipe(output) },
      execute: () => Promise.resolve({ forModel: [], status: "ok" }),
    };

    const schema = toToolSchema(tool);
    expect(schema.kind).toBe("function");
    if (schema.kind !== "function") throw new Error("expected function");
    expect(schema.parameters).toMatchObject({
      type: "object",
      properties: {
        command: { type: "string", enum: ["view", "create"] },
        path: { type: "string" },
        file_text: { type: "string" },
      },
      required: ["command", "path"],
    });
    expect(schema.parameters).not.toHaveProperty("oneOf");
  });

  it("derives a custom schema carrying its grammar", () => {
    expect(toToolSchema(customTool)).toEqual({
      kind: "custom",
      name: "list",
      description: "comma list",
      grammar: { syntax: "lark", definition: "GRAMMAR" },
    });
  });
});

describe("parseToolArgs", () => {
  it("validates function args via the zod schema", () => {
    expect(parseToolArgs(fnTool, { path: "a.txt" })).toEqual({ ok: true, data: { path: "a.txt" } });
  });

  it("locates a length violation without echoing the rejected value or dumping every issue", () => {
    const schema = z.object({ rows: z.array(z.object({ title: z.string().max(5) })) });
    const parsed = parseToolArgs(
      { ...fnTool, input: { kind: "function", schema } },
      { rows: [{ title: "valid" }, ...Array.from({ length: 100 }, () => ({ title: "secret" }))] },
    );
    if (parsed.ok) throw new Error("accepted invalid input");
    expect(parsed.result.status).toBe("error");
    const message = textOf(parsed.result.forModel);
    expect(message).toMatch(/arguments.*read.*rows\[1\]\.title.*5.*character/i);
    expect(message).not.toContain("secret");
    expect(message.length).toBeLessThan(512);
  });

  it("bounds both a long external name and its validation detail", () => {
    const parsed = parseToolArgs(
      {
        ...fnTool,
        name: "external_" + "x".repeat(5000),
        input: {
          kind: "json-schema",
          schema: {},
          parse() {
            throw new Error("data/field must be a string, ".repeat(200));
          },
        },
      },
      {},
    );
    if (parsed.ok) throw new Error("accepted invalid input");
    const message = textOf(parsed.result.forModel);
    expect(message).toMatch(/external_.*data\/field.*string/);
    expect(message.length).toBeLessThan(1024);
  });

  it("parses a custom tool's raw string via its parser", () => {
    expect(parseToolArgs(customTool, "a,b,c")).toEqual({ ok: true, data: ["a", "b", "c"] });
  });

  it("errors when a custom tool receives a non-string", () => {
    const parsed = parseToolArgs(customTool, { not: "a string" });
    expect(parsed.ok === false && parsed.result.status).toBe("error");
  });

  it("surfaces a custom parser's throw as an error result", () => {
    const parsed = parseToolArgs(customTool, "");
    expect(parsed.ok === false && textOf(parsed.result.forModel)).toMatch(/list.*text.*empty/);
  });
});

describe("portable custom input", () => {
  const caps = (supported: boolean, grammars: ("lark" | "regex")[] = []): ModelCapabilities => ({
    contentTypes: ["text"],
    toolCalling: true,
    preferredEditTool: "replace",
    customToolInput: { supported, grammars },
  });
  it("advertises JSON on function-only endpoints and runs the same parser", () => {
    expect(toToolSchema(customTool, caps(false))).toMatchObject({
      kind: "function",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    });
    expect(parseToolArgs(customTool, { text: "a,b" })).toEqual(parseToolArgs(customTool, "a,b"));
    expect(parseToolArgs(customTool, { text: "" }).ok).toBe(false);
    expect(parseToolArgs(customTool, { text: "a", extra: true }).ok).toBe(false);
    expect(parseToolArgs(customTool, { text: 1 }).ok).toBe(false);
  });
  it("uses plaintext independently of grammar support", () => {
    expect(toToolSchema(customTool, caps(true))).toMatchObject({ kind: "custom" });
    expect(toToolSchema(customTool, caps(true))).not.toHaveProperty("grammar");
    expect(toToolSchema(customTool, caps(true, ["regex"]))).not.toHaveProperty("grammar");
    expect(toToolSchema(customTool, caps(true, ["lark"]))).toHaveProperty("grammar.syntax", "lark");
  });
});
