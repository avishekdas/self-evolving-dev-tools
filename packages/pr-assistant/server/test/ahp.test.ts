import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DefaultSessionEventBus,
  InMemorySessionStore,
} from "../src/session-store.js";
import {
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  namespaceClientToolName,
  resolveSessionIdFromRequest,
} from "../src/ahp/protocol.js";
import { AhpServer } from "../src/ahp/server.js";
import { AhpClient } from "../src/ahp/client.js";

describe("InMemorySessionStore & DefaultSessionEventBus", () => {
  it("tracks monotonic seq, applies snapshot updates, and enforces bounded event retention", () => {
    const store = new InMemorySessionStore({ maxRetainedEvents: 3 });
    const created = store.createSession({
      sessionId: "sess-1",
      title: "PR #42: Refactor auth",
      prNumber: 42,
    });

    expect(created.sessionId).toBe("sess-1");
    expect(created.title).toBe("PR #42: Refactor auth");
    expect(created.selfModEnabled).toBe(false);
    expect(created.selfModStatus).toBe("idle");

    const e1 = store.appendEvent("sess-1", {
      type: "diagram_update",
      diagram: {
        title: "Auth Flow",
        nodes: [{ id: "n1", label: "Gateway" }],
        edges: [],
      },
    });
    const e2 = store.appendEvent("sess-1", {
      type: "checklist_update",
      checklist: {
        items: [{ id: "c1", label: "Tests pass", status: "yes" }],
      },
    });
    const e3 = store.appendEvent("sess-1", {
      type: "chat_message",
      message: {
        id: "m1",
        role: "user",
        content: "Review auth changes",
        timestamp: "2026-12-06T00:00:00Z",
        source: "ahp",
      },
    });
    const e4 = store.appendEvent("sess-1", {
      type: "self_mod_status",
      enabled: true,
      status: "staging",
      detail: "Applying patch",
    });

    expect([e1.seq, e2.seq, e3.seq, e4.seq]).toEqual([1, 2, 3, 4]);

    const snap = store.getSnapshot("sess-1");
    expect(snap).not.toBeNull();
    expect(snap!.snapshotSeq).toBe(4);
    expect(snap!.minRetainedSeq).toBe(2);
    expect(snap!.snapshot.diagram.title).toBe("Auth Flow");
    expect(snap!.snapshot.checklist.items).toHaveLength(1);
    expect(snap!.snapshot.messages).toHaveLength(1);
    expect(snap!.snapshot.selfModEnabled).toBe(true);
    expect(snap!.snapshot.selfModStatus).toBe("staging");

    const since1 = store.getEventsSince("sess-1", 1);
    expect(since1.map((e) => e.seq)).toEqual([2, 3, 4]);

    const updated = store.updateSnapshot("sess-1", (s) => ({
      ...s,
      title: "Updated title",
    }));
    expect(updated.title).toBe("Updated title");
    expect(store.listSessions()).toEqual([
      {
        sessionId: "sess-1",
        title: "Updated title",
        prNumber: 42,
        selfModEnabled: true,
        seq: 4,
      },
    ]);
  });

  it("fans out published events to all session subscribers and supports unsubscribe", () => {
    const store = new InMemorySessionStore();
    store.createSession({ sessionId: "sess-bus", title: "Bus Test" });
    const bus = new DefaultSessionEventBus(store);

    expect(bus.serverBootId).toBeTruthy();

    const receivedA: number[] = [];
    const receivedB: number[] = [];
    const unsubA = bus.subscribe("sess-bus", (ev) => receivedA.push(ev.seq));
    const unsubB = bus.subscribe("sess-bus", (ev) => receivedB.push(ev.seq));

    bus.publish("sess-bus", {
      type: "tool_activity",
      toolName: "read_file",
      phase: "start",
    });
    unsubA();
    bus.publish("sess-bus", {
      type: "tool_activity",
      toolName: "read_file",
      phase: "end",
    });
    unsubB();

    expect(receivedA).toEqual([1]);
    expect(receivedB).toEqual([1, 2]);
  });
});

describe("AHP protocol helpers", () => {
  it("namespaces client tool names with client. prefix", () => {
    expect(namespaceClientToolName("get_active_file")).toBe(
      "client.get_active_file"
    );
    expect(namespaceClientToolName("client.get_active_file")).toBe(
      "client.get_active_file"
    );
  });

  it("resolves sessionId from channel URIs and falls back to params.sessionId", () => {
    expect(
      resolveSessionIdFromRequest({
        channel: "ahp-session:/pr-101",
      })
    ).toBe("pr-101");
    expect(
      resolveSessionIdFromRequest({
        channel: "ahp-chat:/pr-202",
      })
    ).toBe("pr-202");
    expect(
      resolveSessionIdFromRequest({
        params: { sessionId: "pr-303" },
      })
    ).toBe("pr-303");
    expect(
      resolveSessionIdFromRequest({
        channel: "ahp-invalid://bad",
        params: { sessionId: "pr-303" },
      })
    ).toBeNull();
  });
});

describe("AhpServer & AhpClient (WebSocket JSON-RPC 2.0)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startTestServer(
    overrides?: Partial<ConstructorParameters<typeof AhpServer>[0]>
  ) {
    const store = new InMemorySessionStore();
    const bus = new DefaultSessionEventBus(store);
    const server = new AhpServer({
      store,
      bus,
      ...overrides,
    });
    const addr = await server.listen(0, "127.0.0.1");
    cleanups.push(() => server.close());
    return { store, bus, server, url: addr.url };
  }

  async function connectClient(url: string) {
    const client = new AhpClient(url);
    await client.connect();
    cleanups.push(() => client.close());
    return client;
  }

  it("handles ahp/hello with serverBootId and supported channel URIs", async () => {
    const { bus, url } = await startTestServer();
    const client = await connectClient(url);

    const hello = await client.hello();
    expect(hello.serverBootId).toBe(bus.serverBootId);
    expect(hello.protocol).toBe("ahp-jsonrpc-2.0");
    expect(hello.channels).toEqual([
      "ahp-root://",
      "ahp-session:/<id>",
      "ahp-chat:/<id>",
    ]);
  });

  it("routes sessions/list, sessions/subscribe, and sessions/prompt via AHP channel URIs", async () => {
    const onPrompt = vi.fn().mockResolvedValue(undefined);
    const { store, bus, url } = await startTestServer({ onPrompt });
    store.createSession({
      sessionId: "pr-7",
      title: "Add AHP transport",
      prNumber: 7,
    });

    const client = await connectClient(url);
    const listed = await client.listSessions();
    expect(listed.serverBootId).toBe(bus.serverBootId);
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]!.sessionId).toBe("pr-7");

    const sub = await client.subscribe("pr-7");
    expect(sub.serverBootId).toBe(bus.serverBootId);
    expect(sub.snapshot.sessionId).toBe("pr-7");
    expect(sub.snapshotSeq).toBe(0);

    const chatEventPromise = client.waitForEvent(
      (ev) => ev.event.type === "chat_message"
    );

    const promptRes = await client.sendPrompt("pr-7", "Check error handling");
    expect(promptRes.accepted).toBe(true);
    expect(promptRes.seq).toBe(1);
    expect(onPrompt).toHaveBeenCalledWith(
      "pr-7",
      "Check error handling",
      "ahp"
    );

    const received = await chatEventPromise;
    expect(received.channel).toBe("ahp-session:/pr-7");
    expect(received.seq).toBe(1);
    expect(received.event.type).toBe("chat_message");
    if (received.event.type === "chat_message") {
      expect(received.event.message.content).toBe("Check error handling");
      expect(received.event.message.source).toBe("ahp");
    }

    // Unknown method returns JSON-RPC METHOD_NOT_FOUND
    await expect(client.request("nonexistent/method")).rejects.toMatchObject({
      code: METHOD_NOT_FOUND,
    });

    // Invalid channel on sessions/subscribe returns INVALID_PARAMS
    await expect(
      client.request("sessions/subscribe", {}, "invalid-channel://foo")
    ).rejects.toMatchObject({
      code: INVALID_PARAMS,
    });
  });

  it("broadcasts checklist_update and sessions/prompt in real time to multiple subscribed clients", async () => {
    const { store, bus, url } = await startTestServer();
    store.createSession({ sessionId: "pr-99", title: "Multi-client sync" });

    const client1 = await connectClient(url);
    const client2 = await connectClient(url);

    await client1.subscribe("pr-99");
    await client2.subscribe("pr-99");

    const c1Checklist = client1.waitForEvent(
      (ev) => ev.event.type === "checklist_update"
    );
    const c2Checklist = client2.waitForEvent(
      (ev) => ev.event.type === "checklist_update"
    );

    bus.publish("pr-99", {
      type: "checklist_update",
      checklist: {
        items: [{ id: "sec", label: "No secrets leaked", status: "yes" }],
      },
    });

    const [ev1, ev2] = await Promise.all([c1Checklist, c2Checklist]);
    expect(ev1.seq).toBe(1);
    expect(ev2.seq).toBe(1);

    const c1Prompt = client1.waitForEvent(
      (ev) => ev.event.type === "chat_message"
    );
    const c2Prompt = client2.waitForEvent(
      (ev) => ev.event.type === "chat_message"
    );

    await client1.sendPrompt("pr-99", "Looks good to me");

    const [p1, p2] = await Promise.all([c1Prompt, c2Prompt]);
    expect(p1.seq).toBe(2);
    expect(p2.seq).toBe(2);
    if (p2.event.type === "chat_message") {
      expect(p2.event.message.content).toBe("Looks good to me");
    }

    // Unsubscribing client2 stops future deliveries to client2
    await client2.unsubscribe("pr-99");
    const c2EventsAfterUnsub: number[] = [];
    client2.onEvent((ev) => c2EventsAfterUnsub.push(ev.seq));
    const c1Next = client1.waitForEvent((ev) => ev.seq === 3);

    bus.publish("pr-99", {
      type: "tool_activity",
      toolName: "git_diff",
      phase: "start",
    });

    await c1Next;
    expect(c2EventsAfterUnsub).toEqual([]);
  });

  it("tunnels bidirectional client.<tool> invocations and caps output at maxToolOutputChars", async () => {
    const { store, server, url } = await startTestServer({
      maxToolOutputChars: 120,
    });
    store.createSession({ sessionId: "pr-tool", title: "Tool Tunnel" });

    const client = await connectClient(url);
    await client.subscribe("pr-tool");

    const reg = await client.registerTools(
      [
        {
          name: "get_active_file",
          description: "Returns the active editor file",
          inputSchema: {
            type: "object",
            properties: {
              verbose: { type: "boolean" },
            },
          },
        },
      ],
      async (toolName, args) => {
        if (toolName === "get_active_file") {
          if (args.verbose) {
            return "X".repeat(500);
          }
          return `active:src/index.ts (line=${String(args.line ?? 1)})`;
        }
        throw new Error(`Unknown tool: ${toolName}`);
      }
    );

    expect(reg.registered).toEqual(["client.get_active_file"]);
    expect(server.getRegisteredClientTools().map((t) => t.name)).toEqual([
      "client.get_active_file",
    ]);

    const normalOutput = await server.invokeClientTool(
      "pr-tool",
      "client.get_active_file",
      { line: 42 }
    );
    expect(normalOutput).toBe("active:src/index.ts (line=42)");

    const cappedOutput = await server.invokeClientTool(
      "pr-tool",
      "client.get_active_file",
      { verbose: true }
    );
    expect(cappedOutput.length).toBeLessThanOrEqual(120);
    expect(cappedOutput).toContain("X");
  });

  it("evicts slow/backpressured clients exceeding maxQueuedMessages without affecting healthy clients (DS-1)", async () => {
    let stalledClientId: string | null = null;
    const stalledCallbacks: Array<() => void> = [];

    const { store, bus, url } = await startTestServer({
      maxQueuedMessages: 3,
      sendImpl: (ws, data, onDone, clientId) => {
        if (stalledClientId !== null && clientId === stalledClientId) {
          // Simulate a stalled TCP send buffer that never drains
          stalledCallbacks.push(() => onDone());
          return;
        }
        ws.send(data, onDone);
      },
    });
    store.createSession({ sessionId: "pr-slow", title: "Backpressure test" });

    const slowClient = await connectClient(url);
    const healthyClient = await connectClient(url);

    const slowHello = await slowClient.hello();
    await slowClient.subscribe("pr-slow");
    await healthyClient.subscribe("pr-slow");

    const slowClosedPromise = new Promise<{ code: number; reason: string }>(
      (resolve) => {
        slowClient.onClose((code, reason) => resolve({ code, reason }));
      }
    );

    const healthyReceived: number[] = [];
    healthyClient.onEvent((ev) => healthyReceived.push(ev.seq));

    // Stall only the slow client, then publish 5 events sequentially while healthyClient drains
    stalledClientId = slowHello.clientId;

    for (let i = 1; i <= 5; i++) {
      const nextHealthy = healthyClient.waitForEvent((ev) => ev.seq === i);
      bus.publish("pr-slow", {
        type: "tool_activity",
        toolName: `step_${i}`,
        phase: "start",
      });
      await nextHealthy;
    }

    const closed = await slowClosedPromise;
    expect(closed.code).toBe(1008);
    expect(closed.reason).toContain("Slow consumer");
    expect(stalledCallbacks.length).toBeGreaterThan(0);

    expect(healthyReceived).toEqual([1, 2, 3, 4, 5]);
  });
});
