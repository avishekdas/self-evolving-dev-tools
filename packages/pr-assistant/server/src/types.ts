import type {
  SequencedSessionEvent,
  SessionEventPayload,
  SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";

export interface SessionSummary {
  sessionId: string;
  title: string;
  prNumber?: number;
  selfModEnabled: boolean;
  seq: number;
}

export interface SnapshotWithSeq {
  snapshot: SessionSnapshot;
  snapshotSeq: number;
  minRetainedSeq: number;
}

/**
 * Storage contract for PR Review sessions.
 * Phase A uses InMemorySessionStore; Phase B swaps in SqliteSessionStore (node:sqlite WAL).
 */
export interface SessionStore {
  createSession(input: {
    sessionId?: string;
    title: string;
    prNumber?: number;
    worktreePath?: string;
    initialChecklist?: SessionSnapshot["checklist"];
  }): SessionSnapshot;
  getSnapshot(sessionId: string): SnapshotWithSeq | null;
  listSessions(): SessionSummary[];
  appendEvent(sessionId: string, event: SessionEventPayload): SequencedSessionEvent;
  getEventsSince(sessionId: string, afterSeq: number): SequencedSessionEvent[];
  updateSnapshot?(
    sessionId: string,
    updater: (snapshot: SessionSnapshot) => SessionSnapshot
  ): SessionSnapshot;
}

export type SessionEventListener = (sequenced: SequencedSessionEvent) => void;

/**
 * Canonical internal pub/sub bus keyed by sessionId, unifying browser /ws and /ahp clients.
 */
export interface SessionEventBus {
  readonly serverBootId: string;
  subscribe(sessionId: string, listener: SessionEventListener): () => void;
  publish(sessionId: string, event: SessionEventPayload): SequencedSessionEvent;
}

export interface PullRequestFile {
  filename: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  headSha?: string;
  files: PullRequestFile[];
  diff: string;
}

export interface PrProvider {
  fetchPullRequest(prNumber: number): Promise<PullRequestInfo>;
}

export interface WorktreeLease {
  readonly prNumber: number;
  readonly worktreePath: string;
  readonly branchName: string;
  release(): void;
}
