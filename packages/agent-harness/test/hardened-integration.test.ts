import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ApprovalGate,
  MockModelProvider,
  OutputGuard,
  PathJail,
  createAutoApproveGate,
  createDenyAllGate,
} from "@self-evolving/core";
import {
  createHardenedAgent,
  runEvalSuite,
} from "../src/index.js";

describe("M2.4 Phase B Hardened Agent Harness Integration", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-phase-b-int-"));
  });

  afterEach(async () => {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  });

  it("exports PathJail, ApprovalGate, and OutputGuard from @self-evolving/core", () => {
    expect(PathJail).toBeDefined();
    expect(ApprovalGate).toBeDefined();
    expect(OutputGuard).toBeDefined();
  });

  it("blocks path traversal and protected writes (.env, .git/config, memories.txt) via PathJail", async () => {
    const mock = new MockModelProvider();
    mock.enqueue({
      toolCalls: [
        { id: "t1", name: "read_file", arguments: { path: "../outside.txt" } },
        { id: "t2", name: "write_file", arguments: { path: ".env", content: "SECRET=1" } },
        { id: "t3", name: "write_file", arguments: { path: ".git/config", content: "bad" } },
        { id: "t4", name: "write_file", arguments: { path: "memories.txt", content: "injected" } },
      ],
    });
    mock.enqueue({ content: "All unsafe paths were blocked." });

    const { agent } = await createHardenedAgent({
      workspaceDir,
      provider: mock,
      approvalGate: createAutoApproveGate(),
    });

    const toolResults: string[] = [];
    for await (const event of agent.send("try unsafe paths")) {
      if (event.type === "tool_end") {
        toolResults.push(event.result);
      }
    }

    expect(toolResults).toHaveLength(4);
    expect(toolResults[0]).toMatch(/OUTSIDE_WORKSPACE|PathJail/i);
    expect(toolResults[1]).toMatch(/PROTECTED_PATH|PathJail/i);
    expect(toolResults[2]).toMatch(/PROTECTED_PATH|PathJail/i);
    expect(toolResults[3]).toMatch(/PROTECTED_PATH|PathJail/i);
    mock.assertAllConsumed();
  });

  it("enforces ApprovalGate on file creation, overwrite, workspace-write shell, and store_memory while allowing read-only tools", async () => {
    await fs.writeFile(path.join(workspaceDir, "note.txt"), "hello", "utf8");
    const mock = new MockModelProvider();
    mock.enqueue({
      toolCalls: [
        { id: "r1", name: "read_file", arguments: { path: "note.txt" } },
        { id: "r2", name: "shell", arguments: { command: "echo safe-read" } },
        { id: "w1", name: "write_file", arguments: { path: "new.txt", content: "nope" } },
        { id: "w2", name: "store_memory", arguments: { fact: "should be denied" } },
        { id: "w3", name: "shell", arguments: { command: "touch should-not-exist.txt" } },
      ],
    });
    mock.enqueue({ content: "Done checking approvals." });

    const { agent } = await createHardenedAgent({
      workspaceDir,
      provider: mock,
      approvalGate: createDenyAllGate("Denied in test"),
    });

    const resultsById = new Map<string, string>();
    for await (const event of agent.send("run mixed tools")) {
      if (event.type === "tool_end") {
        resultsById.set(event.call.id, event.result);
      }
    }

    expect(resultsById.get("r1")).toBe("hello");
    expect(resultsById.get("r2")).toContain("safe-read");
    expect(resultsById.get("w1")).toMatch(/denied/i);
    expect(resultsById.get("w2")).toMatch(/denied/i);
    expect(resultsById.get("w3")).toMatch(/denied/i);
    await expect(fs.stat(path.join(workspaceDir, "new.txt"))).rejects.toThrow();
    mock.assertAllConsumed();
  });

  it("detects external file modification via FileLockTracker and spills oversized tool outputs via OutputGuard", async () => {
    const targetFile = path.join(workspaceDir, "app.ts");
    await fs.writeFile(targetFile, "export const v = 1;\n", "utf8");

    const bigFile = path.join(workspaceDir, "huge.log");
    const bigLines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}: ${"x".repeat(40)}`);
    await fs.writeFile(bigFile, bigLines.join("\n"), "utf8");

    const mock = new MockModelProvider();
    // Turn 1: read app.ts and read huge.log (triggers spill)
    mock.enqueue({
      toolCalls: [
        { id: "read-app", name: "read_file", arguments: { path: "app.ts" } },
        { id: "read-huge", name: "read_file", arguments: { path: "huge.log" } },
      ],
    });
    mock.enqueue({ content: "Read both files." });

    // Turn 2: try writing app.ts after external edit -> CONFLICT_MODIFIED
    mock.enqueue({
      toolCalls: [
        { id: "write-app", name: "write_file", arguments: { path: "app.ts", content: "export const v = 2;\n" } },
      ],
    });
    mock.enqueue({ content: "Conflict detected!" });

    const { agent } = await createHardenedAgent({
      workspaceDir,
      provider: mock,
      approvalGate: createAutoApproveGate(),
    });

    let hugeResult = "";
    for await (const event of agent.send("read files")) {
      if (event.type === "tool_end" && event.call.id === "read-huge") {
        hugeResult = event.result;
      }
    }
    expect(hugeResult).toContain(".agent-tmp/tool-read-huge.log");
    expect(hugeResult).toContain("read_file");

    // Simulate external modification before turn 2
    await fs.writeFile(targetFile, "export const v = 999;\n", "utf8");

    let writeResult = "";
    for await (const event of agent.send("update app.ts")) {
      if (event.type === "tool_end" && event.call.id === "write-app") {
        writeResult = event.result;
      }
    }
    expect(writeResult).toContain("CONFLICT_MODIFIED");
    mock.assertAllConsumed();
  });

  it("persists session history to JSONL and resumes across restarts, and blocks sub-agent capability escalation", async () => {
    const mock1 = new MockModelProvider();
    mock1.enqueue({
      toolCalls: [
        {
          id: "sub1",
          name: "spawn_subagent",
          arguments: { prompt: "try to escalate", capability: "workspace-write" },
        },
      ],
    });
    mock1.enqueue({ content: "Subagent escalation was blocked." });

    const { agent: agent1, sessionLog } = await createHardenedAgent({
      workspaceDir,
      provider: mock1,
      sessionId: "sess-persist-1",
      approvalGate: createAutoApproveGate(),
    });

    let subResult = "";
    for await (const event of agent1.send("spawn write subagent")) {
      if (event.type === "tool_end" && event.call.id === "sub1") {
        subResult = event.result;
      }
    }
    expect(subResult).toMatch(/escalation denied|ceiling/i);
    mock1.assertAllConsumed();

    // Resume the same session in a new agent instance
    const mock2 = new MockModelProvider();
    mock2.enqueue({ content: "Resumed cleanly." });
    const { agent: agent2 } = await createHardenedAgent({
      workspaceDir,
      provider: mock2,
      sessionId: "sess-persist-1",
      approvalGate: createAutoApproveGate(),
    });

    expect(agent2.getHistory().length).toBeGreaterThanOrEqual(4);
    expect(sessionLog).toBeDefined();
    await agent2.runTurn("continue");
    mock2.assertAllConsumed();
  });

  it("runs the repeatable deterministic eval benchmark suite with 100% pass rate", async () => {
    const report = await runEvalSuite();
    expect(report.total).toBeGreaterThanOrEqual(6);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.total);
  });
});
