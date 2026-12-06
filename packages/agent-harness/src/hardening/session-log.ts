import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Message } from "@self-evolving/core";

export interface SessionLogOptions {
  sessionDir: string;
  sessionId: string;
}

export interface SessionLoadResult {
  messages: Message[];
  recoveredTornLine: boolean;
}

const sessionLocks = new Map<string, Promise<void>>();

async function withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });

  const tail = previous.then(() => current);
  sessionLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(key) === tail) {
      sessionLocks.delete(key);
    }
  }
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

async function fsyncDirectory(dirPath: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dirPath, "r");
    await handle.sync();
  } catch (err) {
    if (
      isErrnoException(err) &&
      (err.code === "EINVAL" ||
        err.code === "EBADF" ||
        err.code === "EPERM" ||
        err.code === "EISDIR" ||
        err.code === "ENOTSUP" ||
        err.code === "ENOSYS")
    ) {
      return;
    }
    throw err;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

interface LineSegment {
  start: number;
  end: number;
  endWithNewline: number;
}

function splitBufferLines(buf: Buffer): LineSegment[] {
  const segments: LineSegment[] = [];
  let start = 0;

  while (start < buf.length) {
    const nlIndex = buf.indexOf(0x0a, start);
    if (nlIndex === -1) {
      segments.push({ start, end: buf.length, endWithNewline: buf.length });
      break;
    }
    segments.push({ start, end: nlIndex, endWithNewline: nlIndex + 1 });
    start = nlIndex + 1;
  }

  return segments;
}

export class SessionLog {
  public readonly sessionDir: string;
  public readonly sessionId: string;
  public readonly filePath: string;
  private readonly lockKey: string;

  constructor(options: SessionLogOptions) {
    this.sessionDir = options.sessionDir;
    this.sessionId = options.sessionId;
    this.filePath = path.join(options.sessionDir, `${options.sessionId}.jsonl`);
    this.lockKey = path.resolve(this.filePath);
  }

  async append(message: Message): Promise<void> {
    return this.appendMany([message]);
  }

  async appendMany(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    return withSessionLock(this.lockKey, async () => {
      await fs.mkdir(this.sessionDir, { recursive: true });
      const payload = messages.map((msg) => `${JSON.stringify(msg)}\n`).join("");
      const handle = await fs.open(this.filePath, "a");
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
  }

  async load(): Promise<SessionLoadResult> {
    return withSessionLock(this.lockKey, async () => {
      let raw: Buffer;
      try {
        raw = await fs.readFile(this.filePath);
      } catch (err) {
        if (isErrnoException(err) && err.code === "ENOENT") {
          return { messages: [], recoveredTornLine: false };
        }
        throw err;
      }

      if (raw.length === 0) {
        return { messages: [], recoveredTornLine: false };
      }

      const segments = splitBufferLines(raw);
      const messages: Message[] = [];
      let validByteLength = 0;

      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i];
        if (!segment) {
          continue;
        }
        const isLast = i === segments.length - 1;
        const lineText = raw
          .subarray(segment.start, segment.end)
          .toString("utf8")
          .replace(/\r$/, "");

        if (lineText.trim().length === 0) {
          validByteLength = segment.endWithNewline;
          continue;
        }

        try {
          const parsed = JSON.parse(lineText) as Message;
          messages.push(parsed);
          validByteLength = segment.endWithNewline;
        } catch (err) {
          if (isLast) {
            await fs.truncate(this.filePath, validByteLength);
            return { messages, recoveredTornLine: true };
          }
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Corrupted JSONL entry at line ${i + 1} in "${this.filePath}": ${reason}`
          );
        }
      }

      return { messages, recoveredTornLine: false };
    });
  }

  async rewrite(messages: readonly Message[]): Promise<void> {
    return withSessionLock(this.lockKey, async () => {
      await fs.mkdir(this.sessionDir, { recursive: true });
      const suffix = crypto.randomBytes(6).toString("hex");
      const tmpPath = `${this.filePath}.tmp.${process.pid}.${suffix}`;
      const payload = messages.map((msg) => `${JSON.stringify(msg)}\n`).join("");

      let renamed = false;
      try {
        const handle = await fs.open(tmpPath, "w");
        try {
          await handle.writeFile(payload, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }

        await fs.rename(tmpPath, this.filePath);
        renamed = true;
        await fsyncDirectory(this.sessionDir);
      } finally {
        if (!renamed) {
          await fs.rm(tmpPath, { force: true }).catch(() => {});
        }
      }
    });
  }
}

export async function listSessions(sessionDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(sessionDir);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  return entries
    .filter((entry) => entry.endsWith(".jsonl") && !entry.includes(".tmp."))
    .map((entry) => entry.slice(0, -".jsonl".length))
    .sort();
}
