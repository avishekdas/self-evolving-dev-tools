import DOMPurify from "dompurify";
import { isSafeSetAttrName, type DiffOp } from "@self-evolving/vibe-os-shared";

export const VIBE_FORBID_TAGS = [
  "form",
  "base",
  "meta",
  "link",
  "iframe",
  "object",
  "embed",
  "script",
  "template",
] as const;

export const VIBE_FORBID_ATTR = [
  "formaction",
  "xlink:href",
  "srcdoc",
  "action",
  "method",
  "poster",
  "background",
  "dynsrc",
  "lowsrc",
] as const;

const NONCE_PATTERN = /^[A-Za-z0-9+/_=-]+$/;

/**
 * Sanitizes untrusted HTML for sandboxed VibeOS app rendering using DOMPurify.
 */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_TAGS: [...VIBE_FORBID_TAGS],
    FORBID_ATTR: [...VIBE_FORBID_ATTR],
  });
}

/**
 * Sanitizes a list of DiffOps: purifies `replace`/`append` HTML fragments,
 * preserves `remove` ops, and drops `setAttr` ops whose attribute fails `isSafeSetAttrName`.
 */
export function sanitizeDiffOps(ops: readonly DiffOp[]): DiffOp[] {
  const sanitized: DiffOp[] = [];
  for (const op of ops) {
    switch (op.op) {
      case "replace":
      case "append": {
        sanitized.push({
          ...op,
          html: sanitizeHtml(op.html),
        });
        break;
      }
      case "remove": {
        sanitized.push({ ...op });
        break;
      }
      case "setAttr": {
        if (isSafeSetAttrName(op.name)) {
          sanitized.push({ ...op });
        }
        break;
      }
    }
  }
  return sanitized;
}

/**
 * Generates a cryptographic URL-safe base64 nonce suitable for CSP and bridge sessions.
 */
export function generateNonce(byteLength = 16): string {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new RangeError("byteLength must be a positive integer");
  }
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);

  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Builds the strict Content-Security-Policy header value for a sandboxed app iframe.
 */
export function buildSandboxCsp(nonce: string): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Invalid CSP nonce");
  }
  return (
    `default-src 'none'; ` +
    `style-src 'unsafe-inline'; ` +
    `script-src 'nonce-${nonce}'; ` +
    `form-action 'none'; ` +
    `base-uri 'none'; ` +
    `object-src 'none'; ` +
    `connect-src 'none';`
  );
}
