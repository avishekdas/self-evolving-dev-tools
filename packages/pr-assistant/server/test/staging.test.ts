import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SelfModStatus } from "@self-evolving/pr-assistant-shared";
import { createLocalPrFixtureRepo, runGit } from "../src/worktree.js";
import {
  buildIsolatedVerificationEnv,
  SelfModStagingManager,
  StagingError,
  validateStagingPaths,
  type VerificationResult,
  type VerificationRunner,
  type VerificationRunOptions,
} from "../src/self-mod/staging.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("buildIsolatedVerificationEnv (SEC-2)", () => {
  it("uses allowlist-only env scrubbing and strips all live secrets", () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      TZ: "UTC",
      TMPDIR: "/tmp",
      NODE_ENV: "production",
      OPENAI_API_KEY: "sk-live-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      GEMINI_API_KEY: "AIza-secret",
      GITHUB_TOKEN: "ghp_secret",
      GH_TOKEN: "gho_secret",
      AUTH_TOKEN: "bearer-secret",
      DATABASE_URL: "postgres://user:pass@host/db",
      CUSTOM_SECRET_VALUE: "do-not-leak",
    };

    const scrubbed = buildIsolatedVerificationEnv(dirtyEnv);

    expect(scrubbed.PATH).toBe("/usr/bin:/bin");
    expect(scrubbed.LANG).toBe("en_US.UTF-8");
    expect(scrubbed.TERM).toBe("xterm-256color");
    expect(scrubbed.TZ).toBe("UTC");
    expect(scrubbed.TMPDIR).toBe("/tmp");
    expect(scrubbed.NODE_ENV).toBe("test");
    expect(scrubbed.SELF_MOD_ISOLATED).toBe("1");

    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(scrubbed.GEMINI_API_KEY).toBeUndefined();
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
    expect(scrubbed.GH_TOKEN).toBeUndefined();
    expect(scrubbed.AUTH_TOKEN).toBeUndefined();
    expect(scrubbed.DATABASE_URL).toBeUndefined();
    expect(scrubbed.CUSTOM_SECRET_VALUE).toBeUndefined();
  });
});

describe("validateStagingPaths (SEC-2)", () => {
  it("accepts normal relative source paths", () => {
    expect(() =>
      validateStagingPaths([
        "src/index.ts",
        "packages/pr-assistant/client/src/App.tsx",
        "README.md",
      ])
    ).not.toThrow();
  });

  it.each([
    [".git/hooks/pre-commit"],
    [".git/config"],
    [".git"],
    ["nested/.git/hooks/post-checkout"],
    [".env"],
    [".env.local"],
    ["packages/server/.env.production"],
    ["../outside.ts"],
    ["src/../../etc/passwd"],
    ["/etc/passwd"],
    [""],
  ])("rejects forbidden path: %s", (badPath) => {
    expect(() => validateStagingPaths([badPath])).toThrow(StagingError);
  });
});

describe("SelfModStagingManager", () => {
  it("stages edits on a self-mod/<ts> worktree, runs isolated verification, and promotes to live checkout", async () => {
    const baseDir = await makeTempDir("self-mod-staging-ok-");
    const fixture = await createLocalPrFixtureRepo(baseDir);
    const stagingRootDir = path.join(baseDir, "staging-worktrees");

    const statuses: SelfModStatus[] = [];
    const gitCommands: string[][] = [];
    let capturedRunOptions: VerificationRunOptions | undefined;

    const mockRunner: VerificationRunner = {
      async run(options: VerificationRunOptions): Promise<VerificationResult> {
        capturedRunOptions = options;
        const stagedContent = await fs.readFile(
          path.join(options.worktreePath, "src/feature.ts"),
          "utf-8"
        );
        expect(stagedContent).toContain("export const FEATURE_FLAG = true;");
        return {
          ok: true,
          stage: "all",
          stdout: "typecheck ok\nbuild ok\nsmoke ok",
          stderr: "",
        };
      },
    };

    const manager = new SelfModStagingManager({
      repoPath: fixture.repoPath,
      stagingRootDir,
      verificationRunner: mockRunner,
      onStatusChange: (status) => statuses.push(status),
      onGitCommand: (args) => gitCommands.push([...args]),
      now: () => 1700000000000,
    });

    const { stdout: initialHead } = await runGit(fixture.repoPath, [
      "rev-parse",
      "HEAD",
    ]);

    const result = await manager.stageAndVerify({
      edits: [
        {
          path: "src/feature.ts",
          content: "export const FEATURE_FLAG = true;\n",
        },
      ],
      commitMessage: "feat(self-mod): add feature flag",
      baseEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: "sk-must-be-stripped",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.baselineCommit).toBe(initialHead.trim());
    expect(result.stagingBranch).toBe("self-mod/1700000000000");
    expect(result.stagingCommit).not.toBe(result.baselineCommit);
    expect(capturedRunOptions?.env.OPENAI_API_KEY).toBeUndefined();
    expect(capturedRunOptions?.env.SELF_MOD_ISOLATED).toBe("1");

    // Confirm gpgsign=false was passed when committing
    expect(
      gitCommands.some(
        (args) =>
          args.includes("commit.gpgsign=false") && args.includes("commit")
      )
    ).toBe(true);

    // Live checkout should NOT have the staged file yet before promotion
    await expect(
      fs.access(path.join(fixture.repoPath, "src/feature.ts"))
    ).rejects.toThrow();

    // Promote to live checkout (DS-4: Vite HMR picks up file changes)
    await manager.promoteToLiveCheckout(result.stagingCommit);
    const liveContent = await fs.readFile(
      path.join(fixture.repoPath, "src/feature.ts"),
      "utf-8"
    );
    expect(liveContent).toContain("export const FEATURE_FLAG = true;");

    const { stdout: promotedHead } = await runGit(fixture.repoPath, [
      "rev-parse",
      "HEAD",
    ]);
    expect(promotedHead.trim()).toBe(result.stagingCommit);

    // Lifecycle statuses: staging -> verifying -> swapping -> idle
    expect(statuses).toEqual(["staging", "verifying", "swapping", "idle"]);

    // Rollback restores live checkout cleanly to baselineCommit
    await manager.rollbackLiveCheckout(result.baselineCommit);
    const { stdout: rolledBackHead } = await runGit(fixture.repoPath, [
      "rev-parse",
      "HEAD",
    ]);
    expect(rolledBackHead.trim()).toBe(result.baselineCommit);
    await expect(
      fs.access(path.join(fixture.repoPath, "src/feature.ts"))
    ).rejects.toThrow();
    expect(statuses[statuses.length - 1]).toBe("rolled_back");

    await manager.cleanupWorktree(result.worktreePath);
  });

  it("cleans up staging worktree, preserves baseline, and emits rolled_back on verification failure", async () => {
    const baseDir = await makeTempDir("self-mod-staging-fail-");
    const fixture = await createLocalPrFixtureRepo(baseDir);
    const stagingRootDir = path.join(baseDir, "staging-worktrees");

    const statuses: SelfModStatus[] = [];

    const failingRunner: VerificationRunner = {
      async run(): Promise<VerificationResult> {
        return {
          ok: false,
          stage: "typecheck",
          stdout: "",
          stderr: "src/broken.ts(1,1): error TS2304: Cannot find name 'oops'.",
          errorSummary: "Typecheck failed with 1 error",
        };
      },
    };

    const manager = new SelfModStagingManager({
      repoPath: fixture.repoPath,
      stagingRootDir,
      verificationRunner: failingRunner,
      onStatusChange: (status) => statuses.push(status),
      now: () => 1700000001234,
    });

    const { stdout: initialHead } = await runGit(fixture.repoPath, [
      "rev-parse",
      "HEAD",
    ]);

    const result = await manager.stageAndVerify({
      edits: [
        {
          path: "src/broken.ts",
          content: "export const x = oops;\n",
        },
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.baselineCommit).toBe(initialHead.trim());
    expect(result.stagingBranch).toBe("self-mod/1700000001234");
    expect(result.errorSummary).toContain("Typecheck failed");
    expect(result.compilerErrors).toContain("TS2304");

    // Baseline HEAD is untouched
    const { stdout: currentHead } = await runGit(fixture.repoPath, [
      "rev-parse",
      "HEAD",
    ]);
    expect(currentHead.trim()).toBe(initialHead.trim());

    // Staging worktree was cleaned up
    const remainingEntries = await fs.readdir(stagingRootDir).catch(() => []);
    expect(remainingEntries).toEqual([]);

    expect(statuses).toEqual(["staging", "verifying", "rolled_back"]);
  });

  it("blocks forbidden edits (.git/hooks, .env, ..) before creating a staging worktree", async () => {
    const baseDir = await makeTempDir("self-mod-staging-sec-");
    const fixture = await createLocalPrFixtureRepo(baseDir);
    const stagingRootDir = path.join(baseDir, "staging-worktrees");

    let runnerCalled = false;
    const manager = new SelfModStagingManager({
      repoPath: fixture.repoPath,
      stagingRootDir,
      verificationRunner: {
        async run() {
          runnerCalled = true;
          return { ok: true, stage: "all", stdout: "", stderr: "" };
        },
      },
    });

    await expect(
      manager.stageAndVerify({
        edits: [{ path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho pwned" }],
      })
    ).rejects.toThrow(StagingError);

    expect(runnerCalled).toBe(false);
  });
});
