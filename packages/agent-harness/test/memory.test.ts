import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildSystemPromptWithMemories,
  createMemoryTool,
} from "../src/tools/memory.js";

describe("memory tools", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-tool-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("createMemoryTool", () => {
    it("has expected name, capability, and schema validation", async () => {
      const memoryFile = path.join(tempDir, "memories.txt");
      const tool = createMemoryTool(memoryFile);

      expect(tool.name).toBe("store_memory");
      expect(tool.capability).toBe("workspace-write");

      const invalid = await tool.executeRaw({ fact: "" });
      expect(invalid).toContain('Validation error in tool "store_memory"');
    });

    it("creates parent directories and appends trimmed facts with newlines", async () => {
      const memoryFile = path.join(tempDir, "nested", "dir", "memories.txt");
      const tool = createMemoryTool(memoryFile);

      const res1 = await tool.executeRaw({
        fact: "  User prefers TypeScript strict mode  ",
      });
      const res2 = await tool.executeRaw({
        fact: "Tests run with vitest",
      });

      expect(res1).toBe("Stored memory: User prefers TypeScript strict mode");
      expect(res2).toBe("Stored memory: Tests run with vitest");

      const contents = await fs.readFile(memoryFile, "utf8");
      expect(contents).toBe(
        "User prefers TypeScript strict mode\nTests run with vitest\n"
      );
    });
  });

  describe("buildSystemPromptWithMemories", () => {
    it("falls back to default basePrompt when memory file does not exist", async () => {
      const missingFile = path.join(tempDir, "does-not-exist.txt");
      const prompt = await buildSystemPromptWithMemories(missingFile);

      expect(prompt).toBe("You are a helpful coding assistant.");
    });

    it("falls back to custom basePrompt when memory file is empty or whitespace", async () => {
      const emptyFile = path.join(tempDir, "empty.txt");
      await fs.writeFile(emptyFile, "   \n\t\n  ", "utf8");

      const prompt = await buildSystemPromptWithMemories(
        emptyFile,
        "Custom base prompt."
      );

      expect(prompt).toBe("Custom base prompt.");
    });

    it("appends trimmed memories to basePrompt when memory file is non-empty", async () => {
      const memoryFile = path.join(tempDir, "memories.txt");
      await fs.writeFile(
        memoryFile,
        "\nFact one\nFact two\n\n",
        "utf8"
      );

      const prompt = await buildSystemPromptWithMemories(
        memoryFile,
        "You are an expert engineer."
      );

      expect(prompt).toBe(
        "You are an expert engineer.\n\nHere are all your prior memories:\nFact one\nFact two"
      );
    });

    it("integrates seamlessly with createMemoryTool", async () => {
      const memoryFile = path.join(tempDir, "mem.txt");
      const tool = createMemoryTool(memoryFile);

      await tool.executeRaw({ fact: "Repo uses NodeNext ESM" });
      await tool.executeRaw({ fact: "Use strict TDD" });

      const prompt = await buildSystemPromptWithMemories(memoryFile);
      expect(prompt).toBe(
        "You are a helpful coding assistant.\n\nHere are all your prior memories:\nRepo uses NodeNext ESM\nUse strict TDD"
      );
    });
  });
});
