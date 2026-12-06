import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { SelfModStatus } from "@self-evolving/pr-assistant-shared";

const execFileAsync = promisify(execFile);

export type VerificationStage = "typecheck" | "build" | "smoke" | "all";

export interface VerificationResult {
  ok: boolean;
  stage: VerificationStage;
  stdout: string;
  stderr: string;
  errorSummary?: string;
}

export interface VerificationRunOptions {
  worktreePath: string;
  env: Record<string, string>;
  signal?: AbortSignal;
}

export interface VerificationRunner {
  run(options: VerificationRunOptions): Promise<VerificationResult>;
}

export type StagingErrorCode =
  | "INVALID_PATH"
  | "INVALID_COMMIT"
  | "GIT_ERROR"
  | "VERIFICATION_FAILED";

export class StagingError extends Error {
  readonly code: StagingErrorCode;

  constructor(code: StagingErrorCode, message: string) {
    super(message);
    this.name = "StagingError";
    this.code = code;
  }
}

/**
 * Strict allowlist of non-secret environment variables forwarded into
 * isolated self-modification verification runs (SEC-2).
 */
const ALLOWED_VERIFICATION_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "TMPDIR",
] as const;

/**
 * Builds an allowlist-only scrubbed environment for verification commands.
 * Strips all live secrets (API keys, GitHub tokens, auth tokens, DB URLs, etc.).
 */
export function buildIsolatedVerificationEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const scrubbed: Record<string, string> = {
    NODE_ENV: "test",
    SELF_MOD_ISOLATED: "1",
  };

  for (const key of ALLOWED_VERIFICATION_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      scrubbed[key] = val;
    }
  }

  return scrubbed;
}

/**
 * Validates candidate file paths before applying edits in a staging worktree (SEC-2).
 * Rejects path traversals (`..`), absolute paths, `.git` / `.git/*` (including hooks/config),
 * and `.env*` files anywhere in the tree.
 */
export function validateStagingPaths(relativePaths: readonly string[]): void {
  for (const rawPath of relativePaths) {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw new StagingError(
        "INVALID_PATH",
        "Staging edit path must be a non-empty relative path."
      );
    }

    if (rawPath.includes("\0")) {
      throw new StagingError(
        "INVALID_PATH",
        `Staging edit path contains null byte: "${rawPath}".`
      );
    }

    if (
      path.isAbsolute(rawPath) ||
      rawPath.startsWith("/") ||
      rawPath.startsWith("\\")
    ) {
      throw new StagingError(
        "INVALID_PATH",
        `Staging edit path must be relative: "${rawPath}".`
      );
    }

    const normalized = rawPath.replace(/\\/g, "/");
    const segments = normalized.split("/").filter((s) => s.length > 0);

    if (segments.length === 0) {
      throw new StagingError(
        "INVALID_PATH",
        `Staging edit path is empty after normalization: "${rawPath}".`
      );
    }

    for (const seg of segments) {
      if (seg === "..") {
        throw new StagingError(
          "INVALID_PATH",
          `Path traversal is forbidden in staging edits: "${rawPath}".`
        );
      }

      if (seg === ".git") {
        throw new StagingError(
          "INVALID_PATH",
          `Writes to .git metadata or hooks are forbidden: "${rawPath}".`
        );
      }
    }

    const basename = segments[segments.length - 1] ?? "";
    if (basename === ".env" || basename.startsWith(".env.")) {
      throw new StagingError(
        "INVALID_PATH",
        `Writes to .env files are forbidden in self-mod staging: "${rawPath}".`
      );
    }
  }
}

export interface VerificationStepSpec {
  stage: Exclude<VerificationStage, "all">;
  command: string;
  args: string[];
}

export interface DefaultVerificationRunnerOptions {
  steps?: VerificationStepSpec[];
}

const DEFAULT_VERIFICATION_STEPS: VerificationStepSpec[] = [
  { stage: "typecheck", command: "npm", args: ["run", "typecheck"] },
  { stage: "build", command: "npm", args: ["run", "build"] },
];

/**
 * Default verification runner executing typecheck/build/smoke steps via
 * `execFile(..., { shell: false })` inside the isolated staging worktree.
 */
export class DefaultVerificationRunner implements VerificationRunner {
  private readonly steps: VerificationStepSpec[];

  constructor(options: DefaultVerificationRunnerOptions = {}) {
    this.steps = options.steps ?? DEFAULT_VERIFICATION_STEPS;
  }

  async run(options: VerificationRunOptions): Promise<VerificationResult> {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    for (const step of this.steps) {
      try {
        const { stdout, stderr } = await execFileAsync(step.command, step.args, {
          cwd: options.worktreePath,
          env: options.env,
          shell: false,
          signal: options.signal,
          maxBuffer: 20 * 1024 * 1024,
        });
        if (stdout) stdoutChunks.push(String(stdout));
        if (stderr) stderrChunks.push(String(stderr));
      } catch (err) {
        const e = err as Error & { stdout?: string; stderr?: string };
        const stepStdout = e.stdout ? String(e.stdout) : "";
        const stepStderr = e.stderr ? String(e.stderr) : e.message;
        if (stepStdout) stdoutChunks.push(stepStdout);
        if (stepStderr) stderrChunks.push(stepStderr);

        return {
          ok: false,
          stage: step.stage,
          stdout: stdoutChunks.join("\n"),
          stderr: stderrChunks.join("\n"),
          errorSummary: `Verification stage "${step.stage}" failed: ${stepStderr.split("\n")[0] || e.message}`,
        };
      }
    }

    return {
      ok: true,
      stage: "all",
      stdout: stdoutChunks.join("\n"),
      stderr: stderrChunks.join("\n"),
    };
  }
}

export interface CandidateEdit {
  path: string;
  content: string;
  /** Optional: delete the file in the staging worktree instead of writing. */
  delete?: boolean;
}

export type SelfModStatusCallback = (
  status: SelfModStatus,
  detail?: string
) => void;

export interface SelfModStagingOptions {
  repoPath: string;
  stagingRootDir: string;
  verificationRunner?: VerificationRunner;
  onStatusChange?: SelfModStatusCallback;
  onGitCommand?: (args: readonly string[]) => void;
  now?: () => number;
}

export interface StageAndVerifyOptions {
  edits: CandidateEdit[];
  commitMessage?: string;
  signal?: AbortSignal;
  baseEnv?: NodeJS.ProcessEnv;
}

export type StagingAttemptResult =
  | {
      ok: true;
      baselineCommit: string;
      stagingBranch: string;
      stagingCommit: string;
      worktreePath: string;
      verification: VerificationResult;
    }
  | {
      ok: false;
      baselineCommit: string;
      stagingBranch: string;
      errorSummary: string;
      compilerErrors: string;
      verification: VerificationResult;
    };

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function assertCommitSha(commit: string): void {
  if (!COMMIT_SHA_RE.test(commit)) {
    throw new StagingError(
      "INVALID_COMMIT",
      `Invalid commit SHA: "${commit}".`
    );
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Manages transactional self-modification staging in an isolated git worktree:
 * - Validates edit paths against SEC-2 restrictions before touching disk
 * - Snapshots baseline HEAD and creates `self-mod/<ts>` worktree
 * - Commits staged changes with `-c commit.gpgsign=false`
 * - Runs isolated verification with allowlist-scrubbed environment
 * - Cleans up and rolls back on failure, or promotes cleanly to live checkout on success
 */
export class SelfModStagingManager {
  private readonly repoPath: string;
  private readonly stagingRootDir: string;
  private readonly verificationRunner: VerificationRunner;
  private readonly onStatusChange?: SelfModStatusCallback;
  private readonly onGitCommand?: (args: readonly string[]) => void;
  private readonly now: () => number;
  private branchCounter = 0;

  constructor(options: SelfModStagingOptions) {
    this.repoPath = path.resolve(options.repoPath);
    this.stagingRootDir = path.resolve(options.stagingRootDir);
    this.verificationRunner =
      options.verificationRunner ?? new DefaultVerificationRunner();
    this.onStatusChange = options.onStatusChange;
    this.onGitCommand = options.onGitCommand;
    this.now = options.now ?? (() => Date.now());
  }

  private emitStatus(status: SelfModStatus, detail?: string): void {
    this.onStatusChange?.(status, detail);
  }

  private async runGit(
    cwd: string,
    args: readonly string[]
  ): Promise<{ stdout: string; stderr: string }> {
    this.onGitCommand?.(args);
    try {
      const { stdout, stderr } = await execFileAsync("git", [...args], {
        cwd,
        shell: false,
        maxBuffer: 20 * 1024 * 1024,
      });
      return { stdout: String(stdout), stderr: String(stderr) };
    } catch (err) {
      const e = err as Error & { stderr?: string };
      const detail = (e.stderr ?? e.message ?? "Unknown git error").trim();
      throw new StagingError(
        "GIT_ERROR",
        `git ${args.join(" ")} failed: ${detail}`
      );
    }
  }

  async stageAndVerify(
    options: StageAndVerifyOptions
  ): Promise<StagingAttemptResult> {
    // SEC-2: validate all paths before creating any worktree or mutating state
    validateStagingPaths(options.edits.map((e) => e.path));

    const ts = this.now();
    const suffix = this.branchCounter > 0 ? `-${this.branchCounter}` : "";
    this.branchCounter += 1;
    const stagingBranch = `self-mod/${ts}${suffix}`;
    const worktreeDirName = `self-mod-${ts}${suffix}`;
    const worktreePath = path.join(this.stagingRootDir, worktreeDirName);

    this.emitStatus("staging", `Staging candidate edits on ${stagingBranch}`);

    const { stdout: headOut } = await this.runGit(this.repoPath, [
      "rev-parse",
      "HEAD",
    ]);
    const baselineCommit = headOut.trim();

    await fs.mkdir(this.stagingRootDir, { recursive: true });
    await this.runGit(this.repoPath, [
      "worktree",
      "add",
      "-b",
      stagingBranch,
      "--",
      worktreePath,
      baselineCommit,
    ]);

    try {
      const resolvedWorktree = path.resolve(worktreePath);
      for (const edit of options.edits) {
        const targetFile = path.resolve(resolvedWorktree, edit.path);
        const rel = path.relative(resolvedWorktree, targetFile);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new StagingError(
            "INVALID_PATH",
            `Resolved path escapes staging worktree: "${edit.path}".`
          );
        }

        if (edit.delete) {
          await fs.rm(targetFile, { force: true });
        } else {
          await fs.mkdir(path.dirname(targetFile), { recursive: true });
          await fs.writeFile(targetFile, edit.content, "utf-8");
        }
      }

      await this.runGit(worktreePath, ["add", "-A"]);

      const commitMessage =
        options.commitMessage ?? `self-mod: candidate edits (${stagingBranch})`;
      await this.runGit(worktreePath, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        commitMessage,
      ]);

      const { stdout: stagingShaOut } = await this.runGit(worktreePath, [
        "rev-parse",
        "HEAD",
      ]);
      const stagingCommit = stagingShaOut.trim();

      this.emitStatus(
        "verifying",
        `Verifying ${stagingBranch} in isolated environment`
      );

      const isolatedEnv = buildIsolatedVerificationEnv(options.baseEnv);
      const verification = await this.verificationRunner.run({
        worktreePath,
        env: isolatedEnv,
        signal: options.signal,
      });

      if (!verification.ok) {
        const compilerErrors = (
          verification.stderr ||
          verification.stdout ||
          ""
        ).trim();
        const errorSummary =
          verification.errorSummary ||
          `Verification failed at stage "${verification.stage}".`;

        await this.cleanupWorktree(worktreePath);
        this.emitStatus("rolled_back", errorSummary);

        return {
          ok: false,
          baselineCommit,
          stagingBranch,
          errorSummary,
          compilerErrors,
          verification,
        };
      }

      return {
        ok: true,
        baselineCommit,
        stagingBranch,
        stagingCommit,
        worktreePath,
        verification,
      };
    } catch (err) {
      await this.cleanupWorktree(worktreePath).catch(() => {});
      if (!(err instanceof StagingError && err.code === "INVALID_PATH")) {
        this.emitStatus(
          "rolled_back",
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    }
  }

  /**
   * Fast-forwards or resets the live checkout to the verified `stagingCommit`
   * so Vite HMR picks up frontend edits cleanly (DS-4).
   */
  async promoteToLiveCheckout(stagingCommit: string): Promise<void> {
    assertCommitSha(stagingCommit);
    this.emitStatus("swapping", `Promoting live checkout to ${stagingCommit.slice(0, 8)}`);

    try {
      await this.runGit(this.repoPath, ["merge", "--ff-only", stagingCommit]);
    } catch {
      await this.runGit(this.repoPath, ["reset", "--hard", stagingCommit]);
    }

    this.emitStatus("idle");
  }

  /**
   * Restores the live checkout to the last known-good `baselineCommit` on
   * supervisor or swap failure.
   */
  async rollbackLiveCheckout(baselineCommit: string): Promise<void> {
    assertCommitSha(baselineCommit);
    await this.runGit(this.repoPath, ["reset", "--hard", baselineCommit]);
    this.emitStatus(
      "rolled_back",
      `Restored live checkout to baseline ${baselineCommit.slice(0, 8)}`
    );
  }

  /**
   * Removes a staging worktree directory and prunes git worktree metadata.
   */
  async cleanupWorktree(worktreePath: string): Promise<void> {
    if (await pathExists(worktreePath)) {
      try {
        await this.runGit(this.repoPath, [
          "worktree",
          "remove",
          "--force",
          "--",
          worktreePath,
        ]);
      } catch {
        await fs.rm(worktreePath, { recursive: true, force: true });
      }
    }
    await this.runGit(this.repoPath, ["worktree", "prune"]);
  }
}
