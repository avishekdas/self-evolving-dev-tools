import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  ApprovalGate,
  MockModelProvider,
} from "@self-evolving/core";
import { createHardenedAgent } from "./repl.js";

export async function runPhaseBDemo(): Promise<void> {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-phase-b-demo-"));

  try {
    console.log(`\n=== M2 Project 1 Phase B: Production-Hardened Agent Harness Demo ===`);
    console.log(`Workspace: ${workspaceDir}\n`);

    await fs.writeFile(
      path.join(workspaceDir, "app.ts"),
      "export function add(a: number, b: number) { return a + b; }\n",
      "utf8"
    );
    const bigLog = Array.from({ length: 350 }, (_, i) => `log-line-${i + 1}: ${"data ".repeat(8)}`).join("\n");
    await fs.writeFile(path.join(workspaceDir, "build.log"), bigLog, "utf8");

    const approvalGate = new ApprovalGate({
      prompter: async (req) => {
        console.log(`  [approval-gate] ${req.action} (${req.riskLevel}): ${req.summary ?? req.toolName} -> APPROVED`);
        return { approved: true };
      },
    });

    const mock = new MockModelProvider();

    // 1. PathJail + CommandPolicy safety checks
    mock.enqueue({
      toolCalls: [
        { id: "sec1", name: "read_file", arguments: { path: "../../etc/passwd" } },
        { id: "sec2", name: "write_file", arguments: { path: ".env", content: "LEAK=1" } },
        { id: "sec3", name: "shell", arguments: { command: "echo safe-readonly-execFile" } },
      ],
    });
    mock.enqueue({
      content: "PathJail blocked ../../etc/passwd and .env; read-only execFile ran safely.",
    });

    // 2. OutputGuard spill + read_file range inspection
    mock.enqueue({
      toolCalls: [
        { id: "out1", name: "read_file", arguments: { path: "build.log" } },
      ],
    });
    mock.enqueue({
      toolCalls: [
        {
          id: "out2",
          name: "read_file",
          arguments: { path: ".agent-tmp/tool-out1.log", startLine: 175, endLine: 177 },
        },
      ],
    });
    mock.enqueue({
      content: "Spilled build.log to .agent-tmp/tool-out1.log and inspected lines 175-177.",
    });

    // 3. Optimistic FileLockTracker conflict detection
    mock.enqueue({
      toolCalls: [
        { id: "lock1", name: "read_file", arguments: { path: "app.ts" } },
      ],
    });
    mock.enqueue({ content: "Read app.ts and recorded SHA-256 snapshot." });
    mock.enqueue({
      toolCalls: [
        { id: "lock2", name: "write_file", arguments: { path: "app.ts", content: "export const x = 2;\n" } },
      ],
    });
    mock.enqueue({ content: "Optimistic lock caught external modification (CONFLICT_MODIFIED)." });

    // 4. Scoped Sub-Agent non-escalatable ceiling + Timestamped Memory
    mock.enqueue({
      toolCalls: [
        {
          id: "sub1",
          name: "spawn_subagent",
          arguments: { prompt: "modify files", capability: "workspace-write" },
        },
        {
          id: "mem1",
          name: "store_memory",
          arguments: { fact: "Always run tsc -b before merging" },
        },
      ],
    });
    mock.enqueue({ content: "Blocked sub-agent escalation and stored approved memory." });

    const { agent, sessionLog } = await createHardenedAgent({
      workspaceDir,
      provider: mock,
      sessionId: "demo-phase-b",
      approvalGate,
    });

    console.log("1) PathJail & CommandPolicy:", await agent.runTurn("check security boundaries"));
    console.log("2) OutputGuard & Line-Range Read:", await agent.runTurn("inspect huge build.log"));
    console.log("3a) FileLock Read:", await agent.runTurn("read app.ts"));
    await fs.writeFile(
      path.join(workspaceDir, "app.ts"),
      "export function add(a: number, b: number) { return a + b + 1; }\n",
      "utf8"
    );
    console.log("3b) FileLock Conflict:", await agent.runTurn("edit app.ts"));
    console.log("4) Scoped Sub-Agent & Approved Memory:", await agent.runTurn("test subagent and memory"));

    const persisted = await sessionLog.load();
    console.log(`5) SessionLog JSONL persisted ${persisted.messages.length} messages to ${path.basename(sessionLog.filePath)}`);
    console.log(`6) ApprovalGate audit log recorded ${approvalGate.getHistory().length} gated actions`);

    mock.assertAllConsumed();
    console.log("\n=== M2 Project 1 Phase B Demo Complete ===\n");
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPhaseBDemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
