import { randomUUID } from "node:crypto";
import type {
  SequencedSessionEvent,
  SessionEventPayload,
  SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";
import type {
  SessionEventBus,
  SessionEventListener,
  SessionStore,
  SessionSummary,
  SnapshotWithSeq,
} from "./types.js";

export interface InMemorySessionStoreOptions {
  /** Maximum number of sequenced events retained per session (default: 500). */
  maxRetainedEvents?: number;
}

interface SessionRecord {
  snapshot: SessionSnapshot;
  seq: number;
  minRetainedSeq: number;
  events: SequencedSessionEvent[];
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly maxRetainedEvents: number;

  constructor(options: InMemorySessionStoreOptions = {}) {
    this.maxRetainedEvents = Math.max(1, options.maxRetainedEvents ?? 500);
  }

  createSession(input: {
    sessionId?: string;
    title: string;
    prNumber?: number;
    worktreePath?: string;
    initialChecklist?: SessionSnapshot["checklist"];
  }): SessionSnapshot {
    const sessionId = input.sessionId ?? randomUUID();
    if (this.sessions.has(sessionId)) {
      throw new Error(`Session already exists: ${sessionId}`);
    }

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

    this.sessions.set(sessionId, {
      snapshot,
      seq: 0,
      minRetainedSeq: 0,
      events: [],
    });

    return structuredClone(snapshot);
  }

  getSnapshot(sessionId: string): SnapshotWithSeq | null {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return null;
    }
    return {
      snapshot: structuredClone(record.snapshot),
      snapshotSeq: record.seq,
      minRetainedSeq: record.minRetainedSeq,
    };
  }

  listSessions(): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    for (const record of this.sessions.values()) {
      summaries.push({
        sessionId: record.snapshot.sessionId,
        title: record.snapshot.title,
        prNumber: record.snapshot.prNumber,
        selfModEnabled: record.snapshot.selfModEnabled,
        seq: record.seq,
      });
    }
    return summaries;
  }

  appendEvent(
    sessionId: string,
    event: SessionEventPayload
  ): SequencedSessionEvent {
    const record = this.sessions.get(sessionId);
    if (!record) {
      throw new Error(`Unknown session: ${sessionId}`);
    }

    record.seq += 1;
    record.snapshot = applyEventToSnapshot(record.snapshot, event);

    const sequenced: SequencedSessionEvent = {
      seq: record.seq,
      sessionId,
      timestamp: new Date().toISOString(),
      event: structuredClone(event),
    };

    record.events.push(sequenced);
    if (record.events.length > this.maxRetainedEvents) {
      const overflow = record.events.length - this.maxRetainedEvents;
      record.events.splice(0, overflow);
      const oldest = record.events[0];
      record.minRetainedSeq = oldest ? oldest.seq : record.seq;
    }

    return structuredClone(sequenced);
  }

  getEventsSince(sessionId: string, afterSeq: number): SequencedSessionEvent[] {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return [];
    }
    return record.events
      .filter((entry) => entry.seq > afterSeq)
      .map((entry) => structuredClone(entry));
  }

  updateSnapshot(
    sessionId: string,
    updater: (snapshot: SessionSnapshot) => SessionSnapshot
  ): SessionSnapshot {
    const record = this.sessions.get(sessionId);
    if (!record) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    const next = updater(structuredClone(record.snapshot));
    record.snapshot = structuredClone(next);
    return structuredClone(record.snapshot);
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

export interface DefaultSessionEventBusOptions {
  serverBootId?: string;
}

export class DefaultSessionEventBus implements SessionEventBus {
  readonly serverBootId: string;
  private readonly store: SessionStore;
  private readonly listeners = new Map<string, Set<SessionEventListener>>();

  constructor(
    store: SessionStore,
    options: DefaultSessionEventBusOptions = {}
  ) {
    this.store = store;
    this.serverBootId = options.serverBootId ?? randomUUID();
  }

  subscribe(sessionId: string, listener: SessionEventListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set<SessionEventListener>();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  publish(
    sessionId: string,
    event: SessionEventPayload
  ): SequencedSessionEvent {
    const sequenced = this.store.appendEvent(sessionId, event);
    const set = this.listeners.get(sessionId);
    if (set) {
      for (const listener of [...set]) {
        listener(sequenced);
      }
    }
    return sequenced;
  }
}
