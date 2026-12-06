import type { SessionStore } from "./types.js";
import type { WorktreeInfo } from "./worktree.js";

export const DEFAULT_WORKTREE_GC_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Minimal worktree manager surface required by `WorktreeGarbageCollector`.
 * Implemented directly by `WorktreeManager`.
 */
export interface WorktreeGcTarget {
  listWorktrees(): WorktreeInfo[];
  getLeaseCount(prNumber: number): number;
  removeWorktree(
    prNumber: number,
    options?: { force?: boolean }
  ): Promise<void>;
}

export interface WorktreeGcOptions {
  target: WorktreeGcTarget;
  /** Idle duration threshold in milliseconds before a worktree is eligible for removal. */
  ttlMs?: number;
  /** Periodic sweep interval in milliseconds when `start()` is used. */
  intervalMs?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Optional predicate to identify closed/merged PRs eligible for immediate cleanup when unleased. */
  isPrClosed?: (prNumber: number) => Promise<boolean> | boolean;
  /** Optional provider of PR numbers that currently have an active review session. */
  getActiveSessionPrNumbers?: () => Set<number> | number[];
  /** Optional `SessionStore` whose `listSessions()` PR numbers are protected as active. */
  sessionStore?: Pick<SessionStore, "listSessions">;
}

export interface WorktreeGcSweepError {
  prNumber: number;
  message: string;
}

export interface WorktreeGcSweepResult {
  removed: number[];
  skippedActive: number[];
  skippedFresh: number[];
  errors: WorktreeGcSweepError[];
}

/**
 * Lease-aware, session-aware garbage collector for PR git worktrees (DS-4).
 *
 * Never removes a worktree with active leases (`leaseCount > 0`) or an active
 * session. Removes unleased worktrees that have been idle for at least `ttlMs`
 * or whose PR is reported closed.
 */
export class WorktreeGarbageCollector {
  private readonly target: WorktreeGcTarget;
  private readonly ttlMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly isPrClosed?: (prNumber: number) => Promise<boolean> | boolean;
  private readonly getActiveSessionPrNumbers?: () => Set<number> | number[];
  private readonly sessionStore?: Pick<SessionStore, "listSessions">;

  private readonly lastActiveAt = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeSweep: Promise<WorktreeGcSweepResult> | null = null;

  constructor(options: WorktreeGcOptions) {
    this.target = options.target;
    this.ttlMs = options.ttlMs ?? DEFAULT_WORKTREE_GC_TTL_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.isPrClosed = options.isPrClosed;
    this.getActiveSessionPrNumbers = options.getActiveSessionPrNumbers;
    this.sessionStore = options.sessionStore;
  }

  /**
   * Records recent activity on a PR worktree, resetting its idle timer.
   */
  touch(prNumber: number): void {
    this.lastActiveAt.set(prNumber, this.now());
  }

  /**
   * Alias for `touch(prNumber)`.
   */
  recordActivity(prNumber: number): void {
    this.touch(prNumber);
  }

  getLastActiveAt(prNumber: number): number | undefined {
    return this.lastActiveAt.get(prNumber);
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Starts periodic background GC sweeps. Calls `unref()` on the interval timer
   * so it never keeps the Node.js event loop alive.
   */
  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runSweep();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Runs a single GC sweep across all tracked worktrees.
   * Coalesces concurrent invocations so two sweeps never race on removal.
   */
  runSweep(): Promise<WorktreeGcSweepResult> {
    if (this.activeSweep) {
      return this.activeSweep;
    }
    const sweepPromise = this.executeSweep().finally(() => {
      this.activeSweep = null;
    });
    this.activeSweep = sweepPromise;
    return sweepPromise;
  }

  private collectActiveSessionPrNumbers(): Set<number> {
    const active = new Set<number>();
    if (this.getActiveSessionPrNumbers) {
      const provided = this.getActiveSessionPrNumbers();
      for (const pr of provided) {
        active.add(pr);
      }
    }
    if (this.sessionStore) {
      for (const session of this.sessionStore.listSessions()) {
        if (session.prNumber !== undefined) {
          active.add(session.prNumber);
        }
      }
    }
    return active;
  }

  private async executeSweep(): Promise<WorktreeGcSweepResult> {
    const result: WorktreeGcSweepResult = {
      removed: [],
      skippedActive: [],
      skippedFresh: [],
      errors: [],
    };

    const worktrees = this.target.listWorktrees();
    const presentPrNumbers = new Set<number>(worktrees.map((w) => w.prNumber));
    const activeSessionPrs = this.collectActiveSessionPrNumbers();
    const currentNow = this.now();

    for (const wt of worktrees) {
      const prNumber = wt.prNumber;
      const leaseCount = Math.max(
        wt.leaseCount,
        this.target.getLeaseCount(prNumber)
      );

      if (leaseCount > 0 || activeSessionPrs.has(prNumber)) {
        this.lastActiveAt.set(prNumber, currentNow);
        result.skippedActive.push(prNumber);
        continue;
      }

      let closed = false;
      if (this.isPrClosed) {
        try {
          closed = Boolean(await this.isPrClosed(prNumber));
        } catch (err) {
          result.errors.push({
            prNumber,
            message: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }

      let lastActive = this.lastActiveAt.get(prNumber);
      if (lastActive === undefined) {
        lastActive = currentNow;
        this.lastActiveAt.set(prNumber, currentNow);
      }

      const idleExpired = currentNow - lastActive >= this.ttlMs;

      if (!closed && !idleExpired) {
        result.skippedFresh.push(prNumber);
        continue;
      }

      // Re-check lease count right before removal in case a lease was acquired during async checks.
      if (this.target.getLeaseCount(prNumber) > 0) {
        this.lastActiveAt.set(prNumber, this.now());
        result.skippedActive.push(prNumber);
        continue;
      }

      try {
        await this.target.removeWorktree(prNumber);
        this.lastActiveAt.delete(prNumber);
        result.removed.push(prNumber);
      } catch (err) {
        result.errors.push({
          prNumber,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Prune activity timestamps for worktrees that no longer exist.
    for (const trackedPr of this.lastActiveAt.keys()) {
      if (!presentPrNumbers.has(trackedPr)) {
        this.lastActiveAt.delete(trackedPr);
      }
    }

    return result;
  }
}
