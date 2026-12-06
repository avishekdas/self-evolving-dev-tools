import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTextTokens } from "@self-evolving/core";
import {
  MemoryRetriever,
  buildBudgetedSystemPrompt,
  formatMemoryEntry,
  retrieveRelevantMemories,
} from "../src/hardening/memory-retriever.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-budget-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("token-budgeted memory retriever", () => {
  it("enforces strict maxTokens cap even with 60+ memories", () => {
    const memories: string[] = [];
    for (let i = 0; i < 65; i++) {
      memories.push(
        formatMemoryEntry(
          `Memory #${i}: database migration config for service-${i} uses postgres schema v${i} with retry policy.`,
          new Date(Date.UTC(2026, 0, 1, 0, i, 0))
        )
      );
    }

    const maxTokens = 80;
    const selected = retrieveRelevantMemories(memories, "database migration postgres", {
      maxTokens,
    });

    expect(selected.length).toBeGreaterThan(0);
    expect(selected.length).toBeLessThan(memories.length);
    expect(estimateTextTokens(selected.join("\n"))).toBeLessThanOrEqual(maxTokens);
  });

  it("prioritizes keyword-relevant memories over irrelevant ones", () => {
    const memories = [
      formatMemoryEntry("User likes dark mode in VS Code.", new Date("2026-01-01T10:00:00.000Z")),
      formatMemoryEntry(
        "OAuth2 PKCE redirect URI must use https://app.example.com/callback.",
        new Date("2026-01-01T10:01:00.000Z")
      ),
      formatMemoryEntry(
        "Lunch meeting moved to Thursday at noon.",
        new Date("2026-01-01T10:05:00.000Z")
      ),
      formatMemoryEntry(
        "Authentication tokens expire after 15 minutes and require OAuth2 refresh.",
        new Date("2026-01-01T10:02:00.000Z")
      ),
    ];

    const selected = retrieveRelevantMemories(memories, "OAuth2 redirect URI authentication", {
      maxTokens: 60,
      maxEntries: 2,
    });

    expect(selected).toHaveLength(2);
    expect(selected[0]).toContain("OAuth2 PKCE redirect URI");
    expect(selected[1]).toContain("Authentication tokens");
  });

  it("breaks keyword ties by recency (timestamp and index order)", () => {
    const timestamped = [
      formatMemoryEntry("Deploy target is staging-us-east.", new Date("2026-01-01T08:00:00.000Z")),
      formatMemoryEntry("Deploy target is staging-eu-west.", new Date("2026-01-05T08:00:00.000Z")),
    ];

    const selectedTs = retrieveRelevantMemories(timestamped, "deploy target", {
      maxTokens: 20,
      maxEntries: 1,
    });
    expect(selectedTs).toEqual(["Deploy target is staging-eu-west."]);

    // Plain-line backward compatibility: later line index is more recent
    const plainLines = [
      "Preferred test runner is jest.",
      "Preferred test runner is vitest.",
    ];

    const selectedPlain = retrieveRelevantMemories(plainLines, "preferred test runner", {
      maxTokens: 20,
      maxEntries: 1,
    });
    expect(selectedPlain).toEqual(["Preferred test runner is vitest."]);
  });

  it("handles ENOENT and empty files gracefully in buildBudgetedSystemPrompt", async () => {
    const dir = await makeTempDir();
    const missingFile = path.join(dir, "does-not-exist.txt");
    const emptyFile = path.join(dir, "empty.txt");
    await fs.writeFile(emptyFile, "   \n\n  ", "utf8");

    const basePrompt = "You are a helpful coding assistant.";

    expect(
      await buildBudgetedSystemPrompt(missingFile, basePrompt, "typescript", { maxTokens: 100 })
    ).toBe(basePrompt);

    expect(
      await buildBudgetedSystemPrompt(emptyFile, basePrompt, "typescript", { maxTokens: 100 })
    ).toBe(basePrompt);
  });

  it("preserves backward compatibility with plain-line memories.txt via MemoryRetriever", async () => {
    const dir = await makeTempDir();
    const memoryFile = path.join(dir, "memories.txt");
    await fs.writeFile(
      memoryFile,
      [
        "User name is Alice.",
        "Project uses TypeScript ESM with NodeNext resolution.",
        "Favorite coffee is espresso.",
        formatMemoryEntry("Vitest is used for unit tests.", new Date("2026-02-01T12:00:00.000Z")),
      ].join("\n"),
      "utf8"
    );

    const retriever = new MemoryRetriever({ maxTokens: 40, maxEntries: 2 });
    const prompt = await retriever.buildSystemPrompt(
      memoryFile,
      "Base prompt.",
      "TypeScript Vitest tests"
    );

    expect(prompt).toContain("Base prompt.");
    expect(prompt).toContain("TypeScript ESM");
    expect(prompt).toContain("Vitest is used for unit tests.");
    expect(prompt).not.toContain("espresso");
  });
});
