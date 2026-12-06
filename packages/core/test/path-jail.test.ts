import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathJail, PathJailError } from "../src/hardening/path-jail.js";

describe("PathJail", () => {
  let workspaceRoot: string;
  let outsideDir: string;
  let jail: PathJail;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "path-jail-ws-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "path-jail-out-"));
    await fs.mkdir(path.join(workspaceRoot, "src"), { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, "src", "hello.ts"), "export const x = 1;\n", "utf8");
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
    jail = new PathJail(workspaceRoot);
  });

  afterEach(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  describe("valid paths", () => {
    it("resolves existing relative and absolute files inside workspace for read and write", async () => {
      const canonicalRoot = await fs.realpath(workspaceRoot);
      const expected = path.join(canonicalRoot, "src", "hello.ts");

      expect(await jail.resolveRead("src/hello.ts")).toBe(expected);
      expect(await jail.resolveWrite("src/hello.ts")).toBe(expected);
      expect(await jail.resolveRead(path.join(workspaceRoot, "src", "hello.ts"))).toBe(expected);
    });

    it("resolves non-existent nested files for write inside workspace", async () => {
      const canonicalRoot = await fs.realpath(workspaceRoot);
      const expected = path.join(canonicalRoot, "src", "nested", "new-file.ts");

      expect(await jail.resolveWrite("src/nested/new-file.ts")).toBe(expected);
    });

    it("allows internal symlinks that resolve inside the workspace", async () => {
      const canonicalRoot = await fs.realpath(workspaceRoot);
      const linkPath = path.join(workspaceRoot, "src", "alias.ts");
      await fs.symlink(path.join(workspaceRoot, "src", "hello.ts"), linkPath);

      const resolved = await jail.resolveRead("src/alias.ts");
      expect(resolved).toBe(path.join(canonicalRoot, "src", "hello.ts"));
    });
  });

  describe("boundary and traversal rejections", () => {
    it("rejects null bytes with INVALID_PATH", async () => {
      await expect(jail.resolveRead("src/hello.ts\0.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "INVALID_PATH",
      );
      await expect(jail.resolveWrite("")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "INVALID_PATH",
      );
    });

    it("rejects ../ traversal escaping workspace root", async () => {
      await expect(jail.resolveRead("../outside.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "OUTSIDE_WORKSPACE",
      );
      await expect(jail.resolveWrite("src/../../outside.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "OUTSIDE_WORKSPACE",
      );
    });

    it("rejects absolute paths outside workspace root", async () => {
      const outsideFile = path.join(outsideDir, "secret.txt");
      await expect(jail.resolveRead(outsideFile)).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "OUTSIDE_WORKSPACE",
      );
      await expect(jail.resolveWrite(outsideFile)).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "OUTSIDE_WORKSPACE",
      );
    });

    it("does not allow sibling directory prefix confusion (e.g. /ws-evil vs /ws)", async () => {
      const siblingPath = `${workspaceRoot}-evil/file.txt`;
      await expect(jail.resolveRead(siblingPath)).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "OUTSIDE_WORKSPACE",
      );
    });
  });

  describe("symlink escape and dangling symlink protection", () => {
    it("rejects file symlink pointing outside workspace with SYMLINK_ESCAPE", async () => {
      const escapeLink = path.join(workspaceRoot, "src", "escape.txt");
      await fs.symlink(path.join(outsideDir, "secret.txt"), escapeLink);

      await expect(jail.resolveRead("src/escape.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "SYMLINK_ESCAPE",
      );
      await expect(jail.resolveWrite("src/escape.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "SYMLINK_ESCAPE",
      );
    });

    it("rejects directory symlink pointing outside workspace even for new child files", async () => {
      const dirLink = path.join(workspaceRoot, "out-dir");
      await fs.symlink(outsideDir, dirLink);

      await expect(jail.resolveWrite("out-dir/new-file.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "SYMLINK_ESCAPE",
      );
    });

    it("rejects dangling symlink pointing outside workspace with DANGLING_SYMLINK on write and read", async () => {
      const danglingTarget = path.join(outsideDir, "does-not-exist-yet.txt");
      const danglingLink = path.join(workspaceRoot, "dangling.txt");
      await fs.symlink(danglingTarget, danglingLink);

      await expect(jail.resolveWrite("dangling.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "DANGLING_SYMLINK",
      );
      await expect(jail.resolveRead("dangling.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "DANGLING_SYMLINK",
      );
    });

    it("rejects dangling intermediate directory symlink with DANGLING_SYMLINK", async () => {
      const danglingDir = path.join(workspaceRoot, "broken-dir");
      await fs.symlink(path.join(outsideDir, "nonexistent-dir"), danglingDir);

      await expect(jail.resolveWrite("broken-dir/child.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "DANGLING_SYMLINK",
      );
    });
  });

  describe("protected write denylist", () => {
    it("blocks writes to .git/**, .env*, .agent-sessions/**, and memories.txt", async () => {
      const protectedPaths = [
        ".git",
        ".git/config",
        ".git/hooks/pre-commit",
        ".env",
        ".env.local",
        ".env.production",
        "subdir/.env",
        ".agent-sessions/session-1.jsonl",
        "memories.txt",
      ];

      for (const p of protectedPaths) {
        await expect(jail.resolveWrite(p), `expected ${p} to be blocked`).rejects.toSatisfy(
          (err: unknown) => err instanceof PathJailError && err.code === "PROTECTED_PATH",
        );
      }
    });

    it("blocks writes through an internal symlink pointing to a protected file", async () => {
      await fs.writeFile(path.join(workspaceRoot, ".env"), "SECRET=1\n", "utf8");
      await fs.symlink(path.join(workspaceRoot, ".env"), path.join(workspaceRoot, "src", "innocent.txt"));

      await expect(jail.resolveWrite("src/innocent.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "PROTECTED_PATH",
      );
    });

    it("allows reading normal workspace files and respects custom memoryFileName / protectedWritePatterns", async () => {
      await fs.writeFile(path.join(workspaceRoot, "memories.txt"), "remember this\n", "utf8");
      const readable = await jail.resolveRead("memories.txt");
      expect(readable.endsWith("memories.txt")).toBe(true);

      const customJail = new PathJail(workspaceRoot, {
        memoryFileName: "agent-mem.txt",
        protectedWritePatterns: [/^secrets\//, "config/prod.json"],
      });

      await expect(customJail.resolveWrite("agent-mem.txt")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "PROTECTED_PATH",
      );
      await expect(customJail.resolveWrite("secrets/key.pem")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "PROTECTED_PATH",
      );
      await expect(customJail.resolveWrite("config/prod.json")).rejects.toSatisfy(
        (err: unknown) => err instanceof PathJailError && err.code === "PROTECTED_PATH",
      );
    });
  });
});
