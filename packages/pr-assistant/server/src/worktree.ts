import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { WorktreeLease } from "./types.js";

const execFileAsync = promisify(execFile);

export type WorktreeErrorCode =
  | "INVALID_PR_NUMBER"
  | "GIT_ERROR"
  | "WORKTREE_NOT_FOUND"
  | "WORKTREE_IN_USE";

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;

  constructor(code: WorktreeErrorCode, message: string) {
    super(message);
    this.name = "WorktreeError";
    this.code = code;
  }
}

const DIGITS_ONLY_RE = /^\d+$/;

/**
 * Strictly validates a PR number to prevent command injection or path traversal.
 * Only positive safe integers (or digit-only strings representing them) are accepted.
 */
export function validatePrNumber(input: number | string): number {
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input <= 0) {
      throw new WorktreeError(
        "INVALID_PR_NUMBER",
        `Invalid PR number: ${String(input)}. Must be a positive integer.`
      );
    }
    return input;
  }

  if (typeof input === "string") {
    if (!DIGITS_ONLY_RE.test(input)) {
      throw new WorktreeError(
        "INVALID_PR_NUMBER",
        `Invalid PR number: "${input}". Must match /^\\d+$/ and be > 0.`
      );
    }
    const parsed = Number.parseInt(input, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new WorktreeError(
        "INVALID_PR_NUMBER",
        `Invalid PR number: "${input}". Must be a positive integer.`
      );
    }
    return parsed;
  }

  throw new WorktreeError(
    "INVALID_PR_NUMBER",
    `Invalid PR number type: ${typeof input}.`
  );
}

/**
 * Simple async mutex that serializes operations in FIFO order.
 */
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  onGitCommand?: (args: readonly string[]) => void
): Promise<{ stdout: string; stderr: string }> {
  onGitCommand?.(args);
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      shell: false,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string };
    const detail = (e.stderr ?? e.message ?? "Unknown git error").trim();
    throw new WorktreeError(
      "GIT_ERROR",
      `git ${args.join(" ")} failed: ${detail}`
    );
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export interface WorktreeInfo {
  prNumber: number;
  worktreePath: string;
  branchName: string;
  leaseCount: number;
}

export interface WorktreeManagerOptions {
  repoPath: string;
  worktreesDir: string;
  remoteName?: string;
  /** Optional observer hook (primarily for testing/telemetry). */
  onGitCommand?: (args: readonly string[]) => void;
}

interface WorktreeRecord {
  prNumber: number;
  worktreePath: string;
  branchName: string;
  leaseCount: number;
}

/**
 * Manages isolated per-PR git worktrees with:
 * - Strict PR number validation
 * - shell:false execFile git invocations
 * - Per-repo serialized git-mutation queue
 * - Single-flight checkout coalescing per PR
 * - Ref-counted idempotent worktree leases
 */
export class WorktreeManager {
  private readonly repoPath: string;
  private readonly worktreesDir: string;
  private readonly remoteName: string;
  private readonly onGitCommand?: (args: readonly string[]) => void;

  private readonly mutationMutex = new AsyncMutex();
  private readonly records = new Map<number, WorktreeRecord>();
  private readonly inFlightCheckouts = new Map<number, Promise<WorktreeRecord>>();

  constructor(options: WorktreeManagerOptions) {
    this.repoPath = path.resolve(options.repoPath);
    this.worktreesDir = path.resolve(options.worktreesDir);
    this.remoteName = options.remoteName ?? "origin";
    this.onGitCommand = options.onGitCommand;
  }

  /**
   * Startup hook: ensures worktreesDir exists and runs `git worktree prune`.
   */
  async initialize(): Promise<void> {
    await fs.mkdir(this.worktreesDir, { recursive: true });
    await this.mutationMutex.run(async () => {
      await runGit(this.repoPath, ["worktree", "prune"], this.onGitCommand);
    });
  }

  /**
   * Acquires a ref-counted lease on the worktree for `prNumber`.
   * Concurrent calls for the same PR share the same in-flight checkout promise.
   */
  async acquireLease(prNumber: number | string): Promise<WorktreeLease> {
    const validPr = validatePrNumber(prNumber);

    const existing = this.records.get(validPr);
    if (existing && (await directoryExists(existing.worktreePath))) {
      return this.createLeaseHandle(existing);
    }

    let inFlight = this.inFlightCheckouts.get(validPr);
    if (!inFlight) {
      inFlight = this.checkoutWorktree(validPr).finally(() => {
        this.inFlightCheckouts.delete(validPr);
      });
      this.inFlightCheckouts.set(validPr, inFlight);
    }

    const record = await inFlight;
    return this.createLeaseHandle(record);
  }

  getLeaseCount(prNumber: number): number {
    return this.records.get(prNumber)?.leaseCount ?? 0;
  }

  listWorktrees(): WorktreeInfo[] {
    return Array.from(this.records.values()).map((r) => ({
      prNumber: r.prNumber,
      worktreePath: r.worktreePath,
      branchName: r.branchName,
      leaseCount: r.leaseCount,
    }));
  }

  /**
   * Removes a PR worktree cleanly. Rejects if active leases remain unless `force: true`.
   */
  async removeWorktree(
    prNumber: number | string,
    options: { force?: boolean } = {}
  ): Promise<void> {
    const validPr = validatePrNumber(prNumber);
    const record = this.records.get(validPr);
    if (!record) {
      throw new WorktreeError(
        "WORKTREE_NOT_FOUND",
        `No tracked worktree for PR #${validPr}.`
      );
    }
    if (record.leaseCount > 0 && !options.force) {
      throw new WorktreeError(
        "WORKTREE_IN_USE",
        `Cannot remove worktree for PR #${validPr} while ${record.leaseCount} lease(s) are active.`
      );
    }

    await this.mutationMutex.run(async () => {
      if (await directoryExists(record.worktreePath)) {
        await runGit(
          this.repoPath,
          ["worktree", "remove", "--force", "--", record.worktreePath],
          this.onGitCommand
        );
      }
      await runGit(this.repoPath, ["worktree", "prune"], this.onGitCommand);
      this.records.delete(validPr);
    });
  }

  private createLeaseHandle(record: WorktreeRecord): WorktreeLease {
    record.leaseCount += 1;
    let released = false;

    return {
      prNumber: record.prNumber,
      worktreePath: record.worktreePath,
      branchName: record.branchName,
      release() {
        if (released) {
          return;
        }
        released = true;
        if (record.leaseCount > 0) {
          record.leaseCount -= 1;
        }
      },
    };
  }

  private async checkoutWorktree(prNumber: number): Promise<WorktreeRecord> {
    await fs.mkdir(this.worktreesDir, { recursive: true });
    const branchName = `pr-${prNumber}`;
    const targetPath = path.join(this.worktreesDir, branchName);

    return this.mutationMutex.run(async () => {
      // Re-check inside mutex in case it was already created
      const existing = this.records.get(prNumber);
      if (existing && (await directoryExists(existing.worktreePath))) {
        return existing;
      }

      const resolvedRef = await this.resolveOrFetchPrRef(prNumber);

      // If a stale directory exists at targetPath, clean it up first
      if (await directoryExists(targetPath)) {
        try {
          await runGit(
            this.repoPath,
            ["worktree", "remove", "--force", "--", targetPath],
            this.onGitCommand
          );
        } catch {
          await fs.rm(targetPath, { recursive: true, force: true });
          await runGit(this.repoPath, ["worktree", "prune"], this.onGitCommand);
        }
      }

      await runGit(
        this.repoPath,
        ["worktree", "add", "--force", "--detach", "--", targetPath, resolvedRef],
        this.onGitCommand
      );

      const record: WorktreeRecord = {
        prNumber,
        worktreePath: targetPath,
        branchName,
        leaseCount: 0,
      };
      this.records.set(prNumber, record);
      return record;
    });
  }

  private async tryRevParse(ref: string): Promise<string | null> {
    try {
      const { stdout } = await runGit(
        this.repoPath,
        ["rev-parse", "--verify", "--quiet", ref],
        this.onGitCommand
      );
      const sha = stdout.trim();
      return sha.length > 0 ? sha : null;
    } catch {
      return null;
    }
  }

  private async resolveOrFetchPrRef(prNumber: number): Promise<string> {
    const candidates = [
      `refs/pull/${prNumber}/head`,
      `refs/heads/pr-${prNumber}`,
      `refs/remotes/${this.remoteName}/pr-${prNumber}`,
    ];

    for (const ref of candidates) {
      const sha = await this.tryRevParse(ref);
      if (sha) {
        return ref;
      }
    }

    // Attempt fetching refs/pull/<n>/head from remote
    try {
      await runGit(
        this.repoPath,
        [
          "fetch",
          "--",
          this.remoteName,
          `refs/pull/${prNumber}/head:refs/pull/${prNumber}/head`,
        ],
        this.onGitCommand
      );
      const sha = await this.tryRevParse(`refs/pull/${prNumber}/head`);
      if (sha) {
        return `refs/pull/${prNumber}/head`;
      }
    } catch {
      // Fallback: try fetching branch pr-<n> from remote
      await runGit(
        this.repoPath,
        [
          "fetch",
          "--",
          this.remoteName,
          `pr-${prNumber}:refs/remotes/${this.remoteName}/pr-${prNumber}`,
        ],
        this.onGitCommand
      );
      return `refs/remotes/${this.remoteName}/pr-${prNumber}`;
    }

    throw new WorktreeError(
      "GIT_ERROR",
      `Could not resolve git ref for PR #${prNumber}.`
    );
  }
}

export interface LocalPrFixtureOptions {
  prNumber?: number;
  extraPrNumbers?: number[];
  baseBranch?: string;
}

export interface LocalPrFixtureResult {
  baseDir: string;
  bareRepoPath: string;
  repoPath: string;
  prNumber: number;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  changedFiles: string[];
}

/**
 * Initializes a deterministic, 100% offline temp bare repo + working repo with
 * real PR branches (`pr-<n>` and `refs/pull/<n>/head`) for tests and demos.
 */
export async function createLocalPrFixtureRepo(
  baseDir: string,
  options: LocalPrFixtureOptions = {}
): Promise<LocalPrFixtureResult> {
  const prNumber = validatePrNumber(options.prNumber ?? 42);
  const baseBranch = options.baseBranch ?? "main";
  const bareRepoPath = path.join(baseDir, "remote.git");
  const repoPath = path.join(baseDir, "repo");

  await fs.mkdir(bareRepoPath, { recursive: true });
  await fs.mkdir(repoPath, { recursive: true });

  await runGit(bareRepoPath, ["init", "--bare", "--initial-branch", baseBranch]);
  await runGit(repoPath, ["init", "--initial-branch", baseBranch]);
  await runGit(repoPath, ["config", "user.name", "PR Fixture Bot"]);
  await runGit(repoPath, ["config", "user.email", "fixture@example.com"]);
  await runGit(repoPath, ["config", "commit.gpgsign", "false"]);
  await runGit(repoPath, ["remote", "add", "origin", bareRepoPath]);

  // Initial commit on baseBranch
  await fs.mkdir(path.join(repoPath, "src"), { recursive: true });
  await fs.writeFile(
    path.join(repoPath, "src/index.ts"),
    'export function startServer(): string {\n  return "ok";\n}\n',
    "utf-8"
  );
  await fs.writeFile(
    path.join(repoPath, "README.md"),
    "# Fixture Repo\n",
    "utf-8"
  );
  await runGit(repoPath, ["add", "--", "src/index.ts", "README.md"]);
  await runGit(repoPath, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "chore: initial commit",
  ]);
  await runGit(repoPath, ["push", "-u", "origin", baseBranch]);

  const allPrNumbers = [
    prNumber,
    ...(options.extraPrNumbers ?? []).map((n) => validatePrNumber(n)),
  ];

  let primaryHeadSha = "";
  const changedFiles = ["src/auth.ts", "src/index.ts"];

  for (const num of allPrNumbers) {
    const branch = `pr-${num}`;
    await runGit(repoPath, ["checkout", "-b", branch, baseBranch]);

    await fs.writeFile(
      path.join(repoPath, "src/auth.ts"),
      [
        `// PR #${num} authentication helper`,
        "export function verifyToken(token: string): boolean {",
        '  return token.startsWith("Bearer ") && token.length > 10;',
        "}",
        "",
      ].join("\n"),
      "utf-8"
    );
    await fs.writeFile(
      path.join(repoPath, "src/index.ts"),
      [
        'import { verifyToken } from "./auth.js";',
        "",
        `export function startServer(token?: string): string {`,
        `  if (token && !verifyToken(token)) {`,
        `    throw new Error("Unauthorized");`,
        `  }`,
        `  return "ok-pr-${num}";`,
        "}",
        "",
      ].join("\n"),
      "utf-8"
    );

    await runGit(repoPath, ["add", "--", "src/auth.ts", "src/index.ts"]);
    await runGit(repoPath, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      `feat: PR #${num} add token verification`,
      "-m",
      `Adds verifyToken helper and wires auth check into startServer for PR #${num}.`,
    ]);

    const { stdout: shaOut } = await runGit(repoPath, ["rev-parse", "HEAD"]);
    const sha = shaOut.trim();
    if (num === prNumber) {
      primaryHeadSha = sha;
    }

    await runGit(repoPath, ["push", "origin", branch]);
    await runGit(repoPath, ["push", "origin", `HEAD:refs/pull/${num}/head`]);
    await runGit(repoPath, ["update-ref", `refs/pull/${num}/head`, sha]);
  }

  // Return working repo to baseBranch
  await runGit(repoPath, ["checkout", baseBranch]);

  return {
    baseDir,
    bareRepoPath,
    repoPath,
    prNumber,
    baseBranch,
    headBranch: `pr-${prNumber}`,
    headSha: primaryHeadSha,
    changedFiles,
  };
}
