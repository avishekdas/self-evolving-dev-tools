import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SessionEventPayload,
  SessionSnapshot,
  WsClientMessage,
  WsServerMessage,
} from "@self-evolving/pr-assistant-shared";
import {
  PrAssistantWsClient,
  registerHmrDispose,
  type WebSocketLike,
} from "../src/ws-client.js";

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readyState = 0; // CONNECTING
  sent: string[] = [];
  closed = false;

  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.onclose?.({});
  }

  // Test helpers
  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  emitServerMessage(msg: WsServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  emitDisconnect(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function makeSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: "sess-1",
    title: "PR #42: Add ELK Viewer",
    prNumber: 42,
    selfModEnabled: false,
    selfModStatus: "idle",
    diagram: { title: "Architecture", nodes: [], edges: [] },
    checklist: { items: [] },
    messages: [],
    ...overrides,
  };
}

describe("PrAssistantWsClient", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends initial subscribe on open and handles hello snapshot", () => {
    const snapshots: Array<{ snapshot: SessionSnapshot; serverBootId: string; snapshotSeq: number; reset: boolean }> = [];
    const client = new PrAssistantWsClient({
      url: "ws://127.0.0.1:3001/ws",
      sessionId: "sess-1",
      WebSocketImpl: FakeWebSocket,
      onSnapshot: (snapshot, meta) => {
        snapshots.push({ snapshot, ...meta });
      },
    });

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();

    expect(ws.sent).toHaveLength(1);
    const sub = JSON.parse(ws.sent[0]!) as WsClientMessage;
    expect(sub).toEqual({
      type: "subscribe",
      sessionId: "sess-1",
    });

    const snap = makeSnapshot({ title: "Initial Snapshot" });
    ws.emitServerMessage({
      type: "hello",
      serverBootId: "boot-1",
      sessionId: "sess-1",
      snapshotSeq: 5,
      minRetainedSeq: 0,
      snapshot: snap,
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.snapshot.title).toBe("Initial Snapshot");
    expect(snapshots[0]?.serverBootId).toBe("boot-1");
    expect(snapshots[0]?.snapshotSeq).toBe(5);
    expect(snapshots[0]?.reset).toBe(true);
    expect(client.getServerBootId()).toBe("boot-1");
    expect(client.getLastSeenSeq()).toBe(5);

    client.close();
  });

  it("drops duplicate or stale events with seq <= lastSeenSeq", () => {
    const events: Array<{ event: SessionEventPayload; seq: number }> = [];
    const client = new PrAssistantWsClient({
      url: "ws://127.0.0.1:3001/ws",
      sessionId: "sess-1",
      WebSocketImpl: FakeWebSocket,
      onEvent: (event, meta) => {
        events.push({ event, seq: meta.seq });
      },
    });

    client.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitServerMessage({
      type: "hello",
      serverBootId: "boot-1",
      sessionId: "sess-1",
      snapshotSeq: 10,
      minRetainedSeq: 0,
      snapshot: makeSnapshot(),
    });

    // Duplicate / stale events should be dropped
    ws.emitServerMessage({
      type: "event",
      serverBootId: "boot-1",
      seq: 9,
      sessionId: "sess-1",
      event: { type: "chat_delta", messageId: "m1", text: "stale" },
    });
    ws.emitServerMessage({
      type: "event",
      serverBootId: "boot-1",
      seq: 10,
      sessionId: "sess-1",
      event: { type: "chat_delta", messageId: "m1", text: "dup" },
    });
    // Newer event should be delivered
    ws.emitServerMessage({
      type: "event",
      serverBootId: "boot-1",
      seq: 11,
      sessionId: "sess-1",
      event: { type: "chat_delta", messageId: "m1", text: "fresh" },
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.seq).toBe(11);
    expect(events[0]?.event).toEqual({
      type: "chat_delta",
      messageId: "m1",
      text: "fresh",
    });
    expect(client.getLastSeenSeq()).toBe(11);

    client.close();
  });

  it("resets local snapshot and lastSeenSeq when serverBootId changes on reconnect", () => {
    const snapshots: Array<{ title: string; bootId: string; seq: number; reset: boolean }> = [];
    const client = new PrAssistantWsClient({
      url: "ws://127.0.0.1:3001/ws",
      sessionId: "sess-1",
      WebSocketImpl: FakeWebSocket,
      reconnectDelayMs: 100,
      onSnapshot: (snap, meta) => {
        snapshots.push({
          title: snap.title,
          bootId: meta.serverBootId,
          seq: meta.snapshotSeq,
          reset: meta.reset,
        });
      },
    });

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    ws1.emitServerMessage({
      type: "hello",
      serverBootId: "boot-A",
      sessionId: "sess-1",
      snapshotSeq: 42,
      minRetainedSeq: 0,
      snapshot: makeSnapshot({ title: "Before Restart" }),
    });

    // Server restarts -> disconnect -> reconnect timer fires
    ws1.emitDisconnect();
    vi.advanceTimersByTime(100);
    expect(FakeWebSocket.instances).toHaveLength(2);

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const resub = JSON.parse(ws2.sent[0]!) as WsClientMessage;
    expect(resub).toEqual({
      type: "subscribe",
      sessionId: "sess-1",
      lastSeenSeq: 42,
      lastBootId: "boot-A",
    });

    // New server instance replies with a different serverBootId and lower snapshotSeq (1)
    ws2.emitServerMessage({
      type: "hello",
      serverBootId: "boot-B",
      sessionId: "sess-1",
      snapshotSeq: 1,
      minRetainedSeq: 0,
      snapshot: makeSnapshot({ title: "After Restart" }),
    });

    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual({
      title: "After Restart",
      bootId: "boot-B",
      seq: 1,
      reset: true,
    });
    expect(client.getServerBootId()).toBe("boot-B");
    expect(client.getLastSeenSeq()).toBe(1);

    client.close();
  });

  it("cancels pending reconnect when close() is called", () => {
    const client = new PrAssistantWsClient({
      url: "ws://127.0.0.1:3001/ws",
      sessionId: "sess-1",
      WebSocketImpl: FakeWebSocket,
      reconnectDelayMs: 200,
    });

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    ws1.emitDisconnect();

    // Close before reconnect timer fires
    client.close();
    vi.advanceTimersByTime(5000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("registerHmrDispose closes the client cleanly when Vite HMR disposes", () => {
    const client = new PrAssistantWsClient({
      url: "ws://127.0.0.1:3001/ws",
      sessionId: "sess-1",
      WebSocketImpl: FakeWebSocket,
    });
    client.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();

    let disposeCallback: (() => void) | undefined;
    registerHmrDispose(client, {
      dispose(cb) {
        disposeCallback = cb;
      },
    });

    expect(disposeCallback).toBeDefined();
    expect(ws.closed).toBe(false);
    disposeCallback?.();
    expect(ws.closed).toBe(true);
  });
});
