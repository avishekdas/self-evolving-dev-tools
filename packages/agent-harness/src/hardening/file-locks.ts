import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type FileConflictCode =
  | "CONFLICT_MODIFIED"
  | "CONFLICT_EXISTS"
  | "CONFLICT_DELETED"
  | "UNREAD_FILE";

export class FileConflictError extends Error {
  public readonly code: FileConflictCode;
  public readonly filePath: string;

  constructor(code: FileConflictCode, filePath: string, message?: string) {
    super(message ?? `${code}: ${filePath}`);
    this.name = "FileConflictError";
    this.code = code;
    this.filePath = filePath;
  }
}

export type FileLockSnapshot =
  | { exists: true; sha256: string; mtimeMs: number }
  | { exists: false };

export interface RecordReadResult {
  exists: boolean;
  content?: string;
  sha256?: string;
}

export interface WriteLockedOptions {
  requireRead?: boolean;
}

export interface WriteLockedResult {
  sha256: string;
  created: boolean;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function computeSha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export class FileLockTracker {
  private readonly snapshots = new Map<string, FileLockSnapshot>();
  private readonly pathLocks = new Map<string, Promise<void>>();

  private canonicalize(filePath: string): string {
    return path.resolve(filePath);
  }

  private async withPathLock<T>(
    canonicalPath: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.pathLocks.get(canonicalPath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });

    const tail = previous.then(() => current);
    this.pathLocks.set(canonicalPath, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(canonicalPath) === tail) {
        this.pathLocks.delete(canonicalPath);
      }
    }
  }

  getSnapshot(filePath: string): FileLockSnapshot | undefined {
    const snap = this.snapshots.get(this.canonicalize(filePath));
    return snap ? { ...snap } : undefined;
  }

  async recordRead(filePath: string): Promise<RecordReadResult> {
    const canonicalPath = this.canonicalize(filePath);
    return this.withPathLock(canonicalPath, async () => {
      let content: string;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        content = await fs.readFile(canonicalPath, "utf8");
        stat = await fs.stat(canonicalPath);
      } catch (err) {
        if (isErrnoException(err) && err.code === "ENOENT") {
          this.snapshots.set(canonicalPath, { exists: false });
          return { exists: false };
        }
        throw err;
      }

      const sha256 = computeSha256(content);
      this.snapshots.set(canonicalPath, {
        exists: true,
        sha256,
        mtimeMs: stat.mtimeMs,
      });

      return { exists: true, content, sha256 };
    });
  }

  async writeLocked(
    filePath: string,
    content: string,
    options?: WriteLockedOptions
  ): Promise<WriteLockedResult> {
    const canonicalPath = this.canonicalize(filePath);
    const requireRead = options?.requireRead ?? true;

    return this.withPathLock(canonicalPath, async () => {
      const snapshot = this.snapshots.get(canonicalPath);

      if (snapshot === undefined) {
        if (requireRead) {
          let existsOnDisk = false;
          try {
            await fs.stat(canonicalPath);
            existsOnDisk = true;
          } catch (err) {
            if (!(isErrnoException(err) && err.code === "ENOENT")) {
              throw err;
            }
          }
          if (existsOnDisk) {
            throw new FileConflictError(
              "UNREAD_FILE",
              canonicalPath,
              `Cannot overwrite "${canonicalPath}" before reading it via recordRead.`
            );
          }
        }
        return this.createExclusive(canonicalPath, content);
      }

      if (!snapshot.exists) {
        return this.createExclusive(canonicalPath, content);
      }

      let diskContent: string;
      try {
        diskContent = await fs.readFile(canonicalPath, "utf8");
      } catch (err) {
        if (isErrnoException(err) && err.code === "ENOENT") {
          throw new FileConflictError(
            "CONFLICT_DELETED",
            canonicalPath,
            `File "${canonicalPath}" was deleted externally after it was read.`
          );
        }
        throw err;
      }

      const currentSha = computeSha256(diskContent);
      if (currentSha !== snapshot.sha256) {
        throw new FileConflictError(
          "CONFLICT_MODIFIED",
          canonicalPath,
          `File "${canonicalPath}" was modified externally after it was read.`
        );
      }

      await fs.writeFile(canonicalPath, content, "utf8");
      const newStat = await fs.stat(canonicalPath);
      const newSha = computeSha256(content);

      this.snapshots.set(canonicalPath, {
        exists: true,
        sha256: newSha,
        mtimeMs: newStat.mtimeMs,
      });

      return { sha256: newSha, created: false };
    });
  }

  private async createExclusive(
    canonicalPath: string,
    content: string
  ): Promise<WriteLockedResult> {
    await fs.mkdir(path.dirname(canonicalPath), { recursive: true });
    try {
      await fs.writeFile(canonicalPath, content, {
        encoding: "utf8",
        flag: "wx",
      });
    } catch (err) {
      if (isErrnoException(err) && err.code === "EEXIST") {
        throw new FileConflictError(
          "CONFLICT_EXISTS",
          canonicalPath,
          `File "${canonicalPath}" already exists on disk.`
        );
      }
      throw err;
    }

    const newStat = await fs.stat(canonicalPath);
    const newSha = computeSha256(content);
    this.snapshots.set(canonicalPath, {
      exists: true,
      sha256: newSha,
      mtimeMs: newStat.mtimeMs,
    });

    return { sha256: newSha, created: true };
  }
}
