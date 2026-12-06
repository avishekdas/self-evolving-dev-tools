import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "@self-evolving/core";

export function createMemoryTool(memoryFilePath: string): AnyToolDefinition {
  return defineTool({
    name: "store_memory",
    description: "Persist an important fact to the agent's long-term memory file.",
    capability: "workspace-write",
    schema: z.object({
      fact: z.string().min(1),
    }),
    async execute({ fact }) {
      const trimmed = fact.trim();
      await fs.mkdir(path.dirname(memoryFilePath), { recursive: true });
      await fs.appendFile(memoryFilePath, `${trimmed}\n`, "utf8");
      return `Stored memory: ${trimmed}`;
    },
  });
}

export async function buildSystemPromptWithMemories(
  memoryFilePath: string,
  basePrompt = "You are a helpful coding assistant."
): Promise<string> {
  let raw: string;
  try {
    raw = await fs.readFile(memoryFilePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return basePrompt;
    }
    throw err;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return basePrompt;
  }

  return `${basePrompt}\n\nHere are all your prior memories:\n${trimmed}`;
}
