import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  SequencedSessionEvent,
  SessionEventPayload,
  SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";
import type {
  SessionStore,
  SessionSummary,
  SnapshotWithSeq,
} from "./types.js";

export interface SqliteSessionStoreOptions {
  dbPath: string;
  readOnly?: boolean;
  /** Maximum number of sequenced events retained per session (default: 500). */
  maxRetainedEvents?: number;
  /** SQLite busy_timeout in milliseconds (default: 1000). */
  busyTimeoutMs?: number;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export class ReadOnlyStoreError extends Error {
  readonly code = "READ_ONLY" as const;

  constructor(operation: string) {
    super(
      `Cannot execute ${operation}: SqliteSessionStore is opened in read-only mode`
    );
    this.name = "ReadOnlyStoreError";
  }
}

interface SessionRow {
  session_id: string;
  title: string;
  pr_number: number | null;
  self_mod_enabled: number;
  seq: number;
  min_retained_seq: number;
  snapshot_json: string;
}

interface EventRow {
  seq: number;
  session_id: string;
  timestamp: string;
  event_json: string;
}

interface MinSeqRow {
  min_seq: number | null;
}

interface JournalModeRow {
  journal_mode: string;
}

interface WalCheckpointRow {
  busy: number;
  log: number;
  checkpointed: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  pr_number INTEGER,
  self_mod_enabled INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  min_retained_seq INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_session_events_session_seq
  ON session_events (session_id, seq);
`;

export class SqliteSessionStore implements SessionStore {
  readonly dbPath: string;
  private readonly maxRetainedEvents: number;
  private readonly busyTimeoutMs: number;
  private readOnly: boolean;
  private closed = false;
  private db: DatabaseSync;

  constructor(options: SqliteSessionStoreOptions) {
    this.dbPath = options.dbPath;
    this.readOnly = options.readOnly ?? false;
    this.maxRetainedEvents = Math.max(1, options.maxRetainedEvents ?? 500);
    this.busyTimeoutMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 1000));
    this.db = this.openDatabase(this.readOnly);
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  createSession(input: {
    sessionId?: string;
    title: string;
    prNumber?: number;
    worktreePath?: string;
    initialChecklist?: SessionSnapshot["checklist"];
  }): SessionSnapshot {
    this.assertWritable("createSession");

    const sessionId = input.sessionId ?? randomUUID();
    const snapshot: SessionSnapshot = {
      sessionId,
      title: input.title,
      prNumber: input.prNumber,
      worktreePath: input.worktreePath,
      selfModEnabled: false,
      selfModStatus: "idle",
      diagram: {
        title: "Architecture",
        nodes: [],
        edges: [],
      },
      checklist: input.initialChecklist
        ? structuredClone(input.initialChecklist)
        : { items: [] },
      messages: [],
    };

    const now = new Date().toISOString();

    return this.inWriteTransaction(() => {
      const existing = this.db
        .prepare("SELECT session_id FROM sessions WHERE session_id = ?")
        .get(sessionId) as { session_id: string } | undefined;

      if (existing) {
        throw new Error(`Session already exists: ${sessionId}`);
      }

      this.db
        .prepare(
          `INSERT INTO sessions (
             session_id, title, pr_number, self_mod_enabled,
             seq, min_retained_seq, snapshot_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          sessionId,
          snapshot.title,
          snapshot.prNumber ?? null,
          snapshot.selfModEnabled ? 1 : 0,
          0,
          0,
          JSON.stringify(snapshot),
          now,
          now
        );

      return structuredClone(snapshot);
    });
  }

  getSnapshot(sessionId: string): SnapshotWithSeq | null {
    this.assertOpen();

    return this.inReadTransaction(() => {
      const row = this.db
        .prepare(
          `SELECT snapshot_json, seq, min_retained_seq
           FROM sessions
           WHERE session_id = ?`
        )
        .get(sessionId) as
        | Pick<SessionRow, "snapshot_json" | "seq" | "min_retained_seq">
        | undefined;

      if (!row) {
        return null;
      }

      return {
        snapshot: JSON.parse(row.snapshot_json) as SessionSnapshot,
        snapshotSeq: Number(row.seq),
        minRetainedSeq: Number(row.min_retained_seq),
      };
    });
  }

  listSessions(): SessionSummary[] {
    this.assertOpen();

    const rows = this.db
      .prepare(
        `SELECT session_id, title, pr_number, self_mod_enabled, seq
         FROM sessions
         ORDER BY rowid ASC`
      )
      .all() as unknown as Array<
      Pick<
        SessionRow,
        "session_id" | "title" | "pr_number" | "self_mod_enabled" | "seq"
      >
    >;

    return rows.map((row) => ({
      sessionId: row.session_id,
      title: row.title,
      prNumber: row.pr_number === null ? undefined : Number(row.pr_number),
      selfModEnabled: Boolean(row.self_mod_enabled),
      seq: Number(row.seq),
    }));
  }

  appendEvent(
    sessionId: string,
    event: SessionEventPayload
  ): SequencedSessionEvent {
    this.assertWritable("appendEvent");

    return this.inWriteTransaction(() => {
      const row = this.db
        .prepare(
          `SELECT seq, min_retained_seq, snapshot_json
           FROM sessions
           WHERE session_id = ?`
        )
        .get(sessionId) as
        | Pick<SessionRow, "seq" | "min_retained_seq" | "snapshot_json">
        | undefined;

      if (!row) {
        throw new Error(`Unknown session: ${sessionId}`);
      }

      const nextSeq = Number(row.seq) + 1;
      const currentSnapshot = JSON.parse(row.snapshot_json) as SessionSnapshot;
      const nextSnapshot = applyEventToSnapshot(currentSnapshot, event);
      const timestamp = new Date().toISOString();
      const eventClone = structuredClone(event);

      this.db
        .prepare(
          `INSERT INTO session_events (session_id, seq, timestamp, event_json)
           VALUES (?, ?, ?, ?)`
        )
        .run(sessionId, nextSeq, timestamp, JSON.stringify(eventClone));

      let minRetainedSeq = Number(row.min_retained_seq);
      const pruneCutoff = nextSeq - this.maxRetainedEvents;
      if (pruneCutoff > 0) {
        this.db
          .prepare(
            `DELETE FROM session_events
             WHERE session_id = ? AND seq <= ?`
          )
          .run(sessionId, pruneCutoff);

        const minRow = this.db
          .prepare(
            `SELECT MIN(seq) AS min_seq
             FROM session_events
             WHERE session_id = ?`
          )
          .get(sessionId) as MinSeqRow | undefined;

        minRetainedSeq =
          minRow && minRow.min_seq !== null ? Number(minRow.min_seq) : nextSeq;
      }

      this.db
        .prepare(
          `UPDATE sessions
           SET title = ?,
               pr_number = ?,
               self_mod_enabled = ?,
               seq = ?,
               min_retained_seq = ?,
               snapshot_json = ?,
               updated_at = ?
           WHERE session_id = ?`
        )
        .run(
          nextSnapshot.title,
          nextSnapshot.prNumber ?? null,
          nextSnapshot.selfModEnabled ? 1 : 0,
          nextSeq,
          minRetainedSeq,
          JSON.stringify(nextSnapshot),
          timestamp,
          sessionId
        );

      return {
        seq: nextSeq,
        sessionId,
        timestamp,
        event: eventClone,
      };
    });
  }

  getEventsSince(sessionId: string, afterSeq: number): SequencedSessionEvent[] {
    this.assertOpen();

    const rows = this.db
      .prepare(
        `SELECT seq, session_id, timestamp, event_json
         FROM session_events
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC`
      )
      .all(sessionId, afterSeq) as unknown as EventRow[];

    return rows.map((row) => ({
      seq: Number(row.seq),
      sessionId: row.session_id,
      timestamp: row.timestamp,
      event: JSON.parse(row.event_json) as SessionEventPayload,
    }));
  }

  updateSnapshot(
    sessionId: string,
    updater: (snapshot: SessionSnapshot) => SessionSnapshot
  ): SessionSnapshot {
    this.assertWritable("updateSnapshot");

    return this.inWriteTransaction(() => {
      const row = this.db
        .prepare("SELECT snapshot_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as Pick<SessionRow, "snapshot_json"> | undefined;

      if (!row) {
        throw new Error(`Unknown session: ${sessionId}`);
      }

      const current = JSON.parse(row.snapshot_json) as SessionSnapshot;
      const next = structuredClone(updater(current));
      const now = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE sessions
           SET title = ?,
               pr_number = ?,
               self_mod_enabled = ?,
               snapshot_json = ?,
               updated_at = ?
           WHERE session_id = ?`
        )
        .run(
          next.title,
          next.prNumber ?? null,
          next.selfModEnabled ? 1 : 0,
          JSON.stringify(next),
          now,
          sessionId
        );

      return structuredClone(next);
    });
  }

  /**
   * Transitions a read-only green store into a read-write store after the blue
   * writer has drained and closed.
   */
  promoteToReadWrite(): void {
    this.assertOpen();
    if (!this.readOnly) {
      return;
    }

    const oldDb = this.db;
    oldDb.close();
    this.readOnly = false;
    this.db = this.openDatabase(false);
  }

  /**
   * Runs PRAGMA wal_checkpoint(TRUNCATE) on a writable store to flush WAL frames
   * cleanly during blue/green drain.
   */
  flushWal(): WalCheckpointResult {
    this.assertWritable("flushWal");

    const row = this.db
      .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
      .get() as WalCheckpointRow | undefined;

    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  }

  getJournalMode(): string {
    this.assertOpen();
    const row = this.db.prepare("PRAGMA journal_mode").get() as
      | JournalModeRow
      | undefined;
    return String(row?.journal_mode ?? "").toLowerCase();
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private openDatabase(readOnly: boolean): DatabaseSync {
    if (!readOnly && this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const db = readOnly
      ? new DatabaseSync(this.dbPath, { readOnly: true })
      : new DatabaseSync(this.dbPath);

    db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);

    if (readOnly) {
      db.exec("PRAGMA query_only = ON;");
    } else {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec(SCHEMA_SQL);
    }

    return db;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SqliteSessionStore is closed");
    }
  }

  private assertWritable(operation: string): void {
    this.assertOpen();
    if (this.readOnly) {
      throw new ReadOnlyStoreError(operation);
    }
  }

  private inReadTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  private inWriteTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  private safeRollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already aborted the transaction.
    }
  }
}

function applyEventToSnapshot(
  snapshot: SessionSnapshot,
  event: SessionEventPayload
): SessionSnapshot {
  switch (event.type) {
    case "diagram_update":
      return {
        ...snapshot,
        diagram: structuredClone(event.diagram),
      };
    case "checklist_update":
      return {
        ...snapshot,
        checklist: structuredClone(event.checklist),
      };
    case "chat_message":
      return {
        ...snapshot,
        messages: [...snapshot.messages, structuredClone(event.message)],
      };
    case "self_mod_status":
      return {
        ...snapshot,
        selfModEnabled: event.enabled,
        selfModStatus: event.status,
      };
    case "chat_delta":
    case "tool_activity":
      return snapshot;
  }
}
