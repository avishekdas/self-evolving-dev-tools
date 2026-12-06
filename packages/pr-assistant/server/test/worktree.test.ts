import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorktreeError,
  WorktreeManager,
  createLocalPrFixtureRepo,
  validatePrNumber,
} from "../src/worktree.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("validatePrNumber", () => {
  it("accepts positive integers and digit-only strings", () => {
    expect(validatePrNumber(1)).toBe(1);
    expect(validatePrNumber(42)).toBe(42);
    expect(validatePrNumber("42")).toBe(42);
    expect(validatePrNumber("1005")).toBe(1005);
  });

  it("rejects shell injection, path traversal, zero, negative, and non-integer inputs", () => {
    const invalidInputs: Array<number | string> = [
      "1; rm -rf /",
      "../42",
      "0",
      "-1",
      0,
      -5,
      1.5,
      NaN,
      Infinity,
      "",
      " 42 ",
      "42\n",
      "pr-42",
    ];

    for (const input of invalidInputs) {
      expect(() => validatePrNumber(input)).toThrow(WorktreeError);
      try {
        validatePrNumber(input);
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeError);
        expect((err as WorktreeError).code).toBe("INVALID_PR_NUMBER");
      }
    }
  });
});

describe("WorktreeManager", () => {
  it("initializes cleanly with git worktree prune and creates worktrees directory", async () => {
    const baseDir = await makeTempDir("pr-wt-init-");
    const fixture = await createLocalPrFixtureRepo(baseDir);
    const worktreesDir = path.join(baseDir, "worktrees");

    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });

    await expect(manager.initialize()).resolves.toBeUndefined();
    const stat = await fs.stat(worktreesDir);
    expect(stat.isDirectory()).toBe(true);
    expect(manager.listWorktrees()).toEqual([]);
  });

  it("checks out a PR branch from local fixture into <worktreesDir>/pr-<n> and tracks ref-counted leases", async () => {
    const baseDir = await makeTempDir("pr-wt-lease-");
    const fixture = await createLocalPrFixtureRepo(baseDir, { prNumber: 42 });
    const worktreesDir = path.join(baseDir, "worktrees");

    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });
    await manager.initialize();

    const lease = await manager.acquireLease(42);
    expect(lease.prNumber).toBe(42);
    expect(lease.branchName).toBe("pr-42");
    expect(lease.worktreePath).toBe(path.join(worktreesDir, "pr-42"));
    expect(manager.getLeaseCount(42)).toBe(1);

    const changedFile = await fs.readFile(
      path.join(lease.worktreePath, "src/auth.ts"),
      "utf-8"
    );
    expect(changedFile).toContain("verifyToken");

    expect(manager.listWorktrees()).toEqual([
      {
        prNumber: 42,
        worktreePath: path.join(worktreesDir, "pr-42"),
        branchName: "pr-42",
        leaseCount: 1,
      },
    ]);

    // Release is idempotent
    lease.release();
    expect(manager.getLeaseCount(42)).toBe(0);
    lease.release();
    expect(manager.getLeaseCount(42)).toBe(0);
  });

  it("coalesces concurrent acquireLease calls for the same PR via single-flight checkout", async () => {
    const baseDir = await makeTempDir("pr-wt-singleflight-");
    const fixture = await createLocalPrFixtureRepo(baseDir, { prNumber: 42 });
    const worktreesDir = path.join(baseDir, "worktrees");

    let worktreeAddCount = 0;
    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
      onGitCommand: (args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          worktreeAddCount += 1;
        }
      },
    });
    await manager.initialize();

    const [leaseA, leaseB, leaseC] = await Promise.all([
      manager.acquireLease(42),
      manager.acquireLease(42),
      manager.acquireLease(42),
    ]);

    expect(worktreeAddCount).toBe(1);
    expect(leaseA.worktreePath).toBe(leaseB.worktreePath);
    expect(leaseB.worktreePath).toBe(leaseC.worktreePath);
    expect(manager.getLeaseCount(42)).toBe(3);

    leaseA.release();
    expect(manager.getLeaseCount(42)).toBe(2);
    leaseB.release();
    leaseC.release();
    expect(manager.getLeaseCount(42)).toBe(0);
  });

  it("serializes concurrent checkouts for different PRs through the per-repo git mutation queue", async () => {
    const baseDir = await makeTempDir("pr-wt-concurrent-");
    const fixture = await createLocalPrFixtureRepo(baseDir, {
      prNumber: 42,
      extraPrNumbers: [43, 44],
    });
    const worktreesDir = path.join(baseDir, "worktrees");

    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });
    await manager.initialize();

    const [l42, l43, l44] = await Promise.all([
      manager.acquireLease(42),
      manager.acquireLease(43),
      manager.acquireLease(44),
    ]);

    expect(l42.worktreePath).toBe(path.join(worktreesDir, "pr-42"));
    expect(l43.worktreePath).toBe(path.join(worktreesDir, "pr-43"));
    expect(l44.worktreePath).toBe(path.join(worktreesDir, "pr-44"));
    expect(manager.listWorktrees()).toHaveLength(3);

    l42.release();
    l43.release();
    l44.release();
  });

  it("rejects removing a worktree while active leases remain unless forced, and succeeds after release", async () => {
    const baseDir = await makeTempDir("pr-wt-remove-");
    const fixture = await createLocalPrFixtureRepo(baseDir, { prNumber: 42 });
    const worktreesDir = path.join(baseDir, "worktrees");

    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir,
    });
    await manager.initialize();

    const lease = await manager.acquireLease(42);
    await expect(manager.removeWorktree(42)).rejects.toThrow(WorktreeError);

    lease.release();
    await manager.removeWorktree(42);
    expect(manager.listWorktrees()).toEqual([]);
    await expect(fs.stat(lease.worktreePath)).rejects.toThrow();
  });

  it("rejects invalid PR numbers in acquireLease", async () => {
    const baseDir = await makeTempDir("pr-wt-invalid-");
    const fixture = await createLocalPrFixtureRepo(baseDir);
    const manager = new WorktreeManager({
      repoPath: fixture.repoPath,
      worktreesDir: path.join(baseDir, "worktrees"),
    });

    await expect(manager.acquireLease("1; rm -rf /" as unknown as number)).rejects.toThrow(
      WorktreeError
    );
    await expect(manager.acquireLease(-1)).rejects.toThrow(WorktreeError);
  });
});
