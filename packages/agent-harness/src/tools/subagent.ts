import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "@self-evolving/core";
import type { SessionFactory } from "../types.js";

const SUBAGENT_TOOL_NAME = "spawn_subagent";
const SUBAGENT_SYSTEM_PROMPT = "Complete the task and report back concisely.";
const DEFAULT_MAX_DEPTH = 2;

export interface SubagentToolOptions {
  baseTools: readonly AnyToolDefinition[];
  allowedModels: readonly string[];
  createSession: SessionFactory;
  currentDepth?: number;
  maxDepth?: number;
}

function buildModelSchema(allowedModels: readonly string[]): z.ZodType<string | undefined> {
  if (allowedModels.length === 0) {
    return z.never().optional();
  }
  const [first, ...rest] = allowedModels;
  return z.enum([first!, ...rest]).optional();
}

export function createSubagentTool(options: SubagentToolOptions): AnyToolDefinition {
  const currentDepth = options.currentDepth ?? 0;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

  const schema = z.object({
    prompt: z.string().min(1),
    model: buildModelSchema(options.allowedModels),
  });

  return defineTool({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Spawn an isolated subagent to complete a focused subtask and return a concise result.",
    capability: "read-only",
    schema,
    execute: async (args) => {
      if (currentDepth >= maxDepth) {
        return `Error: Maximum subagent depth (${maxDepth}) reached; cannot spawn another subagent.`;
      }

      const nextDepth = currentDepth + 1;
      const filteredBaseTools = options.baseTools.filter(
        (tool) => tool.name !== SUBAGENT_TOOL_NAME
      );

      const childTools: AnyToolDefinition[] =
        nextDepth < maxDepth
          ? [
              ...filteredBaseTools,
              createSubagentTool({
                baseTools: filteredBaseTools,
                allowedModels: options.allowedModels,
                createSession: options.createSession,
                currentDepth: nextDepth,
                maxDepth,
              }),
            ]
          : [...filteredBaseTools];

      const session = options.createSession({
        tools: childTools,
        systemPrompt: SUBAGENT_SYSTEM_PROMPT,
        model: args.model,
        depth: nextDepth,
      });

      let finalContent = "";
      let accumulatedDeltas = "";

      for await (const event of session.send(args.prompt)) {
        if (event.type === "delta") {
          accumulatedDeltas += event.text;
        } else if (event.type === "done") {
          finalContent = event.content;
        }
      }

      return finalContent || accumulatedDeltas;
    },
  });
}
