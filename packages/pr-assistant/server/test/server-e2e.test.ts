import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { WsServerMessage } from "@self-evolving/pr-assistant-shared";
import { AhpClient } from "../src/ahp/client.js";
import { LocalFixturePrProvider } from "../src/github.js";
import { PrAssistantServer } from "../src/index.js";
import { WorktreeManager, createLocalPrFixtureRepo } from "../src/worktree.js";

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: WsServerMessage) => boolean,
  timeoutMs = 5000
): Promise<WsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMessage = (raw: Buffer | string) => {
      const parsed = JSON.parse(String(raw)) as WsServerMessage;
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

describe("M3.4 PR Assistant Server E2E (/healthz, /ws, /ahp, Agent tools)", () => {
  let tmpDir: string;
  let server: PrAssistantServer | null = null;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p2-server-e2e-"));
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("serves /healthz, syncs /ws and /ahp clients in real time during an Agent PR review, and enforces self-mod confirmation", async () => {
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

    const mockProvider = new MockModelProvider();
    mockProvider.enqueue({
      toolCalls: [
        { id: "c1", name: "inspect_diff", arguments: {} },
        {
          id: "c2",
          name: "update_diagram",
          arguments: {
            title: "PR #42 Architecture",
            nodes: [
              { id: "svc", label: "Auth Service", children: [{ id: "tok", label: "Token Validator" }] },
              { id: "db", label: "Store" },
            ],
            edges: [{ id: "e1", source: "tok", target: "db", label: "queries" }],
          },
        },
        {
          id: "c3",
          name: "update_checklist",
          arguments: {
            items: [
              { id: "chk1", label: "Diff inspected", status: "yes", note: "Looks clean" },
              { id: "chk2", label: "Tests cover edge cases", status: "pending" },
            ],
          },
        },
      ],
    });
    mockProvider.enqueue({
      content: "Reviewed PR #42 and updated the architecture diagram and checklist.",
    });

    server = new PrAssistantServer({
      provider: mockProvider,
      prProvider,
      worktreeManager,
      appSourceDir,
    });

    const session = await server.createPrSession({ prNumber: 42, title: "PR #42: Feature Update" });
    const { port, host } = await server.listen(0, "127.0.0.1");
    expect(host).toBe("127.0.0.1");
    expect(port).toBeGreaterThan(0);

    // 1. Check /healthz
    const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      status: string;
      serverBootId: string;
      sessions: number;
    };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.serverBootId).toBe(server.serverBootId);
    expect(healthJson.sessions).toBe(1);

    // 2. Connect browser /ws client
    const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });

    const helloPromise = waitForWsMessage(browserWs, (m) => m.type === "hello");
    browserWs.send(JSON.stringify({ type: "subscribe", sessionId: session.sessionId }));
    const hello = await helloPromise;
    expect(hello.type).toBe("hello");
    if (hello.type === "hello") {
      expect(hello.serverBootId).toBe(server.serverBootId);
      expect(hello.snapshot.prNumber).toBe(42);
    }

    // 3. Connect secondary AHP client to /ahp
    const ahpClient = new AhpClient(`ws://127.0.0.1:${port}/ahp`);
    await ahpClient.connect();
    const list = await ahpClient.listSessions();
    expect(list.sessions).toHaveLength(1);
    await ahpClient.subscribe(session.sessionId);

    // 4. Send prompt from AHP client -> both /ws and /ahp receive diagram_update, checklist_update, and assistant reply
    const wsDiagramPromise = waitForWsMessage(
      browserWs,
      (m) => m.type === "event" && m.event.type === "diagram_update"
    );
    const wsChecklistPromise = waitForWsMessage(
      browserWs,
      (m) => m.type === "event" && m.event.type === "checklist_update"
    );
    const ahpChecklistPromise = ahpClient.waitForEvent(
      (ev) => ev.event.type === "checklist_update"
    );
    const ahpAssistantPromise = ahpClient.waitForEvent(
      (ev) => ev.event.type === "chat_message" && ev.event.message.role === "assistant"
    );

    await ahpClient.sendPrompt(session.sessionId, "Review PR #42 and draw its architecture");

    const [wsDiagram, wsChecklist, ahpChecklist, ahpAssistant] = await Promise.all([
      wsDiagramPromise,
      wsChecklistPromise,
      ahpChecklistPromise,
      ahpAssistantPromise,
    ]);

    expect(wsDiagram.type).toBe("event");
    expect(wsChecklist.type).toBe("event");
    expect(ahpChecklist.event.type).toBe("checklist_update");
    expect(ahpAssistant.event.type).toBe("chat_message");

    // 5. Self-mod confirmation guard via /ws
    const errorPromise = waitForWsMessage(browserWs, (m) => m.type === "error");
    browserWs.send(
      JSON.stringify({
        type: "toggle_self_mod",
        sessionId: session.sessionId,
        enabled: true,
        confirmed: false,
      })
    );
    const errMsg = await errorPromise;
    expect(errMsg.type).toBe("error");

    const selfModEventPromise = waitForWsMessage(
      browserWs,
      (m) => m.type === "event" && m.event.type === "self_mod_status" && m.event.enabled === true
    );
    browserWs.send(
      JSON.stringify({
        type: "toggle_self_mod",
        sessionId: session.sessionId,
        enabled: true,
        confirmed: true,
      })
    );
    const selfModEv = await selfModEventPromise;
    expect(selfModEv.type).toBe("event");

    await ahpClient.close();
    browserWs.close();
    mockProvider.assertAllConsumed();
  });
});
