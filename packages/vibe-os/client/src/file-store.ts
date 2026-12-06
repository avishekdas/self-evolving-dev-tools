import type { VibeFileEntry, VibeFileStore } from "./types.js";

export const DEFAULT_FILE_STORE_KEY = "vibe-os:files:v1";
export const MAX_FILENAME_LENGTH = 128;

// ASCII control characters 0x00-0x1F and 0x7F
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type FilenameValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; error: string };

export function validateFilename(filename: string): FilenameValidationResult {
  const trimmed = filename.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Filename cannot be empty." };
  }
  if (CONTROL_CHAR_RE.test(filename)) {
    return { ok: false, error: "Filename cannot contain control characters." };
  }
  if (trimmed.length > MAX_FILENAME_LENGTH) {
    return {
      ok: false,
      error: `Filename must be ${MAX_FILENAME_LENGTH} characters or fewer.`,
    };
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "Filename cannot contain path separators (/ or \\).",
    };
  }
  if (trimmed === "." || trimmed.includes("..")) {
    return {
      ok: false,
      error: "Filename cannot contain path traversal segments (..).",
    };
  }
  return { ok: true, normalized: trimmed };
}

function resolveDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return globalThis.localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function isVibeFileEntry(value: unknown): value is VibeFileEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.filename === "string" &&
    typeof candidate.content === "string" &&
    typeof candidate.updatedAt === "string"
  );
}

export class LocalStorageFileStore implements VibeFileStore {
  private readonly storage: Storage | null;
  private readonly storageKey: string;
  private readonly memoryFallback = new Map<string, VibeFileEntry>();

  constructor(
    storage?: Storage | null,
    storageKey: string = DEFAULT_FILE_STORE_KEY
  ) {
    this.storage = storage === undefined ? resolveDefaultStorage() : storage;
    this.storageKey = storageKey;
  }

  private loadEntries(): Map<string, VibeFileEntry> {
    if (this.storage === null) {
      return new Map(this.memoryFallback);
    }

    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return new Map(this.memoryFallback);
    }

    if (!raw) {
      return new Map();
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return new Map();
      }
      const entries = new Map<string, VibeFileEntry>();
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (isVibeFileEntry(value)) {
          entries.set(key, {
            filename: value.filename,
            content: value.content,
            updatedAt: value.updatedAt,
          });
        }
      }
      return entries;
    } catch {
      return new Map();
    }
  }

  private saveEntries(entries: Map<string, VibeFileEntry>): void {
    if (this.storage === null) {
      this.memoryFallback.clear();
      for (const [key, entry] of entries) {
        this.memoryFallback.set(key, { ...entry });
      }
      return;
    }

    const record: Record<string, VibeFileEntry> = {};
    for (const [key, entry] of entries) {
      record[key] = entry;
    }
    this.storage.setItem(this.storageKey, JSON.stringify(record));
  }

  listFiles(): VibeFileEntry[] {
    const entries = this.loadEntries();
    return Array.from(entries.values())
      .map((entry) => ({ ...entry }))
      .sort((a, b) => a.filename.localeCompare(b.filename));
  }

  readFile(filename: string): VibeFileEntry | null {
    const validation = validateFilename(filename);
    if (!validation.ok) {
      return null;
    }
    const entries = this.loadEntries();
    const entry = entries.get(validation.normalized);
    return entry ? { ...entry } : null;
  }

  writeFile(filename: string, content: string): VibeFileEntry {
    const validation = validateFilename(filename);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    const entries = this.loadEntries();
    const entry: VibeFileEntry = {
      filename: validation.normalized,
      content,
      updatedAt: new Date().toISOString(),
    };
    entries.set(validation.normalized, entry);
    this.saveEntries(entries);
    return { ...entry };
  }

  deleteFile(filename: string): void {
    const validation = validateFilename(filename);
    if (!validation.ok) {
      return;
    }
    const entries = this.loadEntries();
    if (entries.delete(validation.normalized)) {
      this.saveEntries(entries);
    }
  }
}
