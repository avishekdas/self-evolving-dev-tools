import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "@self-evolving/core";
import type { SessionFactory } from "../types.js";

const SUBAGENT_TOOL_NAME = "spawn_subagent";
const SUBAGENT_SYSTEM_PROMPT = "Complete the task and report back concisely.";
const DEFAULT_MAX_DEPTH = 2;

export type SubagentCapability = "read-only" | "workspace-write";

export interface ScopedSubagentOptions {
  baseTools: readonly AnyToolDefinition[];
  allowedModels: readonly string[];
  createSession: SessionFactory;
  capabilityCeiling?: SubagentCapability;
  currentDepth?: number;
  maxDepth?: number;
}

const CAPABILITY_RANK: Record<SubagentCapability, number> = {
  "read-only": 0,
  "workspace-write": 1,
};

function buildModelSchema(allowedModels: readonly string[]): z.ZodType<string | undefined> {
  if (allowedModels.length === 0) {
    return z.never().optional();
  }
  const [first, ...rest] = allowedModels;
  return z.enum([first!, ...rest]).optional();
}

/**
 * Filters a tool list according to the host-enforced capability ceiling.
 * - `"read-only"` strips all non-read-only tools (e.g. `write_file`, `shell`, `store_memory`).
 * - `"workspace-write"` permits both `"read-only"` and `"workspace-write"` tools.
 */
export function filterToolsByCapability(
  tools: readonly AnyToolDefinition[],
  ceiling: SubagentCapability
): AnyToolDefinition[] {
  if (ceiling === "read-only") {
    return tools.filter((tool) => tool.capability === "read-only");
  }
  return tools.filter(
    (tool) => tool.capability === "read-only" || tool.capability === "workspace-write"
  );
}

export function createScopedSubagentTool(options: ScopedSubagentOptions): AnyToolDefinition {
  const hostCeiling: SubagentCapability = options.capabilityCeiling ?? "read-only";
  const currentDepth = options.currentDepth ?? 0;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

  const schema = z.object({
    prompt: z.string().min(1),
    model: buildModelSchema(options.allowedModels),
    capability: z.enum(["read-only", "workspace-write"]).optional(),
  });

  return defineTool({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Spawn an isolated subagent bounded by the host capability ceiling to complete a focused subtask.",
    capability: "read-only",
    schema,
    execute: async (args) => {
      if (currentDepth >= maxDepth) {
        return `Error: Maximum subagent depth (${maxDepth}) reached; cannot spawn another subagent.`;
      }

      const requestedCapability = args.capability;
      if (
        requestedCapability !== undefined &&
        CAPABILITY_RANK[requestedCapability] > CAPABILITY_RANK[hostCeiling]
      ) {
        return `Error: Capability escalation denied: requested "${requestedCapability}" exceeds host capability ceiling "${hostCeiling}".`;
      }

      // Monotonically non-escalatable: effective capability is min(requested, hostCeiling)
      const effectiveCapability: SubagentCapability =
        requestedCapability !== undefined &&
        CAPABILITY_RANK[requestedCapability] < CAPABILITY_RANK[hostCeiling]
          ? requestedCapability
          : hostCeiling;

      const nextDepth = currentDepth + 1;
      const nonSubagentTools = options.baseTools.filter(
        (tool) => tool.name !== SUBAGENT_TOOL_NAME
      );
      const scopedBaseTools = filterToolsByCapability(nonSubagentTools, effectiveCapability);

      const childTools: AnyToolDefinition[] =
        nextDepth < maxDepth
          ? [
              ...scopedBaseTools,
              createScopedSubagentTool({
                baseTools: scopedBaseTools,
                allowedModels: options.allowedModels,
                createSession: options.createSession,
                capabilityCeiling: effectiveCapability,
                currentDepth: nextDepth,
                maxDepth,
              }),
            ]
          : [...scopedBaseTools];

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
