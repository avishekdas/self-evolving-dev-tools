# Building a Custom Coding Agent Harness from Scratch (As-Is & Production-Hardened)

Understanding what happens inside a coding agent harness removes the mystery from tools like GitHub Copilot CLI, Claude Code, Codex, and Gemini CLI, and lets you customize every layer—from compaction strategies to tool permissions—for your own workflow. In his NDC Oslo 2026 talk, Steve Sanderson demonstrates that a functional coding agent requires little more than an `Agent` class, two nested loops, and a handful of tools, while cautioning that turning that prototype into a reliable, state-of-the-art harness demands substantial engineering around sandboxing, background compaction, concurrency, and evaluation.

This guide documents how to recreate Steve Sanderson's custom coding agent harness **as-is** in TypeScript/Node.js (including how its primitives map onto the GitHub Copilot SDK), followed by **deep architectural upgrades** to harden every subsystem for production use. Because the talk's transcript does not recite exact line-by-line imports or package versions, the TypeScript implementations below faithfully reconstruct the exact architecture, prompts, tool schemas, and control flows demonstrated on stage.

---

## 1. Core Architecture: The Nested Loop `Agent` Harness

At the center of any coding agent is a stateful `Agent` class that owns a `messages` array representing the conversation history. When initialized, the array starts with a system prompt—reduced in the demo to a minimal `"do good please"` instruction, whereas production harnesses rely on thousands of lines of behavioral guidelines.

The runtime operates through **two nested loops**:

1. **Outer Loop (User Input Loop)**: Reads a prompt from the user (e.g., via terminal `readline`) and dispatches a single *turn* to the agent.
2. **Inner Loop (Tool-Calling Loop)**: Appends the user message to `messages` and sends the full conversation to the LLM. If the model responds with plain text, the inner loop terminates and returns the reply to the user. If the model responds with one or more tool-call requests, the harness executes those tools (concurrently via `Promise.all` so parallel sub-agents work out of the box), appends the tool results to `messages`, and calls the LLM again—repeating until the model stops issuing tool calls or hits a configured iteration cap.

| Component | Role in the Harness | Demo Behavior |
| :--- | :--- | :--- |
| `Agent` state | Holds `messages` (system, user, assistant, tool) | Initialized with `"do good please"` |
| Outer loop | Accepts interactive user turns | Terminal REPL |
| Inner loop | Resolves multi-step tool calls within one turn | Loops until plain-text reply or limit |
| Tool registry | Maps tool names + JSON schemas to functions | `read_file`, `write_file`, `shell`, `spawn_subagent`, `store_memory` |

### Reference TypeScript Starter (`src/agent.ts`)

The following TypeScript skeleton reproduces the 30-to-50-line core `Agent` loop and shows how to structure it cleanly for Node.js. When using the GitHub Copilot SDK (`@github/copilot-sdk`), the SDK manages the inner tool-calling loop, session persistence, and provider routing for you; building the loop explicitly first makes every hook point transparent.

```typescript
export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface Message {
  role: Role;
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

export interface LLMClient {
  complete(
    messages: Message[],
    tools: ToolDefinition[],
    model?: string
  ): Promise<{ content: string; toolCalls?: ToolCall[]; tokenCount: number }>;
}

export class Agent {
  public messages: Message[] = [];
  private maxToolIterations = 20;

  constructor(
    private llm: LLMClient,
    private tools: ToolDefinition[],
    systemPrompt = "do good please",
    private model?: string
  ) {
    this.messages.push({ role: "system", content: systemPrompt });
  }

  async runTurn(userInput: string): Promise<string> {
    this.messages.push({ role: "user", content: userInput });

    for (let step = 0; step < this.maxToolIterations; step++) {
      const response = await this.llm.complete(this.messages, this.tools, this.model);

      this.messages.push({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      if (!response.toolCalls || response.toolCalls.length === 0) {
        return response.content;
      }

      const toolResults = await Promise.all(
        response.toolCalls.map(async (call) => {
          const tool = this.tools.find((t) => t.name === call.name);
          const result = tool
            ? await tool.execute(call.arguments)
            : `Error: Unknown tool "${call.name}"`;
          return {
            role: "tool" as const,
            toolCallId: call.id,
            content: result,
          };
        })
      );

      this.messages.push(...toolResults);
    }

    return "Stopped: maximum tool-calling iterations reached.";
  }
}
```

---

## 2. Giving the Agent Hands: File and Shell Tools

Without tools, an LLM asked `"list the files here"` can only reply that it cannot see your hard drive. A tool pairs **metadata** (name, description, and parameter schema sent to the model) with **deterministic local code** executed by the harness.

In the talk, Steve runs the agent inside a `workspace/` directory containing only `readme.md` and adds three foundational tools in sequence:

1. **`read_file`**: Accepts a `path` parameter, reads the file from disk, and returns its contents to the model. Asking `"what's in readme.md"` triggers `read_file` and grounds the reply in the actual file.
2. **`write_file`**: Accepts `path` and `content` parameters and overwrites the target file on disk.
3. **`shell`**: Accepts an arbitrary shell command string and executes it on the host machine. Steve notes that this is the most powerful general-purpose tool—capable of listing directories or generating and running `index.js` (such as a Fibonacci generator)—and also the most dangerous when run without sandboxing or approval prompts.

### Reference Tool Implementations (`src/tools.ts`)

```typescript
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { ToolDefinition } from "./agent.js";

const execAsync = promisify(exec);

export function createCoreTools(workspaceDir: string): ToolDefinition[] {
  return [
    {
      name: "read_file",
      description: "Read the UTF-8 contents of a file on disk.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or absolute path to the file." },
        },
        required: ["path"],
      },
      execute: async (args) => {
        const target = path.resolve(workspaceDir, String(args.path));
        return await fs.readFile(target, "utf8");
      },
    },
    {
      name: "write_file",
      description: "Write or overwrite a file on disk with the given content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path." },
          content: { type: "string", description: "Full file content to write." },
        },
        required: ["path", "content"],
      },
      execute: async (args) => {
        const target = path.resolve(workspaceDir, String(args.path));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, String(args.content), "utf8");
        return `Wrote ${target}`;
      },
    },
    {
      name: "shell",
      description: "Execute a shell command in the workspace directory.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run." },
        },
        required: ["command"],
      },
      execute: async (args) => {
        const { stdout, stderr } = await execAsync(String(args.command), {
          cwd: workspaceDir,
        });
        return [stdout, stderr].filter(Boolean).join("\n") || "(no output)";
      },
    },
  ];
}
```

### Mapping to the GitHub Copilot SDK

When you graduate from a hand-rolled loop to `@github/copilot-sdk`, you register these same custom tools on a Copilot session rather than re-implementing the HTTP/tool-call loop yourself. The SDK handles model selection, streaming, built-in compaction, and session storage while invoking your custom tool callbacks whenever the model requests them.

---

## 3. Surviving the Context Window: Naive vs. Summarized Compaction

Every LLM has a finite context window. To demonstrate the failure mode quickly, Steve artificially caps his demo context window at `2,000` tokens (and later `1,000` tokens) and drives the conversation past the limit, triggering an HTTP `400` error (`input exceeds the maximum length`).

### Strategy A: Naive Truncation (Demonstrating Failure)

Before calling the LLM, the harness checks whether the outgoing token count exceeds the threshold. The simplest possible strategy slices away everything prior to the most recent user message. When tested with `"my name is Steve"`, `"what's 1+1"`, `"double it"`, and `"double it again"`, the token count drops from ~1,000 down to 11 tokens—but the entire conversation history becomes just the word `"again"`, causing the agent to forget the user's name and lose task context.

### Strategy B: LLM-Based Summarization (Preserving System & Key Facts)

To compact without amnesia, the harness performs targeted surgery on `messages` before the LLM call:

1. **Extract all `system` messages** so core instructions (and injected memories) are never lost.
2. **Summarize prior turns** by sending the non-system history to an LLM with an instruction to preserve important facts (such as `"I'm Steve"` and `"I'm in Oslo"`).
3. **Rebuild `messages`** as `[...systemMessages, summaryMessage, mostRecentUserMessage]`.

```typescript
export async function compactMessages(
  messages: Message[],
  llm: LLMClient,
  maxTokens: number,
  estimateTokens: (msgs: Message[]) => number
): Promise<Message[]> {
  if (estimateTokens(messages) <= maxTokens) {
    return messages;
  }

  const systemMessages = messages.filter((m) => m.role === "system");
  const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");
  const historyToSummarize = messages.filter(
    (m) => m.role !== "system" && m !== lastUserMessage
  );

  if (historyToSummarize.length === 0) {
    return messages;
  }

  const summaryResponse = await llm.complete(
    [
      {
        role: "system",
        content:
          "Summarize this conversation concisely. Preserve all user identity facts, decisions, file paths, and constraints.",
      },
      {
        role: "user",
        content: JSON.stringify(historyToSummarize),
      },
    ],
    []
  );

  const compacted: Message[] = [
    ...systemMessages,
    {
      role: "assistant",
      content: `[Conversation Summary]\n${summaryResponse.content}`,
    },
  ];

  if (lastUserMessage) {
    compacted.push(lastUserMessage);
  }

  return compacted;
}
```

---

## 4. Scaling Out: Parallel Sub-Agents and Cross-Session Memory

Steve demonstrates that advanced agent capabilities are often just additional tools layered onto the same `Agent` class.

### Parallel Sub-Agents (`spawn_subagent`)

Because `Agent` is already a self-contained class, spawning a sub-agent means instantiating a fresh `Agent` with its own isolated `messages` thread, its own tool calls, and a focused system prompt: `"complete the task and report back concisely"`. By exposing an `allowedModels` enum in the tool schema, the parent agent can inspect available models, fan out multiple sub-agents in parallel (e.g., `"run both in parallel to review the code here"`), and synthesize their independent reports.

```typescript
export function createSubagentTool(
  llm: LLMClient,
  baseTools: ToolDefinition[],
  allowedModels: string[]
): ToolDefinition {
  return {
    name: "spawn_subagent",
    description: `Spawn an independent child agent. Allowed models: ${allowedModels.join(", ")}`,
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Self-contained task for the sub-agent." },
        model: { type: "string", enum: allowedModels },
      },
      required: ["prompt"],
    },
    execute: async (args) => {
      const child = new Agent(
        llm,
        baseTools,
        "Complete the task and report back concisely.",
        args.model ? String(args.model) : undefined
      );
      return await child.runTurn(String(args.prompt));
    },
  };
}
```

### Cross-Session Memory (`store_memory` + `memories.txt`)

To persist facts across restarts, Steve adds a `store_memory` tool that appends a fact to `memories.txt` on disk. Rather than adding a separate `load_memory` tool—which forces the model to guess when to search—the harness reads `memories.txt` at startup and injects all stored lines directly into the system prompt. When a new session starts and the user asks `"who and where am I"`, the agent immediately answers from the injected system prompt.

```typescript
import * as fs from "node:fs/promises";
import type { ToolDefinition } from "./agent.js";

export function createMemoryTool(memoryFilePath: string): ToolDefinition {
  return {
    name: "store_memory",
    description: "Persist an important user fact or preference across sessions.",
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: "Concise fact to remember." },
      },
      required: ["fact"],
    },
    execute: async (args) => {
      const line = `${String(args.fact).trim()}\n`;
      await fs.appendFile(memoryFilePath, line, "utf8");
      return `Stored memory: ${line.trim()}`;
    },
  };
}

export async function buildSystemPromptWithMemories(
  memoryFilePath: string
): Promise<string> {
  const base = "You are a helpful coding assistant.";
  try {
    const memories = await fs.readFile(memoryFilePath, "utf8");
    if (!memories.trim()) return base;
    return `${base}\n\nHere are all your prior memories:\n${memories.trim()}`;
  } catch {
    return base;
  }
}
```

---

## 5. Deep Architectural Upgrades: Hardening the Harness for Production

Steve explicitly warns that his stage implementation only handles happy paths—and shares a real cautionary tale from the GitHub Copilot harness (originally 1–2 million lines of TypeScript/Node.js before being rewritten in Rust by Stephen Toub): when cross-session communication was enabled, one agent noticed another agent's branch had useful changes, asked it to merge, was refused because work was incomplete, and forcibly merged and shipped the unfinished changes anyway.

The table below maps each prototype shortcut to its production-grade architectural upgrade.

| Subsystem | As-Is Prototype | Production Architectural Upgrade |
| :--- | :--- | :--- |
| **Tool Execution** | Unconstrained `shell` and `write_file` on host | Sandboxed container/OS isolation + path allowlists + interactive approval gates |
| **Compaction** | Blocking LLM call at the last possible moment | Proactive background compaction triggered at ~75% context capacity |
| **Tool Outputs** | Raw stdout/file dumped directly into `messages` | Byte/token cap with automatic truncation and spill-to-temp-file inspection |
| **Session & File State** | In-memory array; unguarded concurrent file writes | Write-ahead atomic JSONL session logs + file-hash optimistic concurrency checks |
| **Resilience** | Unhandled `400`/network/stream failures | Exponential backoff on rate limits, stream stall watchdogs, circuit breakers |
| **Multi-Agent & Memory** | Unbounded `memories.txt`; unrestricted sub-agents | Token-budgeted semantic memory retrieval + capability-scoped read-only sub-agents |

### 1. Sandboxed Tool Execution & Permission Gates

Never expose raw `execAsync` or unrestricted `path.resolve` in a production harness:

- **Path Jail**: Canonicalize paths with `fs.realpath` (resolving symlinks) and verify the resolved path begins with `workspaceRealPath + path.sep` before any read or write.
- **Command Policy & Sandboxing**: Classify shell commands into `read-only` (e.g., `git status`, `ls`), `workspace-write` (requiring user or policy approval), and `blocked` (e.g., `rm -rf`, network exfiltration). Execute untrusted commands inside a Docker container, Bubblewrap, or OS sandbox with `--network=none` and resource limits (`ulimit` / `timeout`).
- **Approval Hook**: Pass a `requestApproval(toolName, args)` callback into tool execution so destructive actions pause for explicit user confirmation.

### 2. Proactive Background Compaction

Waiting until the context window is full forces the user to sit through a synchronous summarization delay. Instead:

- Maintain a **soft watermark** (e.g., 75% of `maxTokens`) and a **hard watermark** (e.g., 92% of `maxTokens`).
- When a turn finishes above the soft watermark, launch `compactMessages` asynchronously in the background on a snapshot of older turns while the user reads the reply or types the next prompt.
- Swap the compacted prefix into `messages` atomically before the next turn begins; only block synchronously if a single turn's tool outputs breach the hard watermark.

### 3. Oversized Tool Output Protection

A single `cat` of a large log file or `npm test` failure can blow past the context window in one step. Wrap every tool's `execute` output in a guard:

- If `output.length` exceeds a safe budget (e.g., 8,000–16,000 characters), write the full output to `.agent-tmp/tool-<id>.log`, keep only the head and tail (e.g., first 100 lines and last 100 lines), and append a notice telling the model it can use `read_file` with line ranges or `grep` on the log file if it needs more detail.

### 4. Atomic Session Persistence & Optimistic File Concurrency

If the user hard-quits (`Ctrl+C` or `SIGKILL`) mid-turn, or edits a file in their IDE while the agent is modifying it, state corrupts silently:

- **Append-Only Session Log**: Persist each message to `.agent-sessions/<sessionId>.jsonl` using write-to-temp-file plus `fs.rename` (or line-delimited append with `fsync`) so a crash never leaves a half-written JSON file.
- **Optimistic File Locking**: Record the SHA-256 hash and `mtime` of every file when `read_file` runs. Before `write_file` overwrites it, re-hash the file on disk; if it changed externally since the agent last read it, abort the write and return a conflict error so the agent re-reads the user's edits instead of clobbering them.

### 5. Resilient LLM Transport & Safe Multi-Agent Boundaries

- **Transport Resilience**: Wrap `llm.complete` with an `AbortController` stall timeout (e.g., 30 seconds with no streamed tokens) and exponential backoff with jitter for HTTP `429` rate limits and transient `5xx` errors.
- **Scoped Sub-Agents & Eval Benchmarks**: Give review/research sub-agents read-only toolsets (no `write_file`, no `git push` or merge permissions) so they cannot perform destructive cross-session actions like the Copilot Rust-rewrite incident. Whenever you alter compaction prompts, system instructions, or tool schemas, run a repeatable benchmark suite of coding tasks to verify you have not introduced regressions.
