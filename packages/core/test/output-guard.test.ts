import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutputGuard, guardToolOutput } from "../src/hardening/output-guard.js";

describe("OutputGuard", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "output-guard-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("passes through outputs at or under maxChars without spilling", async () => {
    const guard = new OutputGuard({ workspaceDir: tempDir });
    const output = "line 1\nline 2\nline 3";

    const result = await guard.guard("call-1", output);

    expect(result.spilled).toBe(false);
    expect(result.content).toBe(output);
    expect(result.spillPath).toBeUndefined();
    expect(result.relativeSpillPath).toBeUndefined();
    expect(result.totalChars).toBe(output.length);
    expect(result.totalLines).toBe(3);

    await expect(fs.access(path.join(tempDir, ".agent-tmp"))).rejects.toThrow();
  });

  it("passes through output exactly equal to maxChars without spilling", async () => {
    const guard = new OutputGuard({ workspaceDir: tempDir, maxChars: 100 });
    const output = "a".repeat(100);

    const result = await guard.guard("call-exact", output);

    expect(result.spilled).toBe(false);
    expect(result.content).toBe(output);
    expect(result.totalChars).toBe(100);
    expect(result.totalLines).toBe(1);
  });

  it("spills multi-line output >12k chars to .agent-tmp/tool-<id>.log with head/tail preview and read_file guidance", async () => {
    const lines = Array.from(
      { length: 400 },
      (_, idx) => `line-${idx + 1}: ${"x".repeat(40)}`
    );
    const fullOutput = lines.join("\n");
    expect(fullOutput.length).toBeGreaterThan(12_000);

    const guard = new OutputGuard({ workspaceDir: tempDir });
    const result = await guard.guard("call_abc-123", fullOutput);

    expect(result.spilled).toBe(true);
    expect(result.totalChars).toBe(fullOutput.length);
    expect(result.totalLines).toBe(400);
    expect(result.relativeSpillPath).toBe(".agent-tmp/tool-call_abc-123.log");
    expect(result.spillPath).toBe(
      path.join(tempDir, ".agent-tmp", "tool-call_abc-123.log")
    );

    // Spill file contains exact full output
    const spilledContent = await fs.readFile(result.spillPath!, "utf8");
    expect(spilledContent).toBe(fullOutput);

    // Preview contains head lines, tail lines, omission marker, and read_file guidance
    expect(result.content).toContain("line-1:");
    expect(result.content).toContain("line-100:");
    expect(result.content).toContain("line-301:");
    expect(result.content).toContain("line-400:");
    expect(result.content).not.toContain("line-200:");
    expect(result.content).toMatch(/omitted/i);
    expect(result.content).toContain("read_file");
    expect(result.content).toContain(".agent-tmp/tool-call_abc-123.log");
    expect(result.content).toContain("startLine");
    expect(result.content).toContain("endLine");
    expect(result.content.length).toBeLessThan(fullOutput.length);
  });

  it("handles huge single-line output with no newlines by slicing head and tail chars to stay bounded", async () => {
    const fullOutput = "HEAD_" + "z".repeat(30_000) + "_TAIL";
    const guard = new OutputGuard({ workspaceDir: tempDir, maxChars: 12_000 });

    const result = await guard.guard("single-line-1", fullOutput);

    expect(result.spilled).toBe(true);
    expect(result.totalLines).toBe(1);
    expect(result.totalChars).toBe(fullOutput.length);
    expect(result.content.length).toBeLessThanOrEqual(12_000);
    expect(result.content).toContain("HEAD_");
    expect(result.content).toContain("_TAIL");
    expect(result.content).toMatch(/omitted/i);
    expect(result.content).toContain("read_file");
    expect(result.content).toContain(".agent-tmp/tool-single-line-1.log");

    const spilledContent = await fs.readFile(result.spillPath!, "utf8");
    expect(spilledContent).toBe(fullOutput);
  });

  it("sanitizes unsafe characters in toolCallId for filename safety", async () => {
    const guard = new OutputGuard({ workspaceDir: tempDir, maxChars: 500 });
    const fullOutput = "a".repeat(1_000);

    const result = await guard.guard("../../etc/passwd?foo=bar", fullOutput);

    expect(result.spilled).toBe(true);
    expect(result.relativeSpillPath).toMatch(/^\.agent-tmp\/tool-[A-Za-z0-9_-]+\.log$/);
    expect(path.dirname(result.spillPath!)).toBe(path.join(tempDir, ".agent-tmp"));
    const spilledContent = await fs.readFile(result.spillPath!, "utf8");
    expect(spilledContent).toBe(fullOutput);
  });

  it("supports custom spillDir, headLines, tailLines, and guardToolOutput helper", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `row-${i + 1}-${"v".repeat(30)}`);
    const fullOutput = lines.join("\n");

    const result = await guardToolOutput("helper-call", fullOutput, {
      workspaceDir: tempDir,
      maxChars: 600,
      headLines: 3,
      tailLines: 3,
      spillDir: ".custom-spill",
    });

    expect(result.spilled).toBe(true);
    expect(result.relativeSpillPath).toBe(".custom-spill/tool-helper-call.log");
    expect(result.content).toContain("row-1-");
    expect(result.content).toContain("row-3-");
    expect(result.content).not.toContain("row-4-");
    expect(result.content).toContain("row-48-");
    expect(result.content).toContain("row-50-");
    expect(result.content).toContain(".custom-spill/tool-helper-call.log");
  });
});
