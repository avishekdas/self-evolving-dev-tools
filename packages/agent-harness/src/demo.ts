import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MockModelProvider } from "@self-evolving/core";
import { createConfiguredAgent } from "./repl.js";

export async function runPhaseADemo(): Promise<void> {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-phase-a-demo-"));
  const memoryFilePath = path.join(workspaceDir, "memories.txt");

  try {
    await fs.writeFile(
      path.join(workspaceDir, "readme.md"),
      "# NDC Oslo 2026 Demo\nWelcome to Steve's coding agent workspace.\n",
      "utf8"
    );

    console.log(`\n=== M1 Project 1 Phase A Demo (workspace: ${workspaceDir}) ===\n`);

    // 1. Read file + Write & Run Fibonacci index.js
    const mock1 = new MockModelProvider();
    mock1.enqueue({
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "readme.md" } }],
    });
    mock1.enqueue({
      content: "readme.md says: NDC Oslo 2026 Demo — Welcome to Steve's coding agent workspace.",
    });
    mock1.enqueue({
      toolCalls: [
        {
          id: "c2",
          name: "write_file",
          arguments: {
            path: "index.js",
            content:
              "const fib = [0, 1]; for (let i = 2; i < 8; i++) fib.push(fib[i-1] + fib[i-2]); console.log(fib.join(', '));\n",
          },
        },
        { id: "c3", name: "shell", arguments: { command: "node index.js" } },
      ],
    });
    mock1.enqueue({ content: "Created and ran index.js! Output: 0, 1, 1, 2, 3, 5, 8, 13" });

    // 2. Parallel 2-model code review sub-agents
    mock1.route(
      (req) => req.options?.model === "gpt-5",
      { content: "[gpt-5 review] Fibonacci loop is clean and O(n)." },
      { once: true }
    );
    mock1.route(
      (req) => req.options?.model === "claude-sonnet",
      { content: "[claude-sonnet review] Suggest adding input validation for n." },
      { once: true }
    );
    mock1.enqueue({
      toolCalls: [
        {
          id: "c4",
          name: "spawn_subagent",
          arguments: { prompt: "Review index.js", model: "gpt-5" },
        },
        {
          id: "c5",
          name: "spawn_subagent",
          arguments: { prompt: "Review index.js", model: "claude-sonnet" },
        },
      ],
    });
    mock1.enqueue({
      content:
        "Synthesized parallel review: gpt-5 says O(n) loop is clean; claude-sonnet suggests validating n.",
    });

    // 3. Store cross-session memory
    mock1.enqueue({
      toolCalls: [
        { id: "c6", name: "store_memory", arguments: { fact: "User is Steve in Oslo" } },
      ],
    });
    mock1.enqueue({ content: "Remembered that you are Steve in Oslo!" });

    const agent1 = await createConfiguredAgent({
      workspaceDir,
      memoryFilePath,
      provider: mock1,
      allowedModels: ["gpt-5", "claude-sonnet"],
    });

    console.log("1) Read file:", await agent1.runTurn("what's in readme.md"));
    console.log("2) Write & run Fibonacci:", await agent1.runTurn("create and run fibonacci index.js"));
    console.log("3) Parallel sub-agents:", await agent1.runTurn("run both models in parallel to review index.js"));
    console.log("4) Store memory:", await agent1.runTurn("remember I'm Steve in Oslo"));

    // 4. Compaction Demo (1,000-token cap with SummarizeCompactionStrategy)
    const mockCompact = new MockModelProvider();
    mockCompact.route(
      (req) => req.messages[0]?.content.includes("Summarize the conversation") === true,
      { content: "User is Steve in Oslo. Computed 1+1=2 and doubled to 4." },
      { once: true }
    );
    mockCompact.enqueue({ content: "Nice to meet you, Steve in Oslo! " + "context ".repeat(120) });
    mockCompact.enqueue({ content: "After compaction, I still remember you are Steve in Oslo!" });

    const compactAgent = await createConfiguredAgent({
      workspaceDir,
      memoryFilePath,
      provider: mockCompact,
      compactionMode: "summarize",
      maxContextTokens: 150,
    });
    await compactAgent.runTurn("my name is Steve and I'm in Oslo");
    console.log("5) Summarized compaction:", await compactAgent.runTurn("who am I?"));

    // 5. Cross-session restart memory injection
    const mock2 = new MockModelProvider();
    mock2.route(
      (req) => req.messages[0]?.content.includes("User is Steve in Oslo") === true,
      { content: "From my injected memories, you are Steve and you're in Oslo!" },
      { once: true }
    );
    const agent2 = await createConfiguredAgent({
      workspaceDir,
      memoryFilePath,
      provider: mock2,
    });
    console.log("6) New session memory:", await agent2.runTurn("who and where am I?"));

    mock1.assertAllConsumed();
    mockCompact.assertAllConsumed();
    mock2.assertAllConsumed();
    console.log("\n=== M1 Project 1 Phase A Demo Complete ===\n");
  } finally {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPhaseADemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
