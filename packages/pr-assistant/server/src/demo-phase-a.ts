import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { WsServerMessage } from "@self-evolving/pr-assistant-shared";
import { AhpClient } from "./ahp/client.js";
import { LocalFixturePrProvider } from "./github.js";
import { PrAssistantServer } from "./index.js";
import { WorktreeManager, createLocalPrFixtureRepo } from "./worktree.js";

export async function runPhaseADemo(): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p2-phase-a-demo-"));
  let server: PrAssistantServer | null = null;

  try {
    console.log("\n=== M3 Project 2 Phase A: PR Review Assistant + ELK + AHP Demo ===\n");

    const fixture = await createLocalPrFixtureRepo(tmpDir, { prNumber: 42 });
    const worktreesDir = path.join(tmpDir, "worktrees");
    const appSourceDir = path.join(tmpDir, "app-src");
    await fs.mkdir(appSourceDir, { recursive: true });

    const worktreeManager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });
    await worktreeManager.initialize();

    const prProvider = new LocalFixturePrProvider({
      repoPath: fixture.repoPath,
      baseBranch: fixture.baseBranch,
    });

    const mock = new MockModelProvider();
    mock.enqueue({
      toolCalls: [
        { id: "d1", name: "inspect_diff", arguments: {} },
        {
          id: "d2",
          name: "update_diagram",
          arguments: {
            title: "PR #42 Component Architecture",
            nodes: [
              {
                id: "core",
                label: "Core Module",
                children: [
                  { id: "parser", label: "Parser", status: "modified" },
                  { id: "validator", label: "Validator", status: "added" },
                ],
              },
              { id: "cli", label: "CLI Entrypoint", status: "unchanged" },
            ],
            edges: [
              { id: "e1", source: "cli", target: "parser", label: "parses input" },
              { id: "e2", source: "parser", target: "validator", label: "validates AST" },
            ],
          },
        },
        {
          id: "d3",
          name: "update_checklist",
          arguments: {
            items: [
              { id: "arch", label: "Architecture changes clearly explained", status: "yes", note: "ELK diagram updated" },
              { id: "tests", label: "Adequate automated test coverage", status: "yes", note: "Unit tests included" },
              { id: "security", label: "No security or injection regressions", status: "yes", note: "No shell interpolation" },
            ],
          },
        },
      ],
    });
    mock.enqueue({
      content: "PR #42 review complete: ELK architecture diagram rendered and all 3 checklist criteria marked green.",
    });

    server = new PrAssistantServer({
      provider: mock,
      prProvider,
      worktreeManager,
      appSourceDir,
    });

    const session = await server.createPrSession({ prNumber: 42 });
    const { host, port } = await server.listen(0, "127.0.0.1");
    console.log(`1) Server listening on http://${host}:${port} (serverBootId=${server.serverBootId})`);
    console.log(`   Checked out PR #42 worktree: ${session.worktreePath}`);

    // Connect browser /ws client
    const browserEvents: WsServerMessage[] = [];
    const ws = new WebSocket(`ws://${host}:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      browserEvents.push(JSON.parse(String(raw)) as WsServerMessage);
    });
    ws.send(JSON.stringify({ type: "subscribe", sessionId: session.sessionId }));

    // Connect secondary AHP client (simulating VS Code / CLI remote client)
    const ahp = new AhpClient(`ws://${host}:${port}/ahp`);
    await ahp.connect();
    const hello = await ahp.hello();
    console.log(`2) Secondary AHP client connected (protocol=${hello.protocol})`);

    await ahp.subscribe(session.sessionId);
    await ahp.registerTools(
      [{ name: "get_editor_context", description: "Return active VS Code file", inputSchema: { type: "object" } }],
      async () => "activeFile=src/parser.ts:42"
    );
    const activeCtx = await server.ahpServer.invokeClientTool(
      session.sessionId,
      "client.get_editor_context",
      {}
    );
    console.log(`3) Bidirectional AHP client tool tunnel -> client.get_editor_context: "${activeCtx}"`);

    const donePromise = ahp.waitForEvent(
      (ev) => ev.event.type === "chat_message" && ev.event.message.role === "assistant"
    );
    await ahp.sendPrompt(session.sessionId, "Review PR #42 and update the diagram and checklist");
    const assistantMsg = await donePromise;

    if (assistantMsg.event.type === "chat_message") {
      console.log(`4) Real-time multi-client sync -> Assistant: ${assistantMsg.event.message.content}`);
    }
    console.log(`   Browser /ws received ${browserEvents.length} synchronized messages (hello + diagram + checklist + chat)`);

    // Demonstrate explicit self-mod confirmation
    ws.send(
      JSON.stringify({
        type: "toggle_self_mod",
        sessionId: session.sessionId,
        enabled: true,
        confirmed: true,
      })
    );
    const selfModEv = await ahp.waitForEvent((ev) => ev.event.type === "self_mod_status");
    if (selfModEv.event.type === "self_mod_status") {
      console.log(`5) Explicit self-mod mode enabled: enabled=${selfModEv.event.enabled}, status=${selfModEv.event.status}`);
    }

    await ahp.close();
    ws.close();
    mock.assertAllConsumed();
    console.log("\n=== M3 Project 2 Phase A Demo Complete ===\n");
  } finally {
    if (server) {
      await server.close();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPhaseADemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
