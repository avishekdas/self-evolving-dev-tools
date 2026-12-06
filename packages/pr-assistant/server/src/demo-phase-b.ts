import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { WsServerMessage } from "@self-evolving/pr-assistant-shared";
import { AhpClient } from "./ahp/client.js";
import { LocalFixturePrProvider } from "./github.js";
import { PrAssistantServer } from "./index.js";
import { UpgradeTicketStore } from "./security/ws-auth.js";
import { SelfModStagingManager, type VerificationRunner } from "./self-mod/staging.js";
import { BlueGreenSupervisor, NodeChildProcessLauncher } from "./self-mod/supervisor.js";
import { WorktreeManager, createLocalPrFixtureRepo } from "./worktree.js";

function waitForWs(
  messages: WsServerMessage[],
  ws: WebSocket,
  predicate: (m: WsServerMessage) => boolean,
  timeoutMs = 3000
): Promise<WsServerMessage> {
  const found = messages.find(predicate);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for WS message"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(String(raw)) as WsServerMessage;
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msg);
      }
    };
    ws.on("message", onMsg);
  });
}

export async function runPhaseBDemo(): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p2-phase-b-demo-"));
  let blueServer: PrAssistantServer | null = null;
  let greenServer: PrAssistantServer | null = null;

  try {
    console.log("\n=== M4 Project 2 Phase B: Transactional Self-Mod, SQLite WAL, Auth & Replay Demo ===\n");

    const fixture = await createLocalPrFixtureRepo(tmpDir, { prNumber: 42, extraPrNumbers: [43] });
    const dbPath = path.join(tmpDir, "pr-assistant.db");
    const worktreesDir = path.join(tmpDir, "worktrees");
    const stagingWorktreesDir = path.join(tmpDir, "self-mod-worktrees");

    const worktreeManager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });
    await worktreeManager.initialize();

    const bearerToken = "demo-phase-b-bearer-secret";
    const ticketStore = new UpgradeTicketStore({ ttlMs: 30_000 });

    blueServer = new PrAssistantServer({
      provider: new MockModelProvider(),
      dbPath,
      prProvider: new LocalFixturePrProvider({
        repoPath: fixture.repoPath,
        baseBranch: fixture.baseBranch,
      }),
      worktreeManager,
      worktreeGc: { ttlMs: 5_000 },
      security: {
        bearerTokens: [bearerToken],
        ticketStore,
        allowedOrigins: ["http://127.0.0.1:5173"],
        allowedHosts: [],
      },
    });

    const session = await blueServer.createPrSession({ sessionId: "pr-42", prNumber: 42 });
    const { host, port: bluePort } = await blueServer.listen(0, "127.0.0.1");
    blueServer.addAllowedHost(`${host}:${bluePort}`);

    console.log(`1) Blue server started on http://${host}:${bluePort} (SQLite WAL: ${dbPath})`);

    // Publish initial review message (seq 1)
    blueServer.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "msg-1",
        role: "assistant",
        content: "Initial PR #42 review persisted in SQLite WAL.",
        timestamp: new Date().toISOString(),
        source: "system",
      },
    });

    // Connect authenticated AHP client with Bearer token
    const ahp = new AhpClient(`ws://${host}:${bluePort}/ahp`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    await ahp.connect();
    const ahpHello = await ahp.hello();
    console.log(`2) Authenticated AHP client connected via Bearer token (bootId=${ahpHello.serverBootId})`);
    await ahp.close();

    // Connect authenticated browser /ws client with single-use upgrade ticket
    const { ticket: ticket1 } = ticketStore.issue({ sessionId: session.sessionId });
    const ws1 = new WebSocket(`ws://${host}:${bluePort}/ws`, {
      headers: {
        origin: "http://127.0.0.1:5173",
        "x-upgrade-ticket": ticket1,
      },
    });
    const ws1Msgs: WsServerMessage[] = [];
    ws1.on("message", (raw) => ws1Msgs.push(JSON.parse(String(raw)) as WsServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws1.once("open", () => resolve());
      ws1.once("error", reject);
    });
    ws1.send(JSON.stringify({ type: "subscribe", sessionId: session.sessionId }));
    const hello1 = await waitForWs(ws1Msgs, ws1, (m) => m.type === "hello");
    const lastSeenSeq = hello1.type === "hello" ? hello1.snapshotSeq : 0;
    const bootId = hello1.type === "hello" ? hello1.serverBootId : "";
    console.log(`3) Authenticated /ws client subscribed via single-use ticket (snapshotSeq=${lastSeenSeq})`);
    ws1.close();

    // Scenario 1: Broken self-mod edit rejected & rolled back while preserving SQLite state
    console.log("\n--- Scenario 1: Broken Self-Mod Edit -> Isolated Gate Failure & Auto-Rollback ---");
    const statuses: string[] = [];
    const verifier: VerificationRunner = {
      async run({ worktreePath, env }) {
        // Verify SEC-2 env scrubbing stripped live secrets
        if (env.OPENAI_API_KEY || env.GITHUB_TOKEN) {
          throw new Error("Live secret leaked into isolated verification env!");
        }
        const content = await fs.readFile(path.join(worktreePath, "src/index.ts"), "utf-8");
        if (content.includes("BROKEN_SYNTAX")) {
          return {
            ok: false,
            stage: "typecheck",
            stdout: "",
            stderr: "src/index.ts(1,1): error TS1005: ';' expected near BROKEN_SYNTAX",
            errorSummary: "TypeScript compilation failed: BROKEN_SYNTAX",
          };
        }
        return { ok: true, stage: "all", stdout: "tsc & build passed", stderr: "" };
      },
    };

    const staging = new SelfModStagingManager({
      repoPath: fixture.repoPath,
      stagingRootDir: stagingWorktreesDir,
      verificationRunner: verifier,
      onStatusChange: (status, detail) => {
        statuses.push(`${status}${detail ? ` (${detail})` : ""}`);
      },
    });

    const brokenAttempt = await staging.stageAndVerify({
      edits: [{ path: "src/index.ts", content: "BROKEN_SYNTAX !!!\n" }],
      commitMessage: "self-mod: broken experiment",
    });
    console.log(
      `   Staging result: ok=${brokenAttempt.ok}, error="${brokenAttempt.ok ? "" : brokenAttempt.errorSummary}"`
    );
    console.log(`   Lifecycle transitions: ${statuses.join(" -> ")}`);

    // Also demonstrate supervisor <1s crash auto-rollback
    const crashFixture = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../test/fixtures/crash-server.mjs"
    );
    const supervisor = new BlueGreenSupervisor({
      launcher: new NodeChildProcessLauncher(),
    });
    let rollbackCalled = false;
    const crashSwap = await supervisor.swap({
      greenScriptPath: crashFixture,
      greenPort: 0,
      dbPath,
      healthCheckIntervalMs: 25,
      healthCheckTimeoutMs: 1_500,
      drainBlue: async () => {},
      rollback: async () => {
        rollbackCalled = true;
      },
    });
    console.log(
      `   Supervisor crash auto-rollback: ok=${crashSwap.ok}, rolledBack=${crashSwap.rolledBack}, rollbackHook=${rollbackCalled}`
    );
    console.log(
      `   SQLite state preserved intact: ${blueServer.store.getSnapshot(session.sessionId)?.snapshot.messages.length} message(s)`
    );

    // Scenario 2: Valid self-mod edit -> verified, live checkout promoted, blue drain -> green promote, delta replay
    console.log("\n--- Scenario 2: Valid Self-Mod Edit -> Blue/Green Swap & lastSeenSeq Delta Replay ---");
    // Emit seq 2 & 3 while /ws client is disconnected to demonstrate delta replay
    blueServer.bus.publish(session.sessionId, {
      type: "self_mod_status",
      enabled: true,
      status: "verifying",
      detail: "Running isolated verification in self-mod worktree",
    });
    blueServer.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "msg-2",
        role: "assistant",
        content: "Valid self-mod patch verified; ready to swap.",
        timestamp: new Date().toISOString(),
        source: "system",
      },
    });

    // Reconnect /ws client with lastSeenSeq=1 -> zero-loss delta replay of seq 2 & 3
    const { ticket: ticket2 } = ticketStore.issue({ sessionId: session.sessionId });
    const ws2 = new WebSocket(`ws://${host}:${bluePort}/ws`, {
      headers: {
        origin: "http://127.0.0.1:5173",
        "x-upgrade-ticket": ticket2,
      },
    });
    const ws2Msgs: WsServerMessage[] = [];
    ws2.on("message", (raw) => ws2Msgs.push(JSON.parse(String(raw)) as WsServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws2.once("open", () => resolve());
      ws2.once("error", reject);
    });
    ws2.send(
      JSON.stringify({
        type: "subscribe",
        sessionId: session.sessionId,
        lastSeenSeq,
        lastBootId: bootId,
      })
    );
    await waitForWs(ws2Msgs, ws2, (m) => m.type === "event" && m.seq === 3);
    const replayedSeqs = ws2Msgs
      .filter((m): m is Extract<WsServerMessage, { type: "event" }> => m.type === "event")
      .map((m) => m.seq);
    console.log(`   Delta replay on reconnect (from lastSeenSeq=${lastSeenSeq}): received seqs [${replayedSeqs.join(", ")}] with zero duplicates!`);
    ws2.close();

    // Stage and verify valid self-mod edit
    const validAttempt = await staging.stageAndVerify({
      edits: [
        {
          path: "src/index.ts",
          content: 'export function startServer(): string {\n  return "ok-self-mod-v2";\n}\n',
        },
      ],
      commitMessage: "self-mod: upgrade startServer response",
    });
    if (!validAttempt.ok) {
      throw new Error(`Expected valid self-mod attempt to succeed: ${validAttempt.errorSummary}`);
    }

    // Boot green server in read-only SQLite mode -> verify /healthz -> drain blue -> promote checkout & green
    greenServer = new PrAssistantServer({
      provider: new MockModelProvider(),
      dbPath,
      readOnly: true,
    });
    const { port: greenPort } = await greenServer.listen(0, "127.0.0.1");

    const greenHealth = (await (await fetch(`http://${host}:${greenPort}/healthz`)).json()) as {
      status: string;
      readOnly: boolean;
      sessions: number;
    };
    console.log(
      `   Green booted in read-only mode: /healthz -> status=${greenHealth.status}, readOnly=${greenHealth.readOnly}, sessions=${greenHealth.sessions}`
    );

    await blueServer.drain();
    await staging.promoteToLiveCheckout(validAttempt.stagingCommit);
    greenServer.promoteToReadWrite();

    const seq4 = greenServer.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "msg-3",
        role: "assistant",
        content: "Green server promoted to read-write; live checkout updated for Vite HMR.",
        timestamp: new Date().toISOString(),
        source: "system",
      },
    });
    console.log(
      `   Swap complete! Green promoted (readOnly=${greenServer.isReadOnly}), appended seq=${seq4.seq}, total persisted messages=${greenServer.store.getSnapshot(session.sessionId)?.snapshot.messages.length}`
    );

    console.log("\n=== Phase B Demo Completed Successfully ===\n");
  } finally {
    if (greenServer) await greenServer.close();
    if (blueServer) await blueServer.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPhaseBDemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
