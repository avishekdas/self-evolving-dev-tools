import * as crypto from "node:crypto";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import {
  ApprovalGate,
  OutputGuard,
  PathJail,
  createAutoApproveGate,
  createModelProviderFromEnv,
  type ModelProvider,
} from "@self-evolving/core";
import { Agent } from "./agent.js";
import { createCompactionStrategy } from "./compaction.js";
import { BackgroundCompactionManager } from "./hardening/background-compaction.js";
import {
  PolicyCommandRunner,
  type CommandExecutor,
} from "./hardening/command-policy.js";
import { FileLockTracker } from "./hardening/file-locks.js";
import { buildBudgetedSystemPrompt } from "./hardening/memory-retriever.js";
import {
  createScopedSubagentTool,
  type SubagentCapability,
} from "./hardening/scoped-subagent.js";
import { SessionLog } from "./hardening/session-log.js";
import { createCoreTools } from "./tools/core-tools.js";
import { buildSystemPromptWithMemories, createMemoryTool } from "./tools/memory.js";
import { createSubagentTool } from "./tools/subagent.js";
import type { CompactionMode } from "./types.js";

export interface ReplOptions {
  workspaceDir: string;
  provider?: ModelProvider;
  memoryFilePath?: string;
  compactionMode?: CompactionMode;
  maxContextTokens?: number;
  allowedModels?: readonly string[];
  model?: string;
}

export interface HardenedAgentOptions extends ReplOptions {
  approvalGate?: ApprovalGate;
  commandExecutor?: CommandExecutor;
  sessionId?: string;
  sessionDir?: string;
  memoryTokenBudget?: number;
  memoryQuery?: string;
  subagentCeiling?: SubagentCapability;
  maxToolOutputChars?: number;
  softWatermark?: number;
  hardWatermark?: number;
  requireReadBeforeWrite?: boolean;
}

export interface HardenedAgentBundle {
  agent: Agent;
  pathJail: PathJail;
  approvalGate: ApprovalGate;
  outputGuard: OutputGuard;
  fileLocks: FileLockTracker;
  commandRunner: PolicyCommandRunner;
  sessionLog: SessionLog;
  backgroundCompaction: BackgroundCompactionManager;
}

export async function createConfiguredAgent(options: ReplOptions): Promise<Agent> {
  const provider = options.provider ?? createModelProviderFromEnv();
  const memoryFilePath =
    options.memoryFilePath ?? path.join(options.workspaceDir, "memories.txt");
  const systemPrompt = await buildSystemPromptWithMemories(memoryFilePath);
  const coreTools = createCoreTools(options.workspaceDir);
  const memoryTool = createMemoryTool(memoryFilePath);
  const allowedModels = options.allowedModels ?? ["gpt-5", "claude-sonnet"];

  const subagentTool = createSubagentTool({
    baseTools: coreTools,
    allowedModels,
    createSession: ({ tools, systemPrompt: childPrompt, model }) =>
      new Agent({
        provider,
        tools,
        systemPrompt: childPrompt,
        model,
      }),
  });

  return new Agent({
    provider,
    tools: [...coreTools, memoryTool, subagentTool],
    systemPrompt,
    model: options.model,
    maxContextTokens: options.maxContextTokens,
    compaction: options.compactionMode
      ? createCompactionStrategy(options.compactionMode)
      : undefined,
  });
}

export async function createHardenedAgent(
  options: HardenedAgentOptions
): Promise<HardenedAgentBundle> {
  const provider = options.provider ?? createModelProviderFromEnv();
  const memoryFilePath =
    options.memoryFilePath ?? path.join(options.workspaceDir, "memories.txt");
  const sessionDir =
    options.sessionDir ?? path.join(options.workspaceDir, ".agent-sessions");
  const sessionId = options.sessionId ?? `session-${crypto.randomUUID().slice(0, 8)}`;

  const pathJail = new PathJail(options.workspaceDir, {
    memoryFileName: path.basename(memoryFilePath),
  });
  const approvalGate = options.approvalGate ?? createAutoApproveGate();
  const outputGuard = new OutputGuard({
    workspaceDir: options.workspaceDir,
    maxChars: options.maxToolOutputChars,
  });
  const fileLocks = new FileLockTracker();
  const commandRunner = new PolicyCommandRunner({
    writeExecutor: options.commandExecutor,
    approvalGate,
  });
  const sessionLog = new SessionLog({ sessionDir, sessionId });
  const backgroundCompaction = new BackgroundCompactionManager({
    softWatermark: options.softWatermark,
    hardWatermark: options.hardWatermark,
  });

  const loaded = await sessionLog.load();
  const basePrompt = "You are a production-hardened coding assistant.";
  const systemPrompt = await buildBudgetedSystemPrompt(
    memoryFilePath,
    basePrompt,
    options.memoryQuery ?? "coding workspace tasks",
    { maxTokens: options.memoryTokenBudget ?? 512 }
  );

  const coreTools = createCoreTools(options.workspaceDir, {
    pathJail,
    fileLocks,
    approvalGate,
    commandRunner,
    requireReadBeforeWrite: options.requireReadBeforeWrite ?? true,
  });
  const memoryTool = createMemoryTool(memoryFilePath, {
    approvalGate,
    timestamped: true,
  });
  const allowedModels = options.allowedModels ?? ["gpt-5", "claude-sonnet"];

  const subagentTool = createScopedSubagentTool({
    baseTools: coreTools,
    allowedModels,
    capabilityCeiling: options.subagentCeiling ?? "read-only",
    createSession: ({ tools, systemPrompt: childPrompt, model }) =>
      new Agent({
        provider,
        tools,
        systemPrompt: childPrompt,
        model,
        outputGuard,
      }),
  });

  const initialMessages = loaded.messages.length > 0 ? loaded.messages : undefined;
  if (!initialMessages) {
    await sessionLog.append({ role: "system", content: systemPrompt });
  }

  const agent = new Agent({
    provider,
    tools: [...coreTools, memoryTool, subagentTool],
    systemPrompt,
    initialMessages,
    model: options.model,
    maxContextTokens: options.maxContextTokens,
    backgroundCompaction,
    outputGuard,
    sessionLog,
  });

  return {
    agent,
    pathJail,
    approvalGate,
    outputGuard,
    fileLocks,
    commandRunner,
    sessionLog,
    backgroundCompaction,
  };
}

export async function runRepl(options: ReplOptions): Promise<void> {
  const agent = await createConfiguredAgent(options);
  const rl = readline.createInterface({ input: defaultInput, output: defaultOutput });

  console.log(`Coding Agent Harness REPL (workspace: ${options.workspaceDir})`);
  console.log('Type your prompt, or "exit" to quit.\n');

  try {
    while (true) {
      const line = (await rl.question("> ")).trim();
      if (!line || line === "exit" || line === "quit") break;

      for await (const event of agent.send(line)) {
        if (event.type === "delta") {
          process.stdout.write(event.text);
        } else if (event.type === "tool_start") {
          console.log(`\n[tool:start] ${event.call.name}(${JSON.stringify(event.call.arguments)})`);
        } else if (event.type === "tool_end") {
          const preview = event.result.slice(0, 120).replace(/\n/g, " ");
          console.log(`[tool:end]   ${event.call.name} => ${preview}`);
        } else if (event.type === "compaction") {
          console.log(
            `\n[compaction:${event.strategy}] ${event.beforeTokens} -> ${event.afterTokens} tokens`
          );
        }
      }
      console.log("\n");
    }
  } finally {
    rl.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runRepl({
    workspaceDir: process.cwd(),
    compactionMode: (process.env.COMPACTION_MODE as CompactionMode | undefined) ?? "summarize",
    maxContextTokens: process.env.MAX_CONTEXT_TOKENS
      ? Number(process.env.MAX_CONTEXT_TOKENS)
      : undefined,
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
