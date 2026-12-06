import * as fs from "node:fs/promises";
import { estimateTextTokens } from "@self-evolving/core";

const DEFAULT_RECENCY_WEIGHT = 0.25;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "have",
  "had",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "will",
  "with",
  "you",
  "your",
  "we",
  "our",
  "they",
  "their",
  "not",
  "but",
  "can",
  "about",
  "into",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "all",
  "any",
]);

const TIMESTAMP_LINE_REGEX = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*(.+)$/;

export interface MemoryEntry {
  text: string;
  raw: string;
  timestampMs?: number;
  index: number;
}

export interface MemoryRetrievalOptions {
  maxTokens: number;
  maxEntries?: number;
  recencyWeight?: number;
}

export function formatMemoryEntry(fact: string, timestamp: Date = new Date()): string {
  return `[${timestamp.toISOString()}] ${fact.trim()}`;
}

export function parseMemoryLines(input: string | readonly string[]): MemoryEntry[] {
  const lines = typeof input === "string" ? input.split(/\r?\n/) : input;
  const entries: MemoryEntry[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const match = TIMESTAMP_LINE_REGEX.exec(trimmed);
    if (match) {
      const parsedTime = Date.parse(match[1]!);
      if (!Number.isNaN(parsedTime)) {
        entries.push({
          text: match[2]!.trim(),
          raw: trimmed,
          timestampMs: parsedTime,
          index: entries.length,
        });
        continue;
      }
    }

    entries.push({
      text: trimmed,
      raw: trimmed,
      index: entries.length,
    });
  }

  return entries;
}

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
  return new Set(tokens);
}

export function retrieveRelevantMemories(
  memories: string | readonly string[],
  query: string,
  options: MemoryRetrievalOptions
): string[] {
  if (options.maxTokens <= 0) {
    return [];
  }

  const entries = parseMemoryLines(memories);
  if (entries.length === 0) {
    return [];
  }

  const recencyWeight = options.recencyWeight ?? DEFAULT_RECENCY_WEIGHT;
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
  const queryTokens = tokenize(query);

  const timestamps = entries
    .map((e) => e.timestampMs)
    .filter((ts): ts is number => ts !== undefined);
  const minTs = timestamps.length > 0 ? Math.min(...timestamps) : 0;
  const maxTs = timestamps.length > 0 ? Math.max(...timestamps) : 0;
  const tsSpan = maxTs - minTs;

  const scored = entries.map((entry) => {
    let keywordScore = 0;
    if (queryTokens.size > 0) {
      const entryTokens = tokenize(entry.text);
      let matches = 0;
      for (const qToken of queryTokens) {
        if (entryTokens.has(qToken)) {
          matches++;
        }
      }
      keywordScore = matches / queryTokens.size;
    }

    let recencyScore: number;
    if (entry.timestampMs !== undefined && timestamps.length > 0) {
      recencyScore = tsSpan > 0 ? (entry.timestampMs - minTs) / tsSpan : 1;
    } else {
      recencyScore = entries.length > 1 ? entry.index / (entries.length - 1) : 1;
    }

    const totalScore = keywordScore + recencyWeight * recencyScore;
    return { entry, keywordScore, recencyScore, totalScore };
  });

  scored.sort((a, b) => {
    if (b.totalScore !== a.totalScore) {
      return b.totalScore - a.totalScore;
    }
    if (b.recencyScore !== a.recencyScore) {
      return b.recencyScore - a.recencyScore;
    }
    return b.entry.index - a.entry.index;
  });

  const selected: string[] = [];
  for (const item of scored) {
    if (selected.length >= maxEntries) {
      break;
    }

    const candidate = [...selected, item.entry.text];
    if (estimateTextTokens(candidate.join("\n")) <= options.maxTokens) {
      selected.push(item.entry.text);
    }
  }

  return selected;
}

export async function buildBudgetedSystemPrompt(
  memoryFilePath: string,
  basePrompt: string,
  query: string,
  options: MemoryRetrievalOptions
): Promise<string> {
  let raw: string;
  try {
    raw = await fs.readFile(memoryFilePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return basePrompt;
    }
    throw err;
  }

  if (raw.trim().length === 0) {
    return basePrompt;
  }

  const selected = retrieveRelevantMemories(raw, query, options);
  if (selected.length === 0) {
    return basePrompt;
  }

  return `${basePrompt}\n\nRelevant prior memories:\n${selected.join("\n")}`;
}

export class MemoryRetriever {
  private readonly defaultOptions: MemoryRetrievalOptions;

  constructor(options: MemoryRetrievalOptions) {
    this.defaultOptions = { ...options };
  }

  public retrieve(
    memories: string | readonly string[],
    query: string,
    overrides?: Partial<MemoryRetrievalOptions>
  ): string[] {
    return retrieveRelevantMemories(memories, query, {
      ...this.defaultOptions,
      ...overrides,
    });
  }

  public async buildSystemPrompt(
    memoryFilePath: string,
    basePrompt: string,
    query: string,
    overrides?: Partial<MemoryRetrievalOptions>
  ): Promise<string> {
    return buildBudgetedSystemPrompt(memoryFilePath, basePrompt, query, {
      ...this.defaultOptions,
      ...overrides,
    });
  }
}
