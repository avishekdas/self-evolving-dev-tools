import {
  isSafeSetAttrName,
  type DiffOp,
} from "@self-evolving/vibe-os-shared";

const BOOLEAN_ATTRS = new Set(["checked", "disabled"]);

function stripCodeFences(raw: string): string {
  return raw
    .replace(/^```[a-zA-Z0-9_-]*\s*\r?\n?/gm, "")
    .replace(/\r?\n?```\s*$/gm, "");
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrSource)) !== null) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      attrs[key] = val;
    }
  }
  return attrs;
}

function normalizeSetAttrValue(name: string, rawValue: string): string | boolean {
  const lowerName = name.trim().toLowerCase();
  if (BOOLEAN_ATTRS.has(lowerName)) {
    const lowerVal = rawValue.trim().toLowerCase();
    if (lowerVal === "true") {
      return true;
    }
    if (lowerVal === "false") {
      return false;
    }
  }
  return rawValue;
}

/**
 * Phase A regex-based parser emitting the unified `DiffOp[]` contract
 * while preserving exact document order across mixed operations.
 */
export function parseDiffOps(raw: string): DiffOp[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }

  const cleaned = stripCodeFences(raw);
  const ops: DiffOp[] = [];

  const combinedRegex =
    /<(replace|append)\b([^>]*)>([\s\S]*?)<\/\1>|<remove\b([^>]*?)(?:\s*\/>|>\s*<\/remove>)|<set-attr\b([^>]*?)(?:\s*\/>|>\s*<\/set-attr>)/gi;

  let match: RegExpExecArray | null;
  while ((match = combinedRegex.exec(cleaned)) !== null) {
    const blockTag = match[1]?.toLowerCase();
    if (blockTag === "replace" || blockTag === "append") {
      const attrs = parseTagAttributes(match[2] ?? "");
      const targetId = (attrs.id ?? attrs.target ?? "").trim();
      const html = (match[3] ?? "").trim();
      if (targetId.length > 0) {
        ops.push({
          op: blockTag,
          targetId,
          html,
        });
      }
      continue;
    }

    if (match[4] !== undefined) {
      const attrs = parseTagAttributes(match[4]);
      const targetId = (attrs.id ?? attrs.target ?? "").trim();
      if (targetId.length > 0) {
        ops.push({
          op: "remove",
          targetId,
        });
      }
      continue;
    }

    if (match[5] !== undefined) {
      const attrs = parseTagAttributes(match[5]);
      const targetId = (attrs.id ?? attrs.target ?? "").trim();
      const name = (attrs.name ?? "").trim();
      const rawValue = attrs.value;
      if (
        targetId.length > 0 &&
        name.length > 0 &&
        rawValue !== undefined &&
        isSafeSetAttrName(name)
      ) {
        ops.push({
          op: "setAttr",
          targetId,
          name,
          value: normalizeSetAttrValue(name, rawValue),
        });
      }
    }
  }

  return ops;
}

/**
 * Extracts initial HTML from markdown code fences (```html ... ``` or ``` ... ```)
 * or returns the trimmed raw HTML string.
 */
export function extractInitialHtml(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const fencedMatch = /```(?:html|xml)?\s*\r?\n([\s\S]*?)```/i.exec(trimmed);
  if (fencedMatch && fencedMatch[1] !== undefined) {
    return fencedMatch[1].trim();
  }

  return trimmed;
}
