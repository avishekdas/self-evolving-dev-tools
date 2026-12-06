import * as path from "node:path";
import type { PrProvider, PullRequestFile, PullRequestInfo } from "./types.js";
import { runGit, validatePrNumber } from "./worktree.js";

export class GitHubApiError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, message: string) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.url = url;
  }
}

export interface LocalFixturePrMetadataOverride {
  title?: string;
  body?: string;
  author?: string;
  baseBranch?: string;
  headBranch?: string;
}

export interface LocalFixturePrProviderOptions {
  repoPath: string;
  baseBranch?: string;
  remoteName?: string;
  metadata?: Record<number, LocalFixturePrMetadataOverride>;
}

function mapGitStatusToPrStatus(code: string): PullRequestFile["status"] {
  const first = code.charAt(0).toUpperCase();
  switch (first) {
    case "A":
      return "added";
    case "D":
      return "removed";
    case "R":
      return "renamed";
    default:
      return "modified";
  }
}

function splitDiffByFile(unifiedDiff: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!unifiedDiff.trim()) {
    return result;
  }

  const sections = unifiedDiff.split(/^diff --git /m).filter(Boolean);
  for (const section of sections) {
    const fullSection = `diff --git ${section}`;
    const firstLine = fullSection.split("\n", 1)[0] ?? "";
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
    const filename = match?.[2];
    if (filename) {
      result.set(filename, fullSection.trimEnd());
    }
  }
  return result;
}

/**
 * Offline PR provider backed by a local git repository (or fixture repo).
 * Reads real commit metadata and `git diff` using `execFile("git", ..., { shell: false })`.
 */
export class LocalFixturePrProvider implements PrProvider {
  private readonly repoPath: string;
  private readonly baseBranch: string;
  private readonly remoteName: string;
  private readonly metadata: Record<number, LocalFixturePrMetadataOverride>;

  constructor(options: LocalFixturePrProviderOptions) {
    this.repoPath = path.resolve(options.repoPath);
    this.baseBranch = options.baseBranch ?? "main";
    this.remoteName = options.remoteName ?? "origin";
    this.metadata = options.metadata ?? {};
  }

  async fetchPullRequest(prNumber: number): Promise<PullRequestInfo> {
    const validPr = validatePrNumber(prNumber);
    const override = this.metadata[validPr];
    const baseBranch = override?.baseBranch ?? this.baseBranch;
    const prRef = await this.resolvePrRef(validPr);

    const [{ stdout: shaOut }, { stdout: logOut }, { stdout: diffOut }, { stdout: nameStatusOut }, { stdout: numstatOut }] =
      await Promise.all([
        runGit(this.repoPath, ["rev-parse", prRef]),
        runGit(this.repoPath, ["log", "-1", "--format=%s%x1f%b%x1f%an", prRef, "--"]),
        runGit(this.repoPath, ["diff", `${baseBranch}...${prRef}`, "--"]),
        runGit(this.repoPath, ["diff", "--name-status", `${baseBranch}...${prRef}`, "--"]),
        runGit(this.repoPath, ["diff", "--numstat", `${baseBranch}...${prRef}`, "--"]),
      ]);

    const headSha = shaOut.trim();
    const [rawSubject = "", rawBody = "", rawAuthor = ""] = logOut.split("\x1f");

    const patchesByFile = splitDiffByFile(diffOut);
    const statsByFile = new Map<string, { additions: number; deletions: number }>();

    for (const line of numstatOut.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      const addStr = parts[0];
      const delStr = parts[1];
      const filename = parts[parts.length - 1];
      if (!filename) continue;
      statsByFile.set(filename, {
        additions: addStr === "-" ? 0 : Number.parseInt(addStr ?? "0", 10) || 0,
        deletions: delStr === "-" ? 0 : Number.parseInt(delStr ?? "0", 10) || 0,
      });
    }

    const files: PullRequestFile[] = [];
    for (const line of nameStatusOut.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      const statusCode = parts[0] ?? "M";
      // For renames (R100\told\tnew), the destination filename is the last column.
      const filename = parts[parts.length - 1];
      if (!filename) continue;
      const counts = statsByFile.get(filename) ?? { additions: 0, deletions: 0 };
      const patch = patchesByFile.get(filename);
      files.push({
        filename,
        status: mapGitStatusToPrStatus(statusCode),
        additions: counts.additions,
        deletions: counts.deletions,
        ...(patch !== undefined ? { patch } : {}),
      });
    }

    return {
      number: validPr,
      title: override?.title ?? (rawSubject.trim() || `PR #${validPr}`),
      body: override?.body ?? rawBody.trim(),
      author: override?.author ?? (rawAuthor.trim() || "unknown"),
      baseBranch,
      headBranch: override?.headBranch ?? `pr-${validPr}`,
      headSha,
      files,
      diff: diffOut,
    };
  }

  private async resolvePrRef(prNumber: number): Promise<string> {
    const candidates = [
      `refs/pull/${prNumber}/head`,
      `refs/heads/pr-${prNumber}`,
      `refs/remotes/${this.remoteName}/pr-${prNumber}`,
    ];

    for (const ref of candidates) {
      try {
        const { stdout } = await runGit(this.repoPath, [
          "rev-parse",
          "--verify",
          "--quiet",
          ref,
        ]);
        if (stdout.trim().length > 0) {
          return ref;
        }
      } catch {
        // Try next candidate
      }
    }

    throw new Error(`Could not find local git ref for PR #${prNumber} in ${this.repoPath}.`);
  }
}

export interface GitHubRestPrProviderOptions {
  owner: string;
  repo: string;
  token?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

interface GitHubPrResponse {
  number: number;
  title: string;
  body: string | null;
  user?: { login?: string } | null;
  base?: { ref?: string } | null;
  head?: { ref?: string; sha?: string } | null;
}

interface GitHubPrFileResponse {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

function normalizeGitHubFileStatus(status: string): PullRequestFile["status"] {
  switch (status) {
    case "added":
    case "modified":
    case "removed":
    case "renamed":
      return status;
    default:
      return "modified";
  }
}

/**
 * GitHub REST API PR provider with injectable `fetchImpl` for offline unit testing.
 */
export class GitHubRestPrProvider implements PrProvider {
  private readonly owner: string;
  private readonly repo: string;
  private readonly token?: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubRestPrProviderOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.token = options.token;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async fetchPullRequest(prNumber: number): Promise<PullRequestInfo> {
    const validPr = validatePrNumber(prNumber);
    const prUrl = `${this.apiBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/pulls/${validPr}`;
    const filesUrl = `${prUrl}/files`;

    const [prJson, filesJson, diffText] = await Promise.all([
      this.requestJson<GitHubPrResponse>(prUrl, "application/vnd.github+json"),
      this.requestJson<GitHubPrFileResponse[]>(filesUrl, "application/vnd.github+json"),
      this.requestText(prUrl, "application/vnd.github.v3.diff"),
    ]);

    const files: PullRequestFile[] = filesJson.map((file) => ({
      filename: file.filename,
      status: normalizeGitHubFileStatus(file.status),
      additions: file.additions,
      deletions: file.deletions,
      ...(file.patch !== undefined ? { patch: file.patch } : {}),
    }));

    return {
      number: prJson.number,
      title: prJson.title,
      body: prJson.body ?? "",
      author: prJson.user?.login ?? "unknown",
      baseBranch: prJson.base?.ref ?? "main",
      headBranch: prJson.head?.ref ?? `pr-${validPr}`,
      ...(prJson.head?.sha ? { headSha: prJson.head.sha } : {}),
      files,
      diff: diffText,
    };
  }

  private buildHeaders(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: accept,
      "User-Agent": "self-evolving-pr-assistant",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async requestJson<T>(url: string, accept: string): Promise<T> {
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: this.buildHeaders(accept),
    });
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        url,
        `GitHub API request failed (${response.status} ${response.statusText}) for ${url}`
      );
    }
    return (await response.json()) as T;
  }

  private async requestText(url: string, accept: string): Promise<string> {
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: this.buildHeaders(accept),
    });
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        url,
        `GitHub API request failed (${response.status} ${response.statusText}) for ${url}`
      );
    }
    return await response.text();
  }
}
