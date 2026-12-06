import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defineTool,
  type AgentEvent,
  type AgentSession,
  type AnyToolDefinition,
  type Message,
} from "@self-evolving/core";
import type { SessionFactory, SubagentSessionConfig } from "../src/types.js";
import { createSubagentTool } from "../src/tools/subagent.js";

function makeDummyTool(name: string): AnyToolDefinition {
  return defineTool({
    name,
    description: `Dummy tool ${name}`,
    schema: z.object({ input: z.string() }),
    capability: "read-only",
    execute: async ({ input }) => `${name}:${input}`,
  });
}

function makeFakeSession(
  handler: (prompt: string) => Promise<string> | string
): AgentSession {
  const history: Message[] = [];
  return {
    async *send(userInput: string): AsyncIterable<AgentEvent> {
      history.push({ role: "user", content: userInput });
      const reply = await handler(userInput);
      history.push({ role: "assistant", content: reply });
      yield { type: "delta", text: reply };
      yield { type: "done", content: reply };
    },
    abort() {},
    getHistory() {
      return history;
    },
  };
}

describe("createSubagentTool", () => {
  it("creates a read-only spawn_subagent tool with prompt and allowedModels validation", async () => {
    const createSession = vi.fn<SessionFactory>(() => makeFakeSession(() => "ok"));
    const tool = createSubagentTool({
      baseTools: [makeDummyTool("read_file")],
      allowedModels: ["claude-haiku", "gpt-4o-mini"],
      createSession,
    });

    expect(tool.name).toBe("spawn_subagent");
    expect(tool.capability).toBe("read-only");

    // Empty prompt rejected
    const emptyPromptRes = await tool.executeRaw({ prompt: "" });
    expect(emptyPromptRes).toContain("Validation error");
    expect(createSession).not.toHaveBeenCalled();

    // Disallowed model rejected
    const badModelRes = await tool.executeRaw({
      prompt: "Analyze file",
      model: "not-allowed-model",
    });
    expect(badModelRes).toContain("Validation error");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("spawns a session with expected config and returns final assistant content", async () => {
    const configs: SubagentSessionConfig[] = [];
    const baseTool = makeDummyTool("read_file");

    const createSession: SessionFactory = (config) => {
      configs.push(config);
      return makeFakeSession((prompt) => `Summary for: ${prompt}`);
    };

    const tool = createSubagentTool({
      baseTools: [baseTool],
      allowedModels: ["gpt-4o-mini", "claude-sonnet"],
      createSession,
    });

    const output = await tool.executeRaw({
      prompt: "Inspect package.json",
      model: "gpt-4o-mini",
    });

    expect(output).toBe("Summary for: Inspect package.json");
    expect(configs).toHaveLength(1);
    expect(configs[0]!.systemPrompt).toBe("Complete the task and report back concisely.");
    expect(configs[0]!.model).toBe("gpt-4o-mini");
    expect(configs[0]!.depth).toBe(1);
    // Default maxDepth is 2, so depth 1 (< 2) gets baseTools + nested spawn_subagent
    expect(configs[0]!.tools.map((t) => t.name)).toEqual(["read_file", "spawn_subagent"]);
  });

  it("enforces maxDepth by returning an error string without spawning when currentDepth >= maxDepth", async () => {
    const createSession = vi.fn<SessionFactory>(() => makeFakeSession(() => "should not run"));

    const tool = createSubagentTool({
      baseTools: [makeDummyTool("read_file")],
      allowedModels: ["gpt-4o-mini"],
      createSession,
      currentDepth: 2,
      maxDepth: 2,
    });

    const result = await tool.executeRaw({ prompt: "Do work" });

    expect(result.toLowerCase()).toMatch(/depth|limit|maximum/);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("excludes spawn_subagent from child tools when nextDepth reaches maxDepth", async () => {
    const configs: SubagentSessionConfig[] = [];

    const createSession: SessionFactory = (config) => {
      configs.push(config);
      return makeFakeSession(async () => {
        const nestedSubagent = config.tools.find((t) => t.name === "spawn_subagent");
        if (nestedSubagent) {
          return await nestedSubagent.executeRaw({ prompt: "Grandchild task" });
        }
        return `leaf-depth-${config.depth}`;
      });
    };

    const rootTool = createSubagentTool({
      baseTools: [makeDummyTool("read_file")],
      allowedModels: ["gpt-4o-mini"],
      createSession,
      currentDepth: 0,
      maxDepth: 2,
    });

    const result = await rootTool.executeRaw({ prompt: "Child task" });

    expect(result).toBe("leaf-depth-2");
    expect(configs).toHaveLength(2);
    // Depth 1 child has spawn_subagent
    expect(configs[0]!.depth).toBe(1);
    expect(configs[0]!.tools.map((t) => t.name)).toEqual(["read_file", "spawn_subagent"]);
    // Depth 2 grandchild does NOT have spawn_subagent
    expect(configs[1]!.depth).toBe(2);
    expect(configs[1]!.tools.map((t) => t.name)).toEqual(["read_file"]);
  });

  it("supports concurrent execution of multiple subagent calls via Promise.all", async () => {
    let activeCount = 0;
    let maxConcurrent = 0;

    const createSession: SessionFactory = () =>
      makeFakeSession(async (prompt) => {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeCount--;
        return `done:${prompt}`;
      });

    const tool = createSubagentTool({
      baseTools: [makeDummyTool("read_file")],
      allowedModels: ["gpt-4o-mini"],
      createSession,
    });

    const results = await Promise.all([
      tool.executeRaw({ prompt: "task-1" }),
      tool.executeRaw({ prompt: "task-2" }),
      tool.executeRaw({ prompt: "task-3" }),
    ]);

    expect(results).toEqual(["done:task-1", "done:task-2", "done:task-3"]);
    expect(maxConcurrent).toBe(3);
  });

  it("does not duplicate spawn_subagent if baseTools already includes one", async () => {
    const configs: SubagentSessionConfig[] = [];
    const existingSubagent = makeDummyTool("spawn_subagent");

    const createSession: SessionFactory = (config) => {
      configs.push(config);
      return makeFakeSession(() => "ok");
    };

    const tool = createSubagentTool({
      baseTools: [makeDummyTool("read_file"), existingSubagent],
      allowedModels: ["gpt-4o-mini"],
      createSession,
      currentDepth: 0,
      maxDepth: 2,
    });

    await tool.executeRaw({ prompt: "Check tools" });

    expect(configs[0]!.tools.map((t) => t.name)).toEqual(["read_file", "spawn_subagent"]);
  });
});
