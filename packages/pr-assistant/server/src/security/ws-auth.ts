import * as crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

export const DEFAULT_TICKET_TTL_MS = 30_000;
export const DEFAULT_MAX_CLIENT_TOOL_OUTPUT_CHARS = 12_000;

/**
 * Constant-time token comparison that hashes both inputs with SHA-256 before
 * comparing the 32-byte digests with `crypto.timingSafeEqual`, leaking neither
 * content nor length via timing side channels.
 */
export function constantTimeTokenEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export interface UpgradeTicketMetadata {
  sessionId?: string;
}

export interface IssuedUpgradeTicket {
  ticket: string;
  expiresAt: number;
}

export interface UpgradeTicketStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

interface StoredTicket {
  expiresAt: number;
  metadata?: UpgradeTicketMetadata;
}

/**
 * Issues and validates short-lived, single-use cryptographic WebSocket upgrade
 * tickets for browser clients (avoiding credentials in URL query strings).
 */
export class UpgradeTicketStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly tickets = new Map<string, StoredTicket>();

  constructor(options: UpgradeTicketStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TICKET_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    this.purgeExpired();
    return this.tickets.size;
  }

  issue(metadata?: UpgradeTicketMetadata): IssuedUpgradeTicket {
    this.purgeExpired();
    const ticket = crypto.randomBytes(32).toString("base64url");
    const expiresAt = this.now() + this.ttlMs;
    this.tickets.set(ticket, { expiresAt, metadata });
    return { ticket, expiresAt };
  }

  consume(ticket: string): boolean {
    this.purgeExpired();
    if (!ticket) {
      return false;
    }

    let matchedKey: string | null = null;
    for (const storedKey of this.tickets.keys()) {
      if (constantTimeTokenEqual(storedKey, ticket)) {
        matchedKey = storedKey;
      }
    }

    if (matchedKey === null) {
      return false;
    }

    this.tickets.delete(matchedKey);
    return true;
  }

  purgeExpired(): void {
    const current = this.now();
    for (const [key, entry] of this.tickets.entries()) {
      if (current >= entry.expiresAt) {
        this.tickets.delete(key);
      }
    }
  }
}

export interface WsSecurityOptions {
  /** Bearer tokens for non-browser `/ahp` and `/ws` clients via `Authorization: Bearer <token>`. */
  bearerTokens?: string[];
  /** Single-use upgrade ticket store for browser `/ws` upgrades. */
  ticketStore?: UpgradeTicketStore;
  /** Exact-match allowlist for the `Origin` header. */
  allowedOrigins: string[];
  /** Exact-match allowlist for the `Host` header (DNS rebinding protection). */
  allowedHosts: string[];
  /** When true, ticket-authenticated (browser WS) upgrades must present an allowed `Origin` header. */
  requireOriginForBrowserWs?: boolean;
  /** Optional allowlist for tunneled `client.<tool>` names. */
  allowedClientTools?: string[];
  /** Max characters retained from tunneled client tool outputs (default 12_000). */
  maxClientToolOutputChars?: number;
}

export type AuthFailureCode =
  | "QUERY_TOKEN_FORBIDDEN"
  | "HOST_NOT_ALLOWED"
  | "ORIGIN_NOT_ALLOWED"
  | "UNAUTHORIZED";

export type AuthResult =
  | { ok: true; method: "bearer" | "ticket" }
  | {
      ok: false;
      statusCode: 400 | 401 | 403;
      code: AuthFailureCode;
      reason: string;
    };

function getHeaderString(
  value: string | string[] | undefined
): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0];
  }
  return undefined;
}

function hasForbiddenQueryToken(rawUrl: string | undefined): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower === "token" || lower === "access_token") {
        return true;
      }
    }
  } catch {
    return /(?:^|[?&])(?:token|access_token)=/i.test(rawUrl);
  }
  return false;
}

function extractBearerToken(
  authorizationHeader: string | undefined
): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  const rawToken = match?.[1];
  if (!rawToken) {
    return null;
  }
  const token = rawToken.trim();
  return token.length > 0 ? token : null;
}

function extractUpgradeTicket(
  headers: IncomingMessage["headers"]
): string | null {
  const directHeader = getHeaderString(headers["x-upgrade-ticket"])?.trim();
  if (directHeader) {
    return directHeader;
  }

  const protocolHeader = getHeaderString(headers["sec-websocket-protocol"]);
  if (!protocolHeader) {
    return null;
  }

  for (const part of protocolHeader.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("ticket.")) {
      const value = trimmed.slice("ticket.".length).trim();
      if (value.length > 0) {
        return value;
      }
    }
  }

  return null;
}

/**
 * Authenticates and validates an incoming WebSocket or AHP upgrade request
 * against query-token prohibition, Host allowlist, Origin allowlist, and
 * Bearer / single-use ticket credentials.
 */
export function authenticateUpgradeRequest(
  req: Pick<IncomingMessage, "url" | "headers">,
  options: WsSecurityOptions
): AuthResult {
  if (hasForbiddenQueryToken(req.url)) {
    return {
      ok: false,
      statusCode: 401,
      code: "QUERY_TOKEN_FORBIDDEN",
      reason: "Credentials must not be passed in URL query parameters.",
    };
  }

  const host = getHeaderString(req.headers.host)?.trim();
  if (!host || !options.allowedHosts.includes(host)) {
    return {
      ok: false,
      statusCode: 403,
      code: "HOST_NOT_ALLOWED",
      reason: host
        ? `Host "${host}" is not in the allowedHosts allowlist.`
        : "Missing Host header.",
    };
  }

  const origin = getHeaderString(req.headers.origin);
  if (origin !== undefined && !options.allowedOrigins.includes(origin)) {
    return {
      ok: false,
      statusCode: 403,
      code: "ORIGIN_NOT_ALLOWED",
      reason: `Origin "${origin}" is not in the allowedOrigins allowlist.`,
    };
  }

  const bearerToken = extractBearerToken(
    getHeaderString(req.headers.authorization)
  );
  if (bearerToken && options.bearerTokens && options.bearerTokens.length > 0) {
    let matched = false;
    for (const candidate of options.bearerTokens) {
      if (candidate.length > 0 && constantTimeTokenEqual(candidate, bearerToken)) {
        matched = true;
      }
    }
    if (matched) {
      return { ok: true, method: "bearer" };
    }
  }

  const ticket = extractUpgradeTicket(req.headers);
  if (ticket && options.ticketStore) {
    if (options.requireOriginForBrowserWs && origin === undefined) {
      return {
        ok: false,
        statusCode: 403,
        code: "ORIGIN_NOT_ALLOWED",
        reason: "Origin header is required for browser WebSocket upgrades.",
      };
    }
    if (options.ticketStore.consume(ticket)) {
      return { ok: true, method: "ticket" };
    }
  }

  return {
    ok: false,
    statusCode: 401,
    code: "UNAUTHORIZED",
    reason: "Missing or invalid authentication credentials.",
  };
}

export type ClientToolValidationResult =
  | { ok: true; normalizedName: string }
  | { ok: false; reason: string };

const UNPREFIXED_TOOL_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const PREFIXED_TOOL_SUFFIX_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function normalizeClientToolName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..")) {
    return null;
  }
  if (trimmed.startsWith("client.")) {
    const suffix = trimmed.slice("client.".length);
    if (!PREFIXED_TOOL_SUFFIX_RE.test(suffix)) {
      return null;
    }
    return trimmed;
  }
  if (UNPREFIXED_TOOL_RE.test(trimmed)) {
    return `client.${trimmed}`;
  }
  return null;
}

/**
 * Validates and normalizes a tunneled client tool invocation name (`client.<tool>`),
 * rejecting invalid namespaces/characters and enforcing an optional allowlist.
 */
export function validateClientToolInvocation(
  toolName: string,
  allowedTools?: readonly string[]
): ClientToolValidationResult {
  const normalizedName = normalizeClientToolName(toolName);
  if (!normalizedName) {
    return {
      ok: false,
      reason: `Invalid client tool name "${toolName}". Must be a valid "client.<name>" identifier.`,
    };
  }

  if (allowedTools !== undefined) {
    const allowedSet = new Set<string>();
    for (const entry of allowedTools) {
      const normalizedAllowed = normalizeClientToolName(entry);
      if (normalizedAllowed) {
        allowedSet.add(normalizedAllowed);
      }
    }
    if (!allowedSet.has(normalizedName)) {
      return {
        ok: false,
        reason: `Client tool "${normalizedName}" is not in the allowedTools allowlist.`,
      };
    }
  }

  return { ok: true, normalizedName };
}

export interface CappedToolOutput {
  text: string;
  truncated: boolean;
}

const TRUNCATION_SUFFIX = "\n...[truncated]";

/**
 * Caps tunneled client tool output to `maxChars` characters to prevent unbounded
 * payload injection into server memory or model context.
 */
export function capClientToolOutput(
  output: string,
  maxChars: number = DEFAULT_MAX_CLIENT_TOOL_OUTPUT_CHARS
): CappedToolOutput {
  const limit = Math.max(0, Math.floor(maxChars));
  if (output.length <= limit) {
    return { text: output, truncated: false };
  }

  if (limit <= TRUNCATION_SUFFIX.length) {
    return {
      text: output.slice(0, limit),
      truncated: true,
    };
  }

  const sliceLen = limit - TRUNCATION_SUFFIX.length;
  return {
    text: `${output.slice(0, sliceLen)}${TRUNCATION_SUFFIX}`,
    truncated: true,
  };
}
