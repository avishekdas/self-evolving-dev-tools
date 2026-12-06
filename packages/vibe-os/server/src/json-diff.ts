import { z } from "zod";
import {
  DiffOpListSchema,
  SAFE_SET_ATTR_EXACT,
  isSafeSetAttrName,
  type DiffOp,
} from "@self-evolving/vibe-os-shared";

export type JsonDiffParseResult =
  | { ok: true; ops: DiffOp[] }
  | { ok: false; error: string; retryPrompt: string };

export interface JsonDiffRetryOptions {
  initialContent: string;
  maxRetries?: number;
  requestRetry: (retryPrompt: string, attempt: number) => Promise<string>;
}

export type JsonDiffRetryResult =
  | { ok: true; ops: DiffOp[]; attempts: number }
  | { ok: false; error: string; attempts: number };

const DEFAULT_MAX_RETRIES = 2;

const WrappedDiffOpsSchema = z.object({
  ops: DiffOpListSchema,
});

const SAFE_ATTR_LIST = `${Array.from(SAFE_SET_ATTR_EXACT).join(", ")}, aria-*, data-*`;

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }

  if (trimmed.startsWith("```")) {
    const directFenceMatch =
      /^```(?:json(?![a-zA-Z0-9_-]))?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    if (directFenceMatch && directFenceMatch[1] !== undefined) {
      return directFenceMatch[1].trim();
    }
  }

  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    const embeddedFenceMatch =
      /```(?:json(?![a-zA-Z0-9_-]))?\s*\r?\n([\s\S]*?)```/i.exec(trimmed);
    if (embeddedFenceMatch && embeddedFenceMatch[1] !== undefined) {
      return embeddedFenceMatch[1].trim();
    }
  }

  return trimmed;
}

function formatZodIssues(issues: readonly z.ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${pathStr}: ${issue.message}`;
    })
    .join("; ");
}

function buildRetryPrompt(error: string): string {
  return [
    `Your previous JSON diff response was invalid: ${error}`,
    "Respond ONLY with valid JSON matching either DiffOp[] or {\"ops\": DiffOp[]}.",
    "Allowed DiffOp objects:",
    '  - {"op": "replace", "targetId": "<non-empty id>", "html": "<html string>"}',
    '  - {"op": "append", "targetId": "<non-empty id>", "html": "<html string>"}',
    '  - {"op": "setAttr", "targetId": "<non-empty id>", "name": "<safe attr>", "value": "<string | boolean>"}',
    '  - {"op": "remove", "targetId": "<non-empty id>"}',
    `Safe setAttr attribute allowlist: ${SAFE_ATTR_LIST}. Event handlers and URL attributes (e.g., onclick, onerror, href, src) are forbidden.`,
  ].join("\n");
}

function failParse(error: string): JsonDiffParseResult {
  return {
    ok: false,
    error,
    retryPrompt: buildRetryPrompt(error),
  };
}

/**
 * Parses and validates JSON-formatted DiffOp operations (Phase B structured diff),
 * accepting either `DiffOp[]` or `{ ops: DiffOp[] }` and enforcing `isSafeSetAttrName`.
 */
export function parseJsonDiffOps(raw: string): JsonDiffParseResult {
  const cleaned = stripJsonCodeFences(raw);
  if (cleaned.length === 0) {
    return failParse(
      'Empty response; expected a JSON array of DiffOp objects or { "ops": DiffOp[] }.'
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return failParse(`Invalid JSON: ${detail}`);
  }

  let ops: DiffOp[];
  if (Array.isArray(parsed)) {
    const validation = DiffOpListSchema.safeParse(parsed);
    if (!validation.success) {
      return failParse(
        `DiffOp[] schema validation failed: ${formatZodIssues(validation.error.issues)}`
      );
    }
    ops = validation.data;
  } else if (typeof parsed === "object" && parsed !== null) {
    const validation = WrappedDiffOpsSchema.safeParse(parsed);
    if (!validation.success) {
      return failParse(
        `{ ops: DiffOp[] } schema validation failed: ${formatZodIssues(validation.error.issues)}`
      );
    }
    ops = validation.data.ops;
  } else {
    return failParse(
      'Expected a JSON array of DiffOp objects or an object with an "ops" array.'
    );
  }

  const unsafeViolations: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op && op.op === "setAttr" && !isSafeSetAttrName(op.name)) {
      unsafeViolations.push(
        `Unsafe setAttr attribute "${op.name}" at ops[${i}] (targetId "${op.targetId}")`
      );
    }
  }

  if (unsafeViolations.length > 0) {
    return failParse(
      `${unsafeViolations.join("; ")}. Allowed attributes: ${SAFE_ATTR_LIST}.`
    );
  }

  return { ok: true, ops };
}

/**
 * Resolves JSON DiffOps from an initial LLM output and executes bounded retry loops
 * with validation feedback prompts whenever parsing or safety checks fail.
 */
export async function resolveJsonDiffWithRetry(
  options: JsonDiffRetryOptions
): Promise<JsonDiffRetryResult> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));

  let currentResult = parseJsonDiffOps(options.initialContent);
  if (currentResult.ok) {
    return {
      ok: true,
      ops: currentResult.ops,
      attempts: 1,
    };
  }

  for (let retry = 1; retry <= maxRetries; retry++) {
    const nextRaw = await options.requestRetry(currentResult.retryPrompt, retry);
    currentResult = parseJsonDiffOps(nextRaw);
    if (currentResult.ok) {
      return {
        ok: true,
        ops: currentResult.ops,
        attempts: 1 + retry,
      };
    }
  }

  return {
    ok: false,
    error: currentResult.error,
    attempts: 1 + maxRetries,
  };
}
