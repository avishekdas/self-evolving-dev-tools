import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileConflictError,
  FileLockTracker,
} from "../src/hardening/file-locks.js";

describe("FileLockTracker", () => {
  let tempDir: string;
  let tracker: FileLockTracker;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "file-locks-test-"));
    tracker = new FileLockTracker();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("creates a new file atomically via wx when absent after recordRead saw ENOENT", async () => {
    const target = path.join(tempDir, "new-file.txt");

    const readRes = await tracker.recordRead(target);
    expect(readRes).toEqual({ exists: false });
    expect(tracker.getSnapshot(target)).toEqual({ exists: false });

    const writeRes = await tracker.writeLocked(target, "hello world");
    expect(writeRes.created).toBe(true);
    expect(writeRes.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await fs.readFile(target, "utf8")).toBe("hello world");

    const snap = tracker.getSnapshot(target);
    expect(snap).toMatchObject({ exists: true, sha256: writeRes.sha256 });
  });

  it("fails with CONFLICT_EXISTS if file is created externally after recordRead saw ENOENT", async () => {
    const target = path.join(tempDir, "raced-create.txt");

    await tracker.recordRead(target);
    // External writer creates the file before our writeLocked
    await fs.writeFile(target, "external content", "utf8");

    await expect(tracker.writeLocked(target, "agent content")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FileConflictError &&
        err.code === "CONFLICT_EXISTS" &&
        err.filePath === path.resolve(target)
    );
    expect(await fs.readFile(target, "utf8")).toBe("external content");
  });

  it("throws UNREAD_FILE when requireRead is true and an existing file was never read", async () => {
    const target = path.join(tempDir, "existing-unread.txt");
    await fs.writeFile(target, "original", "utf8");

    await expect(tracker.writeLocked(target, "overwrite")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FileConflictError &&
        err.code === "UNREAD_FILE" &&
        err.filePath === path.resolve(target)
    );
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it("creates a new file without prior recordRead when requireRead is false, and rejects if it already exists", async () => {
    const fresh = path.join(tempDir, "fresh.txt");
    const res = await tracker.writeLocked(fresh, "created", { requireRead: false });
    expect(res.created).toBe(true);
    expect(await fs.readFile(fresh, "utf8")).toBe("created");

    const alreadyThere = path.join(tempDir, "already.txt");
    await fs.writeFile(alreadyThere, "existing", "utf8");

    const freshTracker = new FileLockTracker();
    await expect(
      freshTracker.writeLocked(alreadyThere, "new", { requireRead: false })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FileConflictError && err.code === "CONFLICT_EXISTS"
    );
  });

  it("throws CONFLICT_MODIFIED on external edit even when mtime is preserved (SHA-256 authoritative)", async () => {
    const target = path.join(tempDir, "modified.txt");
    await fs.writeFile(target, "aaaa", "utf8");
    const origStat = await fs.stat(target);

    const readRes = await tracker.recordRead(target);
    expect(readRes.exists).toBe(true);
    expect(readRes.content).toBe("aaaa");

    // External modification with identical length AND restored mtime/atime
    await fs.writeFile(target, "bbbb", "utf8");
    await fs.utimes(target, origStat.atime, origStat.mtime);

    await expect(tracker.writeLocked(target, "cccc")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FileConflictError &&
        err.code === "CONFLICT_MODIFIED" &&
        err.filePath === path.resolve(target)
    );
    expect(await fs.readFile(target, "utf8")).toBe("bbbb");
  });

  it("throws CONFLICT_DELETED if file is deleted externally after recordRead", async () => {
    const target = path.join(tempDir, "deleted.txt");
    await fs.writeFile(target, "to be deleted", "utf8");

    await tracker.recordRead(target);
    await fs.unlink(target);

    await expect(tracker.writeLocked(target, "updated")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FileConflictError &&
        err.code === "CONFLICT_DELETED" &&
        err.filePath === path.resolve(target)
    );
  });

  it("allows sequential self-edits because lock state updates immediately on write", async () => {
    const target = path.join(tempDir, "sequential.txt");
    await fs.writeFile(target, "v0", "utf8");

    await tracker.recordRead(target);
    const w1 = await tracker.writeLocked(target, "v1");
    expect(w1.created).toBe(false);

    const w2 = await tracker.writeLocked(target, "v2");
    expect(w2.created).toBe(false);
    expect(w2.sha256).not.toBe(w1.sha256);

    const w3 = await tracker.writeLocked(target, "v3");
    expect(w3.created).toBe(false);

    expect(await fs.readFile(target, "utf8")).toBe("v3");
    expect(tracker.getSnapshot(target)).toMatchObject({
      exists: true,
      sha256: w3.sha256,
    });
  });

  it("serializes concurrent writeLocked calls on the same path via per-path mutex", async () => {
    const target = path.join(tempDir, "concurrent.txt");
    await fs.writeFile(target, "init", "utf8");
    await tracker.recordRead(target);

    const writes = Array.from({ length: 20 }, (_, i) => `version-${i}`);
    const results = await Promise.all(
      writes.map((content) => tracker.writeLocked(target, content))
    );

    expect(results).toHaveLength(20);
    const finalContent = await fs.readFile(target, "utf8");
    expect(writes).toContain(finalContent);
    const snap = tracker.getSnapshot(target);
    expect(snap?.exists).toBe(true);
    if (snap?.exists) {
      expect(snap.sha256).toBe(results[results.length - 1]!.sha256);
    }
  });
});
