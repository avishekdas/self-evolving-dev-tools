import { describe, expect, it, vi } from "vitest";
import {
  WorktreeGarbageCollector,
  type WorktreeGcTarget,
} from "../src/worktree-gc.js";
import type { WorktreeInfo } from "../src/worktree.js";

function createFakeTarget(initial: WorktreeInfo[]): {
  target: WorktreeGcTarget;
  removedCalls: number[];
  setLeaseCount: (prNumber: number, count: number) => void;
  failRemovalFor: Set<number>;
} {
  const worktrees = new Map<number, WorktreeInfo>(
    initial.map((w) => [w.prNumber, { ...w }])
  );
  const removedCalls: number[] = [];
  const failRemovalFor = new Set<number>();

  const target: WorktreeGcTarget = {
    listWorktrees() {
      return Array.from(worktrees.values()).map((w) => ({ ...w }));
    },
    getLeaseCount(prNumber: number) {
      return worktrees.get(prNumber)?.leaseCount ?? 0;
    },
    async removeWorktree(prNumber: number) {
      if (failRemovalFor.has(prNumber)) {
        throw new Error(`Simulated removal failure for PR #${prNumber}`);
      }
      const wt = worktrees.get(prNumber);
      if (wt && wt.leaseCount > 0) {
        throw new Error(`WORKTREE_IN_USE for PR #${prNumber}`);
      }
      removedCalls.push(prNumber);
      worktrees.delete(prNumber);
    },
  };

  return {
    target,
    removedCalls,
    setLeaseCount(prNumber: number, count: number) {
      const wt = worktrees.get(prNumber);
      if (wt) {
        wt.leaseCount = count;
      }
    },
    failRemovalFor,
  };
}

describe("WorktreeGarbageCollector (DS-4)", () => {
  it("never removes worktrees with active leases or active sessions", async () => {
    let now = 1_000;
    const { target, removedCalls } = createFakeTarget([
      { prNumber: 10, worktreePath: "/tmp/pr-10", branchName: "pr-10", leaseCount: 1 },
      { prNumber: 20, worktreePath: "/tmp/pr-20", branchName: "pr-20", leaseCount: 0 },
      { prNumber: 30, worktreePath: "/tmp/pr-30", branchName: "pr-30", leaseCount: 0 },
    ]);

    const gc = new WorktreeGarbageCollector({
      target,
      ttlMs: 10_000,
      now: () => now,
      getActiveSessionPrNumbers: () => new Set([20]),
      isPrClosed: () => true, // even if PR is closed, active lease/session must protect it
    });

    gc.touch(10);
    gc.touch(20);
    gc.touch(30);

    // Advance well past TTL
    now = 50_000;

    const result = await gc.runSweep();
    expect(result.skippedActive).toEqual([10, 20]);
    expect(result.removed).toEqual([30]);
    expect(result.skippedFresh).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(removedCalls).toEqual([30]);
  });

  it("removes worktrees idle longer than ttlMs and keeps fresh ones", async () => {
    let now = 1_000;
    const { target, removedCalls } = createFakeTarget([
      { prNumber: 1, worktreePath: "/tmp/pr-1", branchName: "pr-1", leaseCount: 0 },
      { prNumber: 2, worktreePath: "/tmp/pr-2", branchName: "pr-2", leaseCount: 0 },
    ]);

    const gc = new WorktreeGarbageCollector({
      target,
      ttlMs: 60_000,
      now: () => now,
    });

    gc.touch(1);
    now = 40_000;
    gc.recordActivity(2);

    // At t = 65_000: PR #1 idle 64_000ms (>= 60_000), PR #2 idle 25_000ms (< 60_000)
    now = 65_000;
    const result = await gc.runSweep();

    expect(result.removed).toEqual([1]);
    expect(result.skippedFresh).toEqual([2]);
    expect(result.skippedActive).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(removedCalls).toEqual([1]);
  });

  it("removes closed PR worktrees even before ttlMs expires when unleased", async () => {
    let now = 5_000;
    const { target, removedCalls } = createFakeTarget([
      { prNumber: 42, worktreePath: "/tmp/pr-42", branchName: "pr-42", leaseCount: 0 },
      { prNumber: 43, worktreePath: "/tmp/pr-43", branchName: "pr-43", leaseCount: 0 },
    ]);

    const gc = new WorktreeGarbageCollector({
      target,
      ttlMs: 60_000,
      now: () => now,
      isPrClosed: async (prNumber) => prNumber === 42,
    });

    gc.touch(42);
    gc.touch(43);

    now = 6_000; // only 1s elapsed
    const result = await gc.runSweep();

    expect(result.removed).toEqual([42]);
    expect(result.skippedFresh).toEqual([43]);
    expect(removedCalls).toEqual([42]);
  });

  it("captures removal errors without aborting the rest of the sweep", async () => {
    let now = 0;
    const { target, failRemovalFor } = createFakeTarget([
      { prNumber: 100, worktreePath: "/tmp/pr-100", branchName: "pr-100", leaseCount: 0 },
      { prNumber: 101, worktreePath: "/tmp/pr-101", branchName: "pr-101", leaseCount: 0 },
    ]);
    failRemovalFor.add(100);

    const gc = new WorktreeGarbageCollector({
      target,
      ttlMs: 1_000,
      now: () => now,
    });

    gc.touch(100);
    gc.touch(101);
    now = 5_000;

    const result = await gc.runSweep();
    expect(result.removed).toEqual([101]);
    expect(result.errors).toEqual([
      {
        prNumber: 100,
        message: "Simulated removal failure for PR #100",
      },
    ]);
  });

  it("supports periodic start/stop scheduling with unref() on the timer", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const { target, removedCalls } = createFakeTarget([
        { prNumber: 7, worktreePath: "/tmp/pr-7", branchName: "pr-7", leaseCount: 0 },
      ]);

      const unrefSpy = vi.fn();
      const realSetInterval = globalThis.setInterval;
      const setIntervalSpy = vi
        .spyOn(globalThis, "setInterval")
        .mockImplementation(((fn: TimerHandler, ms?: number) => {
          const handle = realSetInterval(fn, ms);
          const origUnref = handle.unref.bind(handle);
          handle.unref = () => {
            unrefSpy();
            return origUnref();
          };
          return handle;
        }) as typeof setInterval);

      const gc = new WorktreeGarbageCollector({
        target,
        ttlMs: 1_000,
        intervalMs: 500,
        now: () => now,
      });

      gc.touch(7);
      gc.start();
      gc.start(); // idempotent

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      now = 2_000;
      await vi.advanceTimersByTimeAsync(500);
      expect(removedCalls).toEqual([7]);

      gc.stop();
      setIntervalSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("protects PRs listed in sessionStore and re-checks leases acquired during async isPrClosed", async () => {
    let now = 1_000;
    const { target, removedCalls, setLeaseCount } = createFakeTarget([
      { prNumber: 50, worktreePath: "/tmp/pr-50", branchName: "pr-50", leaseCount: 0 },
      { prNumber: 51, worktreePath: "/tmp/pr-51", branchName: "pr-51", leaseCount: 0 },
      { prNumber: 52, worktreePath: "/tmp/pr-52", branchName: "pr-52", leaseCount: 0 },
    ]);

    const gc = new WorktreeGarbageCollector({
      target,
      ttlMs: 5_000,
      now: () => now,
      sessionStore: {
        listSessions: () => [
          {
            sessionId: "sess-50",
            title: "Review PR #50",
            prNumber: 50,
            selfModEnabled: false,
            seq: 1,
          },
        ],
      },
      isPrClosed: async (prNumber) => {
        if (prNumber === 51) {
          // Simulate a lease being acquired concurrently while checking PR status
          setLeaseCount(51, 1);
          return true;
        }
        return false;
      },
    });

    // PR #52 was never touched before first sweep -> initialized as fresh, then removed after TTL
    const firstSweep = await gc.runSweep();
    expect(firstSweep.skippedActive).toEqual([50, 51]);
    expect(firstSweep.skippedFresh).toEqual([52]);
    expect(firstSweep.removed).toEqual([]);

    now = 7_000;
    const secondSweep = await gc.runSweep();
    expect(secondSweep.skippedActive).toEqual([50, 51]);
    expect(secondSweep.removed).toEqual([52]);
    expect(removedCalls).toEqual([52]);
  });
});
