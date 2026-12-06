import type { Message, ModelProvider } from "@self-evolving/core";
import { CatalogAppSchema, type CatalogApp } from "@self-evolving/vibe-os-shared";

const MIN_CATALOG_APPS = 3;
const MAX_CATALOG_APPS = 7;

export interface CatalogGeneratorOptions {
  provider: ModelProvider;
  model?: string;
}

function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug.length > 0 ? slug : "vibe-app";
}

function titleCase(input: string): string {
  const words = input
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .slice(0, 4);
  if (words.length === 0) {
    return "Vibe";
  }
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function extractJsonCandidates(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)```/i.exec(trimmed);
  if (fenced && fenced[1]) {
    candidates.unshift(fenced[1].trim());
  }

  const arrayStart = trimmed.indexOf("[");
  const arrayEnd = trimmed.lastIndexOf("]");
  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    candidates.push(trimmed.slice(arrayStart, arrayEnd + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        "apps" in parsed &&
        Array.isArray((parsed as { apps: unknown }).apps)
      ) {
        return (parsed as { apps: unknown[] }).apps;
      }
    } catch {
      // Try next candidate
    }
  }

  return [];
}

/**
 * Deterministic fallback apps guaranteeing 3-7 valid CatalogApp items
 * even when the LLM returns malformed output or fewer than 3 apps.
 */
export function buildFallbackCatalogApps(query: string): CatalogApp[] {
  const normalized = query.trim().toLowerCase();

  if (/\b(cat|cats|feline|kitty|meow)\b/.test(normalized)) {
    return [
      {
        id: "cat-pilot",
        name: "Cat Pilot",
        icon: "🐱",
        description:
          "Ultimate AI copilot built for cats: purr-powered code completion, keyboard-walk recovery, and laser-pointer refactoring.",
        category: "Developer Tools",
        initialPrompt: `Build the Cat Pilot desktop app inspired by "${query.trim()}". Include a feline code editor, paw-print autocomplete suggestions, and a purr-meter status bar.`,
      },
      {
        id: "whisker-studio",
        name: "Whisker Studio",
        icon: "🐾",
        description:
          "Visual workspace for designing cat-friendly prompts, treats trackers, and automated nap timers.",
        category: "Productivity",
        initialPrompt: `Build Whisker Studio for "${query.trim()}".`,
      },
      {
        id: "laser-debugger",
        name: "Laser Debugger",
        icon: "🔴",
        description:
          "Interactive bug chaser that spotlights elusive issues with a glowing red dot.",
        category: "Utilities",
        initialPrompt: `Build Laser Debugger for "${query.trim()}".`,
      },
      {
        id: "sunbeam-notes",
        name: "Sunbeam Notes",
        icon: "☀️",
        description:
          "Cozy scratchpad with file save/open support for feline engineering notes.",
        category: "Notes",
        initialPrompt: `Build Sunbeam Notes for "${query.trim()}".`,
      },
    ];
  }

  const baseSlug = slugify(query);
  const label = titleCase(query);

  return [
    {
      id: `${baseSlug}-studio`,
      name: `${label} Studio`,
      icon: "✨",
      description: `Interactive desktop workspace tailored for ${query.trim() || "your workflow"}.`,
      category: "Featured",
      initialPrompt: `Build ${label} Studio for "${query.trim()}".`,
    },
    {
      id: `${baseSlug}-explorer`,
      name: `${label} Explorer`,
      icon: "🧭",
      description: `Browse, filter, and inspect live ideas around ${query.trim() || "this topic"}.`,
      category: "Utilities",
      initialPrompt: `Build ${label} Explorer for "${query.trim()}".`,
    },
    {
      id: `${baseSlug}-workbench`,
      name: `${label} Workbench`,
      icon: "🛠️",
      description: `Hands-on toolkit with quick actions and exportable notes for ${query.trim() || "daily tasks"}.`,
      category: "Productivity",
      initialPrompt: `Build ${label} Workbench for "${query.trim()}".`,
    },
    {
      id: `${baseSlug}-notebook`,
      name: `${label} Notebook`,
      icon: "📓",
      description: `Lightweight scratchpad and organizer built for ${query.trim() || "fast capture"}.`,
      category: "Notes",
      initialPrompt: `Build ${label} Notebook for "${query.trim()}".`,
    },
  ];
}

/**
 * Generates 3 to 7 validated `CatalogApp` entries for any search query
 * using a `ModelProvider`, with deterministic fallback guarantees.
 */
export class CatalogGenerator {
  private readonly provider: ModelProvider;
  private readonly model?: string;

  constructor(options: CatalogGeneratorOptions) {
    this.provider = options.provider;
    this.model = options.model;
  }

  public async generate(query: string): Promise<CatalogApp[]> {
    const cleanQuery = query.trim();
    const messages: Message[] = [
      {
        role: "system",
        content: [
          "You are the Vibe OS Infinite App Catalog generator.",
          "Given a user's search query, invent 4 to 6 creative, immediately usable desktop apps.",
          "Respond ONLY with a JSON array of objects matching:",
          '{ "id": string, "name": string, "icon": string (single emoji), "description": string, "category"?: string, "initialPrompt"?: string }',
        ].join("\n"),
      },
      {
        role: "user",
        content: `Generate desktop apps for search query: "${cleanQuery}"`,
      },
    ];

    const validApps: CatalogApp[] = [];
    const seenIds = new Set<string>();

    try {
      const result = await this.provider.complete(messages, [], {
        model: this.model,
        responseFormat: "json",
      });

      const rawItems = extractJsonCandidates(result.content);
      for (const item of rawItems) {
        const parsed = CatalogAppSchema.safeParse(item);
        if (!parsed.success) {
          continue;
        }
        if (seenIds.has(parsed.data.id)) {
          continue;
        }
        seenIds.add(parsed.data.id);
        validApps.push(parsed.data);
        if (validApps.length >= MAX_CATALOG_APPS) {
          break;
        }
      }
    } catch {
      // Fall through to deterministic fallback
    }

    if (validApps.length < MIN_CATALOG_APPS) {
      const fallbacks = buildFallbackCatalogApps(cleanQuery);
      for (const fallback of fallbacks) {
        if (seenIds.has(fallback.id)) {
          continue;
        }
        seenIds.add(fallback.id);
        validApps.push(fallback);
        if (validApps.length >= Math.max(MIN_CATALOG_APPS, 4)) {
          break;
        }
      }
    }

    return validApps.slice(0, MAX_CATALOG_APPS);
  }
}
