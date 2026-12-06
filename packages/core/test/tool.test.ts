import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "../src/tool.js";
import { LLMError } from "../src/types.js";
import { MessageSchema, ToolCallSchema } from "../src/protocol/index.js";

describe("defineTool (Zod single source of truth & contravariance erasure)", () => {
  it("erases typed tools into a heterogeneous AnyToolDefinition[] array under strictFunctionTypes", async () => {
    const readTool = defineTool({
      name: "read_file",
      description: "Read a file",
      capability: "read-only",
      schema: z.object({ path: z.string().min(1) }),
      execute: async ({ path }) => `read:${path}`,
    });

    const addTool = defineTool({
      name: "add",
      description: "Add two numbers",
      schema: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }) => String(a + b),
    });

    const registry: AnyToolDefinition[] = [readTool, addTool];
    expect(registry).toHaveLength(2);
    expect(registry[0]?.capability).toBe("read-only");
    expect(registry[1]?.capability).toBe("read-only");

    expect(await registry[0]!.executeRaw({ path: "readme.md" })).toBe("read:readme.md");
    expect(await registry[1]!.executeRaw({ a: 4, b: 8 })).toBe("12");
  });

  it("generates JSON Schema from the Zod schema without $schema noise", () => {
    const tool = defineTool({
      name: "write_file",
      description: "Write a file",
      capability: "workspace-write",
      schema: z.object({
        path: z.string().describe("Relative file path"),
        content: z.string(),
      }),
      execute: async () => "ok",
    });

    expect(tool.capability).toBe("workspace-write");
    expect(tool.jsonSchema).toMatchObject({
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    });
  });

  it("validates raw LLM arguments via safeParse and returns a structured validation error string", async () => {
    let executed = false;
    const tool = defineTool({
      name: "repeat",
      description: "Repeat text",
      schema: z.object({
        text: z.string().min(1),
        count: z.number().int().positive(),
      }),
      execute: async ({ text, count }) => {
        executed = true;
        return text.repeat(count);
      },
    });

    const result = await tool.executeRaw({ text: "", count: -2 });
    expect(executed).toBe(false);
    expect(result).toContain("Validation error");
    expect(result).toContain("repeat");
    expect(result).toContain("count");
  });
});

describe("LLMError taxonomy & browser-safe protocol schemas", () => {
  it("preserves code, statusCode, retryAfterMs, and isRetryable defaults", () => {
    const rateLimit = new LLMError("Too many requests", "rate_limit", {
      statusCode: 429,
      retryAfterMs: 1500,
    });
    expect(rateLimit.code).toBe("rate_limit");
    expect(rateLimit.statusCode).toBe(429);
    expect(rateLimit.retryAfterMs).toBe(1500);
    expect(rateLimit.isRetryable).toBe(true);

    const overflow = new LLMError("Context too long", "context_overflow", {
      statusCode: 400,
    });
    expect(overflow.isRetryable).toBe(false);
  });

  it("validates Message and ToolCall via @self-evolving/core/protocol Zod schemas", () => {
    const call = ToolCallSchema.parse({
      id: "call_1",
      name: "read_file",
      arguments: { path: "readme.md" },
    });
    const msg = MessageSchema.parse({
      role: "assistant",
      content: "",
      toolCalls: [call],
    });
    expect(msg.role).toBe("assistant");
    expect(msg.toolCalls?.[0]?.name).toBe("read_file");
  });
});
