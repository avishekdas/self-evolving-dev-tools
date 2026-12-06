import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GitHubApiError,
  GitHubRestPrProvider,
  LocalFixturePrProvider,
} from "../src/github.js";
import { WorktreeError, createLocalPrFixtureRepo } from "../src/worktree.js";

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

describe("LocalFixturePrProvider", () => {
  it("reads PR metadata, changed files, and real git diff from a local fixture repo", async () => {
    const baseDir = await makeTempDir("pr-gh-local-");
    const fixture = await createLocalPrFixtureRepo(baseDir, { prNumber: 42 });

    const provider = new LocalFixturePrProvider({
      repoPath: fixture.repoPath,
      baseBranch: fixture.baseBranch,
    });

    const pr = await provider.fetchPullRequest(42);
    expect(pr.number).toBe(42);
    expect(pr.baseBranch).toBe("main");
    expect(pr.headBranch).toBe("pr-42");
    expect(pr.headSha).toBe(fixture.headSha);
    expect(pr.title).toContain("PR #42");
    expect(pr.files.length).toBeGreaterThanOrEqual(2);

    const authFile = pr.files.find((f) => f.filename === "src/auth.ts");
    expect(authFile).toBeDefined();
    expect(authFile?.status).toBe("added");
    expect(authFile?.additions).toBeGreaterThan(0);

    expect(pr.diff).toContain("diff --git a/src/auth.ts b/src/auth.ts");
    expect(pr.diff).toContain("verifyToken");
  });

  it("rejects invalid PR numbers before invoking git", async () => {
    const baseDir = await makeTempDir("pr-gh-invalid-");
    const fixture = await createLocalPrFixtureRepo(baseDir);

    const provider = new LocalFixturePrProvider({
      repoPath: fixture.repoPath,
    });

    await expect(
      provider.fetchPullRequest("../42" as unknown as number)
    ).rejects.toThrow(WorktreeError);
  });
});

describe("GitHubRestPrProvider", () => {
  it("fetches PR metadata, files, and unified diff with proper headers", async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });

      if (url.endsWith("/pulls/42/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/server.ts",
              status: "modified",
              additions: 12,
              deletions: 3,
              patch: "@@ -1,3 +1,12 @@\n+export const ok = true;",
            },
            {
              filename: "src/new-file.ts",
              status: "added",
              additions: 5,
              deletions: 0,
              patch: "@@ -0,0 +1,5 @@\n+export const added = 1;",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.endsWith("/pulls/42") && headers.Accept === "application/vnd.github.v3.diff") {
        return new Response(
          "diff --git a/src/server.ts b/src/server.ts\n+export const ok = true;\n",
          { status: 200, headers: { "content-type": "text/plain" } }
        );
      }

      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: "Add auth middleware",
            body: "Implements JWT verification",
            user: { login: "octocat" },
            base: { ref: "main" },
            head: { ref: "feat/auth", sha: "abc1234" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    const provider = new GitHubRestPrProvider({
      owner: "acme",
      repo: "widget",
      token: "ghp_test_token",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const pr = await provider.fetchPullRequest(42);

    expect(pr).toEqual({
      number: 42,
      title: "Add auth middleware",
      body: "Implements JWT verification",
      author: "octocat",
      baseBranch: "main",
      headBranch: "feat/auth",
      headSha: "abc1234",
      files: [
        {
          filename: "src/server.ts",
          status: "modified",
          additions: 12,
          deletions: 3,
          patch: "@@ -1,3 +1,12 @@\n+export const ok = true;",
        },
        {
          filename: "src/new-file.ts",
          status: "added",
          additions: 5,
          deletions: 0,
          patch: "@@ -0,0 +1,5 @@\n+export const added = 1;",
        },
      ],
      diff: "diff --git a/src/server.ts b/src/server.ts\n+export const ok = true;\n",
    });

    expect(requests).toHaveLength(3);
    for (const req of requests) {
      expect(req.headers.Authorization).toBe("Bearer ghp_test_token");
      expect(req.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    }
  });

  it("throws GitHubApiError on 404 response", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
        statusText: "Not Found",
      });
    });

    const provider = new GitHubRestPrProvider({
      owner: "acme",
      repo: "widget",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(provider.fetchPullRequest(999)).rejects.toThrow(GitHubApiError);
    try {
      await provider.fetchPullRequest(999);
    } catch (err) {
      expect(err).toBeInstanceOf(GitHubApiError);
      expect((err as GitHubApiError).status).toBe(404);
    }
  });
});
