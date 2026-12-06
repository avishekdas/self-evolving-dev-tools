import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defineTool,
  type AgentEvent,
  type AgentSession,
  type AnyToolDefinition,
  type Message,
  type ToolCapability,
} from "@self-evolving/core";
import type { SessionFactory, SubagentSessionConfig } from "../src/types.js";
import {
  createScopedSubagentTool,
  filterToolsByCapability,
} from "../src/hardening/scoped-subagent.js";

function makeTool(name: string, capability: ToolCapability): AnyToolDefinition {
  return defineTool({
    name,
    description: `${name} (${capability})`,
    capability,
    schema: z.object({ input: z.string() }),
    execute: async ({ input }) => `${name}:${input}`,
  });
}

function makeFakeSession(handler: (prompt: string) => Promise<string> | string): AgentSession {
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

describe("scoped sub-agent capability ceiling", () => {
  const mixedTools: AnyToolDefinition[] = [
    makeTool("read_file", "read-only"),
    makeTool("write_file", "workspace-write"),
    makeTool("shell", "workspace-write"),
    makeTool("store_memory", "workspace-write"),
  ];

  it("filterToolsByCapability strips write tools under read-only and allows both under workspace-write", () => {
    const readOnly = filterToolsByCapability(mixedTools, "read-only");
    expect(readOnly.map((t) => t.name)).toEqual(["read_file"]);

    const writable = filterToolsByCapability(mixedTools, "workspace-write");
    expect(writable.map((t) => t.name)).toEqual([
      "read_file",
      "write_file",
      "shell",
      "store_memory",
    ]);
  });

  it("defaults to read-only ceiling and strips write_file, shell, and store_memory from child tools", async () => {
    const configs: SubagentSessionConfig[] = [];
    const createSession: SessionFactory = (config) => {
      configs.push(config);
      return makeFakeSession(() => "done");
    };

    const tool = createScopedSubagentTool({
      baseTools: mixedTools,
      allowedModels: ["gpt-4o-mini"],
      createSession,
    });

    const result = await tool.executeRaw({ prompt: "Inspect repository" });
    expect(result).toBe("done");
    expect(configs).toHaveLength(1);

    const childToolNames = configs[0]!.tools.map((t) => t.name);
    expect(childToolNames).toContain("read_file");
    expect(childToolNames).not.toContain("write_file");
    expect(childToolNames).not.toContain("shell");
    expect(childToolNames).not.toContain("store_memory");
  });

  it("blocks LLM attempts to escalate to workspace-write under a read-only host ceiling", async () => {
    const createSession = vi.fn<SessionFactory>(() => makeFakeSession(() => "should not run"));

    const tool = createScopedSubagentTool({
      baseTools: mixedTools,
      allowedModels: ["gpt-4o-mini"],
      createSession,
      capabilityCeiling: "read-only",
    });

    const result = await tool.executeRaw({
      prompt: "Edit files and run shell",
      capability: "workspace-write",
    });

    expect(result).toMatch(/escalation denied|read-only/i);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("allows workspace-write when explicitly configured by host, and enforces monotonic narrowing across depths", async () => {
    const configs: SubagentSessionConfig[] = [];
    let grandchildResult = "";

    const createSession: SessionFactory = (config) => {
      configs.push(config);
      return makeFakeSession(async () => {
        if (config.depth === 1) {
          const nestedSpawn = config.tools.find((t) => t.name === "spawn_subagent");
          expect(nestedSpawn).toBeDefined();
          // Child was narrowed to read-only, so attempting to escalate grandchild to workspace-write must fail
          grandchildResult = await nestedSpawn!.executeRaw({
            prompt: "Try to escalate in grandchild",
            capability: "workspace-write",
          });
          return "child-done";
        }
        return "grandchild-done";
      });
    };

    const tool = createScopedSubagentTool({
      baseTools: mixedTools,
      allowedModels: ["gpt-4o-mini"],
      createSession,
      capabilityCeiling: "workspace-write",
      maxDepth: 3,
    });

    // 1. Host allows workspace-write; omitting capability grants workspace-write
    await tool.executeRaw({ prompt: "Write a file" });
    expect(configs[0]!.tools.map((t) => t.name)).toContain("write_file");
    expect(configs[0]!.tools.map((t) => t.name)).toContain("shell");

    // 2. Child explicitly narrows itself to read-only; it gets only read-only tools
    //    AND its nested spawn_subagent inherits the narrowed read-only ceiling (non-escalatable)
    configs.length = 0;
    const narrowedRes = await tool.executeRaw({
      prompt: "Narrowed child",
      capability: "read-only",
    });

    expect(narrowedRes).toBe("child-done");
    expect(configs).toHaveLength(1);
    expect(configs[0]!.tools.map((t) => t.name)).not.toContain("write_file");
    expect(configs[0]!.tools.map((t) => t.name)).not.toContain("shell");
    expect(grandchildResult).toMatch(/escalation denied|read-only/i);
  });

  it("enforces maxDepth guard and omits spawn_subagent at maxDepth", async () => {
    const configs: SubagentSessionConfig[] = [];
    const createSession = vi.fn<SessionFactory>((config) => {
      configs.push(config);
      return makeFakeSession(() => "ok");
    });

    const toolAtLimit = createScopedSubagentTool({
      baseTools: mixedTools,
      allowedModels: ["gpt-4o-mini"],
      createSession,
      currentDepth: 2,
      maxDepth: 2,
    });

    const denied = await toolAtLimit.executeRaw({ prompt: "Too deep" });
    expect(denied).toContain("Maximum subagent depth (2) reached");
    expect(createSession).not.toHaveBeenCalled();

    // At depth 1 with maxDepth 2, child is depth 2 and must not receive spawn_subagent
    const toolBeforeLimit = createScopedSubagentTool({
      baseTools: mixedTools,
      allowedModels: ["gpt-4o-mini"],
      createSession,
      currentDepth: 1,
      maxDepth: 2,
    });

    await toolBeforeLimit.executeRaw({ prompt: "Leaf child" });
    expect(configs).toHaveLength(1);
    expect(configs[0]!.depth).toBe(2);
    expect(configs[0]!.tools.map((t) => t.name)).not.toContain("spawn_subagent");
  });
});
