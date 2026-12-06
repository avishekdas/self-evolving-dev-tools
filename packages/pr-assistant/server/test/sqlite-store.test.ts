import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReadOnlyStoreError,
  SqliteSessionStore,
} from "../src/sqlite-store.js";

describe("SqliteSessionStore", () => {
  const tempDirs: string[] = [];
  const stores: SqliteSessionStore[] = [];

  function makeDbPath(name = "sessions.sqlite"): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-assistant-sqlite-"));
    tempDirs.push(dir);
    return join(dir, name);
  }

  function track(store: SqliteSessionStore): SqliteSessionStore {
    stores.push(store);
    return store;
  }

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables WAL mode and tracks monotonic seq, snapshot updates, and bounded retention", () => {
    const dbPath = makeDbPath();
    const store = track(
      new SqliteSessionStore({ dbPath, maxRetainedEvents: 3, busyTimeoutMs: 1500 })
    );

    expect(store.getJournalMode()).toBe("wal");
    expect(store.isReadOnly).toBe(false);

    const created = store.createSession({
      sessionId: "sess-1",
      title: "PR #42: Refactor auth",
      prNumber: 42,
      worktreePath: "/tmp/wt-42",
    });

    expect(created.sessionId).toBe("sess-1");
    expect(created.title).toBe("PR #42: Refactor auth");
    expect(created.prNumber).toBe(42);
    expect(created.worktreePath).toBe("/tmp/wt-42");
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

    // Before exceeding maxRetainedEvents (3), minRetainedSeq stays 0
    const beforePrune = store.getSnapshot("sess-1");
    expect(beforePrune).not.toBeNull();
    expect(beforePrune!.snapshotSeq).toBe(3);
    expect(beforePrune!.minRetainedSeq).toBe(0);

    const e4 = store.appendEvent("sess-1", {
      type: "self_mod_status",
      enabled: true,
      status: "staging",
      detail: "Applying patch",
    });
    const e5 = store.appendEvent("sess-1", {
      type: "tool_activity",
      toolName: "read_file",
      phase: "start",
      summary: "Reading auth.ts",
    });

    expect([e1.seq, e2.seq, e3.seq, e4.seq, e5.seq]).toEqual([1, 2, 3, 4, 5]);

    const snap = store.getSnapshot("sess-1");
    expect(snap).not.toBeNull();
    expect(snap!.snapshotSeq).toBe(5);
    expect(snap!.minRetainedSeq).toBe(3);
    expect(snap!.snapshot.diagram.title).toBe("Auth Flow");
    expect(snap!.snapshot.checklist.items).toHaveLength(1);
    expect(snap!.snapshot.messages).toHaveLength(1);
    expect(snap!.snapshot.selfModEnabled).toBe(true);
    expect(snap!.snapshot.selfModStatus).toBe("staging");

    const since1 = store.getEventsSince("sess-1", 1);
    expect(since1.map((e) => e.seq)).toEqual([3, 4, 5]);

    const since3 = store.getEventsSince("sess-1", 3);
    expect(since3.map((e) => e.seq)).toEqual([4, 5]);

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
        seq: 5,
      },
    ]);
  });

  it("throws on duplicate session creation and unknown sessions", () => {
    const dbPath = makeDbPath();
    const store = track(new SqliteSessionStore({ dbPath }));

    store.createSession({ sessionId: "dup-1", title: "First" });
    expect(() =>
      store.createSession({ sessionId: "dup-1", title: "Second" })
    ).toThrow(/already exists/i);

    expect(store.getSnapshot("missing")).toBeNull();
    expect(store.getEventsSince("missing", 0)).toEqual([]);
    expect(() =>
      store.appendEvent("missing", {
        type: "tool_activity",
        toolName: "t",
        phase: "start",
      })
    ).toThrow(/unknown session/i);
    expect(() =>
      store.updateSnapshot("missing", (s) => s)
    ).toThrow(/unknown session/i);
  });

  it("persists snapshots, sequence numbers, and retained events across close and reopen", () => {
    const dbPath = makeDbPath("persist.sqlite");
    const first = new SqliteSessionStore({ dbPath, maxRetainedEvents: 2 });

    first.createSession({
      sessionId: "sess-persist",
      title: "Persistence Test",
      prNumber: 99,
    });
    first.appendEvent("sess-persist", {
      type: "chat_message",
      message: {
        id: "m1",
        role: "user",
        content: "first",
        timestamp: "2026-12-06T00:00:01Z",
      },
    });
    first.appendEvent("sess-persist", {
      type: "chat_message",
      message: {
        id: "m2",
        role: "assistant",
        content: "second",
        timestamp: "2026-12-06T00:00:02Z",
      },
    });
    first.appendEvent("sess-persist", {
      type: "chat_message",
      message: {
        id: "m3",
        role: "user",
        content: "third",
        timestamp: "2026-12-06T00:00:03Z",
      },
    });

    const walResult = first.flushWal();
    expect(walResult.busy).toBe(0);
    first.close();

    const reopened = track(new SqliteSessionStore({ dbPath, maxRetainedEvents: 2 }));
    const snap = reopened.getSnapshot("sess-persist");
    expect(snap).not.toBeNull();
    expect(snap!.snapshotSeq).toBe(3);
    expect(snap!.minRetainedSeq).toBe(2);
    expect(snap!.snapshot.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);

    const events = reopened.getEventsSince("sess-persist", 0);
    expect(events.map((e) => e.seq)).toEqual([2, 3]);

    // Appending after reopen continues monotonically
    const e4 = reopened.appendEvent("sess-persist", {
      type: "chat_delta",
      messageId: "m4",
      text: "hello",
    });
    expect(e4.seq).toBe(4);
    expect(reopened.getSnapshot("sess-persist")!.minRetainedSeq).toBe(3);
  });

  it("supports read-only mode (DS-4 green boot), rejects writes, and promotes to read-write", () => {
    const dbPath = makeDbPath("blue-green.sqlite");
    const blueWriter = track(new SqliteSessionStore({ dbPath }));
    blueWriter.createSession({ sessionId: "sess-bg", title: "Blue/Green" });
    blueWriter.appendEvent("sess-bg", {
      type: "self_mod_status",
      enabled: true,
      status: "verifying",
    });

    // Green server boots read-only while blue writer is still open in WAL mode
    const greenReader = track(
      new SqliteSessionStore({ dbPath, readOnly: true })
    );
    expect(greenReader.isReadOnly).toBe(true);

    // Reads succeed
    const snap = greenReader.getSnapshot("sess-bg");
    expect(snap).not.toBeNull();
    expect(snap!.snapshotSeq).toBe(1);
    expect(greenReader.listSessions()).toHaveLength(1);
    expect(greenReader.getEventsSince("sess-bg", 0)).toHaveLength(1);

    // All write operations are rejected with ReadOnlyStoreError (code === "READ_ONLY")
    const writeOps = [
      () => greenReader.createSession({ sessionId: "s2", title: "Nope" }),
      () =>
        greenReader.appendEvent("sess-bg", {
          type: "tool_activity",
          toolName: "x",
          phase: "start",
        }),
      () => greenReader.updateSnapshot("sess-bg", (s) => s),
      () => greenReader.flushWal(),
    ];

    for (const op of writeOps) {
      let caught: unknown;
      try {
        op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReadOnlyStoreError);
      expect((caught as ReadOnlyStoreError).code).toBe("READ_ONLY");
    }

    // Blue drains & closes, then green promotes to read-write
    blueWriter.flushWal();
    blueWriter.close();

    greenReader.promoteToReadWrite();
    expect(greenReader.isReadOnly).toBe(false);

    const e2 = greenReader.appendEvent("sess-bg", {
      type: "self_mod_status",
      enabled: true,
      status: "idle",
    });
    expect(e2.seq).toBe(2);
    expect(greenReader.getSnapshot("sess-bg")!.snapshot.selfModStatus).toBe("idle");
  });

  it("isolates retention pruning per session, rolls back failed updaters, and rejects calls after close", () => {
    const dbPath = makeDbPath("isolation.sqlite");
    const store = track(new SqliteSessionStore({ dbPath, maxRetainedEvents: 2 }));

    store.createSession({
      sessionId: "sess-a",
      title: "Session A",
      initialChecklist: {
        items: [{ id: "c0", label: "Initial item", status: "pending" }],
      },
    });
    store.createSession({ sessionId: "sess-b", title: "Session B" });

    for (let i = 1; i <= 4; i++) {
      store.appendEvent("sess-a", {
        type: "chat_delta",
        messageId: "m",
        text: `a-${i}`,
      });
    }
    store.appendEvent("sess-b", {
      type: "chat_delta",
      messageId: "m",
      text: "b-1",
    });

    expect(store.getSnapshot("sess-a")!.minRetainedSeq).toBe(3);
    expect(store.getEventsSince("sess-a", 0).map((e) => e.seq)).toEqual([3, 4]);
    expect(store.getSnapshot("sess-a")!.snapshot.checklist.items).toHaveLength(1);

    // Session B is untouched by Session A pruning
    expect(store.getSnapshot("sess-b")!.minRetainedSeq).toBe(0);
    expect(store.getEventsSince("sess-b", 0).map((e) => e.seq)).toEqual([1]);

    // Failed updater rolls back cleanly
    expect(() =>
      store.updateSnapshot("sess-b", () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(store.getSnapshot("sess-b")!.snapshot.title).toBe("Session B");

    // Closed store rejects further operations
    store.close();
    expect(store.isClosed).toBe(true);
    expect(() => store.getSnapshot("sess-b")).toThrow(/closed/i);
  });
});
