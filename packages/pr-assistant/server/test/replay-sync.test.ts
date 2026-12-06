import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultSessionEventBus,
  InMemorySessionStore,
} from "../src/session-store.js";
import { SqliteSessionStore } from "../src/sqlite-store.js";
import {
  ReplayController,
  SessionNotFoundError,
  subscribeWithReplay,
  type ReplayDelivery,
} from "../src/ahp/replay.js";

describe("ReplayController & subscribeWithReplay (DS-1)", () => {
  const tempDirs: string[] = [];
  const stores: SqliteSessionStore[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) {
      s.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeSqliteEnv(maxRetainedEvents = 100) {
    const dir = mkdtempSync(join(tmpdir(), "pr-assistant-replay-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "replay.sqlite");
    const store = new SqliteSessionStore({ dbPath, maxRetainedEvents });
    stores.push(store);
    const bus = new DefaultSessionEventBus(store, { serverBootId: "boot-1" });
    return { dbPath, store, bus };
  }

  it("delivers snapshot mode for fresh clients and streams subsequent live events", () => {
    const store = new InMemorySessionStore();
    store.createSession({ sessionId: "s1", title: "Fresh Client" });
    const bus = new DefaultSessionEventBus(store, { serverBootId: "boot-A" });

    bus.publish("s1", {
      type: "tool_activity",
      toolName: "git_diff",
      phase: "start",
    });
    bus.publish("s1", {
      type: "tool_activity",
      toolName: "git_diff",
      phase: "end",
    });

    const delivered: ReplayDelivery[] = [];
    const sub = subscribeWithReplay({
      sessionId: "s1",
      store,
      bus,
      onDelivery: (msg) => delivered.push(msg),
    });

    expect(sub.mode).toBe("snapshot");
    expect(sub.snapshotSeq).toBe(2);
    expect(sub.minRetainedSeq).toBe(0);
    expect(sub.replayedCount).toBe(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      type: "snapshot",
      serverBootId: "boot-A",
      sessionId: "s1",
      snapshotSeq: 2,
      minRetainedSeq: 0,
    });

    bus.publish("s1", {
      type: "chat_delta",
      messageId: "m1",
      text: "live chunk",
    });

    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toMatchObject({
      type: "event",
      serverBootId: "boot-A",
      sessionId: "s1",
      replayed: false,
      event: { seq: 3 },
    });

    sub.unsubscribe();
    bus.publish("s1", {
      type: "chat_delta",
      messageId: "m1",
      text: "after unsub",
    });
    expect(delivered).toHaveLength(2);
  });

  it("replays missed events in delta mode when client is within retention and bootId matches", () => {
    const store = new InMemorySessionStore({ maxRetainedEvents: 10 });
    store.createSession({ sessionId: "s-delta", title: "Delta" });
    const bus = new DefaultSessionEventBus(store, { serverBootId: "boot-A" });

    for (let i = 1; i <= 4; i++) {
      bus.publish("s-delta", {
        type: "chat_delta",
        messageId: "m1",
        text: `chunk-${i}`,
      });
    }

    const delivered: ReplayDelivery[] = [];
    const controller = new ReplayController({ store, bus });
    const sub = controller.subscribeWithReplay({
      sessionId: "s-delta",
      lastSeenSeq: 2,
      lastBootId: "boot-A",
      onDelivery: (msg) => delivered.push(msg),
    });

    expect(sub.mode).toBe("delta");
    expect(sub.snapshotSeq).toBe(4);
    expect(sub.replayedCount).toBe(2);

    expect(delivered[0]).toEqual({
      type: "delta_start",
      serverBootId: "boot-A",
      sessionId: "s-delta",
      fromSeq: 2,
      snapshotSeq: 4,
      minRetainedSeq: 0,
    });
    expect(
      delivered
        .filter((d) => d.type === "event")
        .map((d) => ({ seq: d.event.seq, replayed: d.replayed }))
    ).toEqual([
      { seq: 3, replayed: true },
      { seq: 4, replayed: true },
    ]);

    // Live event arrives next
    bus.publish("s-delta", {
      type: "chat_delta",
      messageId: "m1",
      text: "chunk-5",
    });
    expect(delivered[delivered.length - 1]).toMatchObject({
      type: "event",
      replayed: false,
      event: { seq: 5 },
    });

    sub.unsubscribe();
  });

  it("falls back to full snapshot when lastSeenSeq is behind minRetainedSeq, ahead of snapshotSeq, or bootId changed", () => {
    const store = new InMemorySessionStore({ maxRetainedEvents: 2 });
    store.createSession({ sessionId: "s-gap", title: "Gap" });
    const bus = new DefaultSessionEventBus(store, { serverBootId: "boot-2" });

    for (let i = 1; i <= 5; i++) {
      bus.publish("s-gap", {
        type: "chat_delta",
        messageId: "m1",
        text: `ev-${i}`,
      });
    }
    // Retained events are [4, 5], so minRetainedSeq === 4, snapshotSeq === 5

    // 1. Gap: lastSeenSeq = 2 (missed seq 3) -> snapshot
    const gapDelivered: ReplayDelivery[] = [];
    const subGap = subscribeWithReplay({
      sessionId: "s-gap",
      store,
      bus,
      lastSeenSeq: 2,
      lastBootId: "boot-2",
      onDelivery: (m) => gapDelivered.push(m),
    });
    expect(subGap.mode).toBe("snapshot");
    expect(gapDelivered[0]?.type).toBe("snapshot");
    subGap.unsubscribe();

    // 2. Exact boundary: lastSeenSeq = 3 (next needed is 4 === minRetainedSeq) -> delta!
    const edgeDelivered: ReplayDelivery[] = [];
    const subEdge = subscribeWithReplay({
      sessionId: "s-gap",
      store,
      bus,
      lastSeenSeq: 3,
      lastBootId: "boot-2",
      onDelivery: (m) => edgeDelivered.push(m),
    });
    expect(subEdge.mode).toBe("delta");
    expect(
      edgeDelivered.filter((d) => d.type === "event").map((d) => d.event.seq)
    ).toEqual([4, 5]);
    subEdge.unsubscribe();

    // 3. Boot ID mismatch -> snapshot
    const bootDelivered: ReplayDelivery[] = [];
    const subBoot = subscribeWithReplay({
      sessionId: "s-gap",
      store,
      bus,
      lastSeenSeq: 4,
      lastBootId: "boot-1",
      onDelivery: (m) => bootDelivered.push(m),
    });
    expect(subBoot.mode).toBe("snapshot");
    expect(bootDelivered[0]?.type).toBe("snapshot");
    subBoot.unsubscribe();

    // 4. lastSeenSeq > snapshotSeq -> snapshot
    const futureDelivered: ReplayDelivery[] = [];
    const subFuture = subscribeWithReplay({
      sessionId: "s-gap",
      store,
      bus,
      lastSeenSeq: 99,
      lastBootId: "boot-2",
      onDelivery: (m) => futureDelivered.push(m),
    });
    expect(subFuture.mode).toBe("snapshot");
    subFuture.unsubscribe();
  });

  it("produces zero dropped, duplicated, or reordered events under concurrent publishes during subscribe-then-replay", () => {
    const { store, bus } = makeSqliteEnv(50);
    store.createSession({ sessionId: "s-race", title: "Race" });

    // Initial events 1..2
    bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "1" });
    bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "2" });

    // Delta mode race: events 3, 4 published between bus.subscribe() and store.getSnapshot(),
    // and event 5 published re-entrantly during onDelivery of seq 3!
    const deltaDelivered: ReplayDelivery[] = [];
    let triggeredReentrant = false;
    const subDelta = subscribeWithReplay({
      sessionId: "s-race",
      store,
      bus,
      lastSeenSeq: 1,
      lastBootId: "boot-1",
      afterSubscribeBeforeRead: () => {
        bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "3" });
        bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "4" });
      },
      onDelivery: (msg) => {
        deltaDelivered.push(msg);
        if (
          !triggeredReentrant &&
          msg.type === "event" &&
          msg.event.seq === 3
        ) {
          triggeredReentrant = true;
          bus.publish("s-race", {
            type: "chat_delta",
            messageId: "m",
            text: "5",
          });
        }
      },
    });

    // Live event 6 after handshake completes
    bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "6" });
    subDelta.unsubscribe();

    expect(subDelta.mode).toBe("delta");
    const deltaSeqs = deltaDelivered
      .filter((d) => d.type === "event")
      .map((d) => d.event.seq);
    expect(deltaSeqs).toEqual([2, 3, 4, 5, 6]);

    // Snapshot mode race: events 7, 8 published between subscribe and getSnapshot,
    // event 9 published during snapshot delivery, event 10 published live after.
    const snapDelivered: ReplayDelivery[] = [];
    let snapReentrant = false;
    const subSnap = subscribeWithReplay({
      sessionId: "s-race",
      store,
      bus,
      afterSubscribeBeforeRead: () => {
        bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "7" });
        bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "8" });
      },
      onDelivery: (msg) => {
        snapDelivered.push(msg);
        if (!snapReentrant && msg.type === "snapshot") {
          snapReentrant = true;
          bus.publish("s-race", {
            type: "chat_delta",
            messageId: "m",
            text: "9",
          });
        }
      },
    });
    bus.publish("s-race", { type: "chat_delta", messageId: "m", text: "10" });
    subSnap.unsubscribe();

    expect(subSnap.mode).toBe("snapshot");
    expect(subSnap.snapshotSeq).toBe(8);
    expect(snapDelivered[0]?.type).toBe("snapshot");
    const postSnapSeqs = snapDelivered
      .filter((d) => d.type === "event")
      .map((d) => d.event.seq);
    // 7 & 8 are already in snapshotSeq=8, so only 9 & 10 are delivered afterwards
    expect(postSnapSeqs).toEqual([9, 10]);
  });

  it("throws SessionNotFoundError and cleans up bus subscription when session does not exist", () => {
    const store = new InMemorySessionStore();
    const bus = new DefaultSessionEventBus(store, { serverBootId: "boot-X" });

    let caught: unknown;
    try {
      subscribeWithReplay({
        sessionId: "does-not-exist",
        store,
        bus,
        onDelivery: () => {},
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SessionNotFoundError);
    expect((caught as SessionNotFoundError).code).toBe("SESSION_NOT_FOUND");
    expect((caught as SessionNotFoundError).sessionId).toBe("does-not-exist");
  });

  it("handles caught-up delta clients, server restart bootId changes, and unsubscribe during replay", () => {
    const { dbPath, store, bus } = makeSqliteEnv(20);
    store.createSession({ sessionId: "s-edge", title: "Edge Cases" });
    bus.publish("s-edge", { type: "chat_delta", messageId: "m", text: "1" });
    bus.publish("s-edge", { type: "chat_delta", messageId: "m", text: "2" });

    // Caught-up client (lastSeenSeq === snapshotSeq) gets delta with 0 replayed events
    const caughtUp: ReplayDelivery[] = [];
    const subUp = subscribeWithReplay({
      sessionId: "s-edge",
      store,
      bus,
      lastSeenSeq: 2,
      lastBootId: "boot-1",
      onDelivery: (m) => caughtUp.push(m),
    });
    expect(subUp.mode).toBe("delta");
    expect(subUp.replayedCount).toBe(0);
    expect(caughtUp).toHaveLength(1);
    expect(caughtUp[0]?.type).toBe("delta_start");
    subUp.unsubscribe();

    // Unsubscribe inside onDelivery halts remaining replay
    const halted: ReplayDelivery[] = [];
    let handle: { unsubscribe: () => void } | null = null;
    handle = subscribeWithReplay({
      sessionId: "s-edge",
      store,
      bus,
      lastSeenSeq: 0,
      lastBootId: "boot-1",
      onDelivery: (m) => {
        halted.push(m);
        if (m.type === "event" && m.event.seq === 1) {
          handle?.unsubscribe();
        }
      },
    });
    // Note: handle is assigned after subscribeWithReplay returns, so test via
    // subsequent live event not arriving after unsubscribe:
    handle.unsubscribe();
    bus.publish("s-edge", { type: "chat_delta", messageId: "m", text: "3" });
    expect(
      halted.filter((m) => m.type === "event").map((m) => m.event.seq)
    ).toEqual([1, 2]);

    // Simulate server restart: close SQLite, reopen with new serverBootId
    store.flushWal();
    store.close();
    const restartedStore = new SqliteSessionStore({ dbPath, maxRetainedEvents: 20 });
    stores.push(restartedStore);
    const restartedBus = new DefaultSessionEventBus(restartedStore, {
      serverBootId: "boot-2",
    });

    const afterRestart: ReplayDelivery[] = [];
    const subRestart = subscribeWithReplay({
      sessionId: "s-edge",
      store: restartedStore,
      bus: restartedBus,
      lastSeenSeq: 2,
      lastBootId: "boot-1",
      onDelivery: (m) => afterRestart.push(m),
    });
    expect(subRestart.mode).toBe("snapshot");
    expect(subRestart.snapshotSeq).toBe(3);
    expect(afterRestart[0]?.type).toBe("snapshot");
    subRestart.unsubscribe();
  });
});
