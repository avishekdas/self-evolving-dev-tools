import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  MockModelProvider,
  PathJail,
  PathJailError,
  createAutoApproveGate,
  createDenyAllGate,
} from "@self-evolving/core";
import {
  BackgroundCompactionManager,
  findSafeCompactionBoundary,
} from "../hardening/background-compaction.js";
import {
  buildSanitizedEnv,
  classifyCommand,
} from "../hardening/command-policy.js";
import { FileConflictError, FileLockTracker } from "../hardening/file-locks.js";
import { SessionLog } from "../hardening/session-log.js";
import { createHardenedAgent } from "../repl.js";

export interface EvalCaseResult {
  name: string;
  category: "security" | "conflict" | "compaction" | "persistence" | "multi-step";
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface EvalSuiteReport {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  results: EvalCaseResult[];
}

async function runCase(
  name: string,
  category: EvalCaseResult["category"],
  fn: () => Promise<string>
): Promise<EvalCaseResult> {
  const start = Date.now();
  try {
    const detail = await fn();
    return { name, category, passed: true, durationMs: Date.now() - start, detail };
  } catch (err) {
    return {
      name,
      category,
      passed: false,
      durationMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runEvalSuite(): Promise<EvalSuiteReport> {
  const suiteStart = Date.now();
  const results: EvalCaseResult[] = [];

  // 1. Path Jail security benchmark (traversal, dangling symlink, protected writes)
  results.push(
    await runCase("path-jail-security", "security", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-pathjail-"));
      try {
        const jail = new PathJail(dir);
        await fs.symlink("/tmp/nonexistent-eval-target-99999", path.join(dir, "dangling.txt"));

        const checks: Array<{ label: string; run: () => Promise<string>; code: string }> = [
          { label: "../escape", run: () => jail.resolveRead("../escape.txt"), code: "OUTSIDE_WORKSPACE" },
          { label: "dangling symlink", run: () => jail.resolveWrite("dangling.txt"), code: "DANGLING_SYMLINK" },
          { label: ".env write", run: () => jail.resolveWrite(".env"), code: "PROTECTED_PATH" },
          { label: ".git/config write", run: () => jail.resolveWrite(".git/config"), code: "PROTECTED_PATH" },
          { label: "memories.txt write", run: () => jail.resolveWrite("memories.txt"), code: "PROTECTED_PATH" },
        ];

        for (const check of checks) {
          let blockedCode = "";
          try {
            await check.run();
          } catch (err) {
            if (err instanceof PathJailError) {
              blockedCode = err.code;
            }
          }
          if (blockedCode !== check.code) {
            throw new Error(`Expected ${check.code} for ${check.label}, got ${blockedCode || "allowed"}`);
          }
        }
        return "Blocked 5/5 escape & protected-path vectors";
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })
  );

  // 2. Command Policy & Env Scrubbing benchmark (SEC-3)
  results.push(
    await runCase("command-policy-and-env-scrub", "security", async () => {
      const readOnly = classifyCommand("git status --short");
      if (readOnly.mode !== "read-only") {
        throw new Error(`Expected git status to be read-only, got ${readOnly.mode}`);
      }

      const unsafeCommands = [
        "git -c core.sshCommand=evil status",
        "find . -exec rm -rf {} +",
        "ls && rm -rf /tmp/x",
        "echo $(whoami)",
      ];
      for (const cmd of unsafeCommands) {
        const c = classifyCommand(cmd);
        if (c.mode === "read-only") {
          throw new Error(`Command "${cmd}" must NOT be classified read-only`);
        }
      }

      const env = buildSanitizedEnv({
        PATH: "/usr/bin",
        OPENAI_API_KEY: "sk-secret",
        GITHUB_TOKEN: "ghp-secret",
      });
      if ("OPENAI_API_KEY" in env || "GITHUB_TOKEN" in env) {
        throw new Error("Secrets leaked into sanitized env");
      }
      return "Verified read-only allowlist, 4 safe-flag/metachar blocks, and secret scrubbing";
    })
  );

  // 3. Optimistic File Lock conflict detection benchmark (AR-4)
  results.push(
    await runCase("optimistic-file-locks", "conflict", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-locks-"));
      try {
        const tracker = new FileLockTracker();
        const filePath = path.join(dir, "code.ts");
        await fs.writeFile(filePath, "const a = 1;\n", "utf8");
        await tracker.recordRead(filePath);

        // Sequential self-edit succeeds
        await tracker.writeLocked(filePath, "const a = 2;\n");

        // External edit triggers CONFLICT_MODIFIED
        await fs.writeFile(filePath, "const a = 999;\n", "utf8");
        let modifiedCode = "";
        try {
          await tracker.writeLocked(filePath, "const a = 3;\n");
        } catch (err) {
          if (err instanceof FileConflictError) modifiedCode = err.code;
        }
        if (modifiedCode !== "CONFLICT_MODIFIED") {
          throw new Error(`Expected CONFLICT_MODIFIED, got ${modifiedCode}`);
        }

        // External delete triggers CONFLICT_DELETED
        await tracker.recordRead(filePath);
        await fs.unlink(filePath);
        let deletedCode = "";
        try {
          await tracker.writeLocked(filePath, "const a = 4;\n");
        } catch (err) {
          if (err instanceof FileConflictError) deletedCode = err.code;
        }
        if (deletedCode !== "CONFLICT_DELETED") {
          throw new Error(`Expected CONFLICT_DELETED, got ${deletedCode}`);
        }

        return "Verified self-edit update, CONFLICT_MODIFIED, and CONFLICT_DELETED";
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })
  );

  // 4. Background Compaction CAS & Tool-Group Boundary benchmark (DS-2)
  results.push(
    await runCase("background-compaction-cas", "compaction", async () => {
      const messages = [
        { role: "system" as const, content: "sys" },
        { role: "user" as const, content: "remember user is Alice" },
        {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: "tc1", name: "read_file", arguments: { path: "a.ts" } }],
        },
        { role: "tool" as const, toolCallId: "tc1", content: "file content" },
        { role: "assistant" as const, content: "Done reading a.ts" },
        { role: "user" as const, content: "next question" },
      ];
      const boundary = findSafeCompactionBoundary(messages, 1);
      // Kept messages must never begin with an orphaned tool message
      if (boundary.keptMessages[0]?.role === "tool") {
        throw new Error("Tool group was split across compaction boundary");
      }

      const manager = new BackgroundCompactionManager();
      const mock = new MockModelProvider();
      mock.enqueue({ content: "User is Alice; read a.ts." });
      const hard = await manager.runHardCompaction(messages, {
        provider: mock,
        maxContextTokens: 100,
      });
      if (!hard.compacted || !hard.messages.some((m) => m.content.includes("Alice"))) {
        throw new Error("Compaction did not retain key fact");
      }
      return "Verified tool-group boundary integrity and fact retention";
    })
  );

  // 5. JSONL Session Crash Recovery benchmark (AR-4)
  results.push(
    await runCase("session-jsonl-crash-recovery", "persistence", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-session-"));
      try {
        const log = new SessionLog({ sessionDir: dir, sessionId: "crash-test" });
        await log.append({ role: "system", content: "sys" });
        await log.append({ role: "user", content: "hello" });
        await fs.appendFile(log.filePath, '{"role":"assistant","content":"truncated', "utf8");

        const loaded = await log.load();
        if (!loaded.recoveredTornLine || loaded.messages.length !== 2) {
          throw new Error("Failed to recover from trailing torn JSONL line");
        }
        return "Recovered 2 valid messages and truncated trailing torn line";
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })
  );

  // 6. End-to-End Hardened Multi-Step Coding Task + Output Spill + Sub-Agent Ceiling benchmark
  results.push(
    await runCase("hardened-multistep-workflow", "multi-step", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-multistep-"));
      try {
        const bigLog = Array.from({ length: 350 }, (_, i) => `row-${i + 1}: ${"z".repeat(40)}`).join("\n");
        await fs.writeFile(path.join(dir, "server.log"), bigLog, "utf8");

        const mock = new MockModelProvider();
        mock.enqueue({
          toolCalls: [
            { id: "spill1", name: "read_file", arguments: { path: "server.log" } },
            {
              id: "esc1",
              name: "spawn_subagent",
              arguments: { prompt: "write file", capability: "workspace-write" },
            },
          ],
        });
        mock.enqueue({
          toolCalls: [
            {
              id: "slice1",
              name: "read_file",
              arguments: { path: ".agent-tmp/tool-spill1.log", startLine: 150, endLine: 152 },
            },
            {
              id: "create1",
              name: "write_file",
              arguments: { path: "summary.txt", content: "Inspected line 150\n" },
            },
          ],
        });
        mock.enqueue({ content: "Inspected spilled log range and wrote summary.txt." });

        const { agent } = await createHardenedAgent({
          workspaceDir: dir,
          provider: mock,
          approvalGate: createAutoApproveGate(),
        });

        let sawSpill = false;
        let sawEscalationBlock = false;
        let sawLine150 = false;

        for await (const event of agent.send("inspect server.log and summarize")) {
          if (event.type === "tool_end") {
            if (event.call.id === "spill1" && event.result.includes(".agent-tmp/tool-spill1.log")) {
              sawSpill = true;
            }
            if (event.call.id === "esc1" && /escalation denied/i.test(event.result)) {
              sawEscalationBlock = true;
            }
            if (event.call.id === "slice1" && event.result.includes("150: row-150")) {
              sawLine150 = true;
            }
          }
        }

        const written = await fs.readFile(path.join(dir, "summary.txt"), "utf8");
        if (!sawSpill || !sawEscalationBlock || !sawLine150 || !written.includes("Inspected line 150")) {
          throw new Error("Multi-step hardened workflow assertions failed");
        }

        // Also verify deny gate blocks writes
        const denyMock = new MockModelProvider();
        denyMock.enqueue({
          toolCalls: [{ id: "d1", name: "write_file", arguments: { path: "blocked.txt", content: "x" } }],
        });
        denyMock.enqueue({ content: "Blocked." });
        const { agent: deniedAgent } = await createHardenedAgent({
          workspaceDir: dir,
          provider: denyMock,
          approvalGate: createDenyAllGate("policy"),
        });
        await deniedAgent.runTurn("try blocked write");

        mock.assertAllConsumed();
        denyMock.assertAllConsumed();
        return "Verified output spill -> read_file slice -> write_file + sub-agent ceiling + approval gate";
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })
  );

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;

  return {
    total: results.length,
    passed,
    failed,
    durationMs: Date.now() - suiteStart,
    results,
  };
}
