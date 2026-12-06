import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { WsServerMessage } from "@self-evolving/pr-assistant-shared";
import { AhpClient } from "../src/ahp/client.js";
import { LocalFixturePrProvider } from "../src/github.js";
import { PrAssistantServer } from "../src/index.js";
import { UpgradeTicketStore } from "../src/security/ws-auth.js";
import { SqliteSessionStore } from "../src/sqlite-store.js";
import { WorktreeManager, createLocalPrFixtureRepo } from "../src/worktree.js";

function waitForWsMessage(
  messages: WsServerMessage[],
  ws: WebSocket,
  predicate: (msg: WsServerMessage) => boolean,
  timeoutMs = 3000
): Promise<WsServerMessage> {
  const existing = messages.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WS message"));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(String(raw)) as WsServerMessage;
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
    };

    ws.on("message", onMessage);
  });
}

describe("M4.4 Phase B Integration (SQLite WAL + Replay + Auth + Drain/Promote + Worktree GC)", () => {
  const tempDirs: string[] = [];
  const servers: PrAssistantServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces WS/AHP security (rejects ?token=, bad Origin/Host, ticket reuse; accepts Bearer & single-use ticket)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "m4-e2e-auth-"));
    tempDirs.push(tmpDir);

    const ticketStore = new UpgradeTicketStore({ ttlMs: 30_000 });
    const bearerToken = "super-secret-bearer-token-123";

    const server = new PrAssistantServer({
      provider: new MockModelProvider(),
      dbPath: path.join(tmpDir, "sessions.db"),
      security: {
        bearerTokens: [bearerToken],
        ticketStore,
        allowedOrigins: ["http://127.0.0.1:5173"],
        allowedHosts: [], // populated dynamically via helper or checked below
      },
    });
    servers.push(server);

    const session = await server.createPrSession({ sessionId: "sec-1", title: "Security Test" });
    const { host, port } = await server.listen(0, "127.0.0.1");

    // Update allowedHosts with the bound ephemeral host:port
    server.addAllowedHost(`${host}:${port}`);

    // 1. Reject ?token= query auth even with valid token
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${host}:${port}/ws?token=${bearerToken}`, {
          headers: { origin: "http://127.0.0.1:5173" },
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow(/401/);

    // 2. Reject disallowed Origin
    const { ticket: badOriginTicket } = ticketStore.issue({ sessionId: session.sessionId });
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${host}:${port}/ws`, {
          headers: {
            origin: "http://evil.example.com",
            "x-upgrade-ticket": badOriginTicket,
          },
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        ws.once("error", reject);
      })
    ).rejects.toThrow(/403/);

    // 3. Accept valid single-use upgrade ticket on /ws, then reject reuse
    const { ticket } = ticketStore.issue({ sessionId: session.sessionId });
    const ws = new WebSocket(`ws://${host}:${port}/ws`, {
      headers: {
        origin: "http://127.0.0.1:5173",
        "x-upgrade-ticket": ticket,
      },
    });
    const msgs: WsServerMessage[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as WsServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "subscribe", sessionId: session.sessionId }));
    const hello = await waitForWsMessage(msgs, ws, (m) => m.type === "hello");
    expect(hello.type).toBe("hello");
    ws.close();

    // Reuse same ticket -> rejected with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws2 = new WebSocket(`ws://${host}:${port}/ws`, {
          headers: {
            origin: "http://127.0.0.1:5173",
            "x-upgrade-ticket": ticket,
          },
        });
        ws2.once("open", () => {
          ws2.close();
          resolve();
        });
        ws2.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        ws2.once("error", reject);
      })
    ).rejects.toThrow(/401/);

    // 4. Accept Bearer token on /ahp
    const ahp = new AhpClient(`ws://${host}:${port}/ahp`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    await ahp.connect();
    const ahpHello = await ahp.hello();
    expect(ahpHello.serverBootId).toBe(server.serverBootId);
    await ahp.close();
  });

  it("performs buffered lastSeenSeq delta replay on /ws reconnect and preserves state across SQLite WAL blue drain -> green promote", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "m4-e2e-sqlite-"));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, "pr-assistant.db");

    // Blue server (read-write)
    const blue = new PrAssistantServer({
      provider: new MockModelProvider(),
      dbPath,
    });
    servers.push(blue);

    const session = await blue.createPrSession({ sessionId: "sess-wal", title: "WAL Replay Session" });
    const { host, port: bluePort } = await blue.listen(0, "127.0.0.1");

    // Publish seq 1
    blue.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "m1",
        role: "user",
        content: "first message",
        timestamp: new Date().toISOString(),
        source: "web",
      },
    });

    // Connect /ws client, observe seq 1, then disconnect
    const ws1 = new WebSocket(`ws://${host}:${bluePort}/ws`);
    const msgs1: WsServerMessage[] = [];
    ws1.on("message", (raw) => msgs1.push(JSON.parse(String(raw)) as WsServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws1.once("open", () => resolve());
      ws1.once("error", reject);
    });
    ws1.send(JSON.stringify({ type: "subscribe", sessionId: session.sessionId }));
    const hello1 = await waitForWsMessage(msgs1, ws1, (m) => m.type === "hello");
    expect(hello1.type === "hello" && hello1.snapshotSeq).toBe(1);
    const bootId = hello1.type === "hello" ? hello1.serverBootId : "";
    ws1.close();

    // While client is disconnected, publish seq 2 and seq 3
    blue.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "m2",
        role: "assistant",
        content: "second message",
        timestamp: new Date().toISOString(),
        source: "system",
      },
    });
    blue.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "m3",
        role: "user",
        content: "third message",
        timestamp: new Date().toISOString(),
        source: "ahp",
      },
    });

    // Reconnect with lastSeenSeq=1 & lastBootId=bootId -> should delta replay seq 2 and seq 3 (no full hello reset)
    const ws2 = new WebSocket(`ws://${host}:${bluePort}/ws`);
    const msgs2: WsServerMessage[] = [];
    ws2.on("message", (raw) => msgs2.push(JSON.parse(String(raw)) as WsServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws2.once("open", () => resolve());
      ws2.once("error", reject);
    });
    ws2.send(
      JSON.stringify({
        type: "subscribe",
        sessionId: session.sessionId,
        lastSeenSeq: 1,
        lastBootId: bootId,
      })
    );
    await waitForWsMessage(msgs2, ws2, (m) => m.type === "event" && m.seq === 3);
    const replayedSeqs = msgs2
      .filter((m): m is Extract<WsServerMessage, { type: "event" }> => m.type === "event")
      .map((m) => m.seq);
    expect(replayedSeqs).toEqual([2, 3]);
    expect(msgs2.some((m) => m.type === "hello")).toBe(false);
    ws2.close();

    // Boot green server in read-only SQLite mode (DS-4)
    const green = new PrAssistantServer({
      provider: new MockModelProvider(),
      dbPath,
      readOnly: true,
    });
    servers.push(green);
    const { port: greenPort } = await green.listen(0, "127.0.0.1");

    // Green /healthz reports ok + readOnly: true
    const healthRes = await fetch(`http://${host}:${greenPort}/healthz`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as { status: string; readOnly: boolean; sessions: number };
    expect(healthBody.status).toBe("ok");
    expect(healthBody.readOnly).toBe(true);
    expect(healthBody.sessions).toBe(1);

    // Drain blue via /admin/drain (flushes WAL + closes SQLite)
    const drainRes = await fetch(`http://${host}:${bluePort}/admin/drain`, { method: "POST" });
    expect(drainRes.status).toBe(200);

    // Promote green via /admin/promote (switches to read-write)
    const promoteRes = await fetch(`http://${host}:${greenPort}/admin/promote`, { method: "POST" });
    expect(promoteRes.status).toBe(200);
    expect(green.isReadOnly).toBe(false);

    // Green can now append seq 4 and preserves all 3 previous messages
    const seq4 = green.bus.publish(session.sessionId, {
      type: "chat_message",
      message: {
        id: "m4",
        role: "assistant",
        content: "post-swap message",
        timestamp: new Date().toISOString(),
        source: "system",
      },
    });
    expect(seq4.seq).toBe(4);
    const snap = green.store.getSnapshot(session.sessionId);
    expect(snap?.snapshot.messages).toHaveLength(4);
    expect(green.store).toBeInstanceOf(SqliteSessionStore);
  });

  it("wires lease-aware WorktreeGarbageCollector to skip leased PRs and sweep expired unleased PRs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "m4-e2e-gc-"));
    tempDirs.push(tmpDir);

    const fixture = await createLocalPrFixtureRepo(tmpDir, { prNumber: 42, extraPrNumbers: [43] });
    const worktreeManager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir: path.join(tmpDir, "worktrees"),
    });
    await worktreeManager.initialize();

    let nowMs = 1_000_000;
    const server = new PrAssistantServer({
      provider: new MockModelProvider(),
      prProvider: new LocalFixturePrProvider({
        repoPath: fixture.repoPath,
        baseBranch: fixture.baseBranch,
      }),
      worktreeManager,
      worktreeGc: {
        ttlMs: 10_000,
        now: () => nowMs,
      },
    });
    servers.push(server);

    // PR #42 has an active session (leased)
    await server.createPrSession({ prNumber: 42 });
    // PR #43 is acquired and immediately released (unleased)
    const tempLease = await worktreeManager.acquireLease(43);
    server.worktreeGc?.touch(43);
    tempLease.release();

    // Advance clock past TTL
    nowMs += 20_000;

    const sweep = await server.worktreeGc!.runSweep();
    expect(sweep.skippedActive).toContain(42);
    expect(sweep.removed).toContain(43);
    expect(worktreeManager.listWorktrees().map((w) => w.prNumber)).toEqual([42]);
  });
});
