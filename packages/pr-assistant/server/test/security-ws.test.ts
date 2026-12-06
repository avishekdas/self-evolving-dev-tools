import { describe, expect, it } from "vitest";
import {
  UpgradeTicketStore,
  authenticateUpgradeRequest,
  capClientToolOutput,
  constantTimeTokenEqual,
  validateClientToolInvocation,
  type WsSecurityOptions,
} from "../src/security/ws-auth.js";

describe("security/ws-auth (SEC-4)", () => {
  describe("constantTimeTokenEqual", () => {
    it("returns true for identical tokens and false for mismatched tokens", () => {
      expect(constantTimeTokenEqual("secret-token-123", "secret-token-123")).toBe(
        true
      );
      expect(constantTimeTokenEqual("secret-token-123", "secret-token-124")).toBe(
        false
      );
    });

    it("handles different lengths without throwing", () => {
      expect(constantTimeTokenEqual("short", "much-longer-token-value")).toBe(
        false
      );
      expect(constantTimeTokenEqual("", "non-empty")).toBe(false);
    });
  });

  describe("UpgradeTicketStore", () => {
    it("issues high-entropy single-use tickets and rejects replay", () => {
      let now = 1_000;
      const store = new UpgradeTicketStore({ ttlMs: 30_000, now: () => now });

      const { ticket, expiresAt } = store.issue({ sessionId: "sess-1" });
      expect(ticket.length).toBeGreaterThanOrEqual(40);
      expect(expiresAt).toBe(31_000);

      // First consumption succeeds
      expect(store.consume(ticket)).toBe(true);
      // Replay fails (single-use)
      expect(store.consume(ticket)).toBe(false);
    });

    it("expires tickets after ttlMs and purges expired entries", () => {
      let now = 10_000;
      const store = new UpgradeTicketStore({ ttlMs: 5_000, now: () => now });

      const { ticket } = store.issue();
      expect(store.size).toBe(1);
      now = 15_000; // exactly at expiry
      expect(store.consume(ticket)).toBe(false);
      expect(store.size).toBe(0);
    });

    it("rejects empty or unknown tickets", () => {
      const store = new UpgradeTicketStore();
      store.issue();
      expect(store.consume("")).toBe(false);
      expect(store.consume("not-a-real-ticket")).toBe(false);
    });
  });

  describe("authenticateUpgradeRequest", () => {
    const baseOptions = (ticketStore?: UpgradeTicketStore): WsSecurityOptions => ({
      bearerTokens: ["ahp-secret-token"],
      ticketStore,
      allowedOrigins: ["http://127.0.0.1:5173", "http://localhost:5173"],
      allowedHosts: ["127.0.0.1:3001", "localhost:3001"],
    });

    it("rejects ?token= query parameter with 401 QUERY_TOKEN_FORBIDDEN even with a valid token", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ws?token=ahp-secret-token",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://127.0.0.1:5173",
            authorization: "Bearer ahp-secret-token",
          },
        },
        baseOptions()
      );

      expect(result).toEqual({
        ok: false,
        statusCode: 401,
        code: "QUERY_TOKEN_FORBIDDEN",
        reason: expect.any(String),
      });
    });

    it("rejects ?access_token= query parameter with 401 QUERY_TOKEN_FORBIDDEN", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ahp?foo=1&access_token=ahp-secret-token",
          headers: {
            host: "localhost:3001",
          },
        },
        baseOptions()
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.statusCode).toBe(401);
        expect(result.code).toBe("QUERY_TOKEN_FORBIDDEN");
      }
    });

    it("rejects disallowed Host header (DNS rebinding protection) with 403 HOST_NOT_ALLOWED", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "evil.attacker.com:3001",
            authorization: "Bearer ahp-secret-token",
          },
        },
        baseOptions()
      );

      expect(result).toEqual({
        ok: false,
        statusCode: 403,
        code: "HOST_NOT_ALLOWED",
        reason: expect.any(String),
      });
    });

    it("rejects missing Host header with 403 HOST_NOT_ALLOWED", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            authorization: "Bearer ahp-secret-token",
          },
        },
        baseOptions()
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.statusCode).toBe(403);
        expect(result.code).toBe("HOST_NOT_ALLOWED");
      }
    });

    it("rejects spoofed Origin prefix/substring tricks with 403 ORIGIN_NOT_ALLOWED", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://127.0.0.1:5173.evil.com",
            authorization: "Bearer ahp-secret-token",
          },
        },
        baseOptions()
      );

      expect(result).toEqual({
        ok: false,
        statusCode: 403,
        code: "ORIGIN_NOT_ALLOWED",
        reason: expect.any(String),
      });
    });

    it("allows non-browser client with no Origin header when authenticated via Bearer token", () => {
      const result = authenticateUpgradeRequest(
        {
          url: "/ahp",
          headers: {
            host: "127.0.0.1:3001",
            authorization: "Bearer ahp-secret-token",
          },
        },
        baseOptions()
      );

      expect(result).toEqual({ ok: true, method: "bearer" });
    });

    it("authenticates browser WS via Sec-WebSocket-Protocol ticket.<value> (single-use)", () => {
      const store = new UpgradeTicketStore({ ttlMs: 30_000 });
      const { ticket } = store.issue({ sessionId: "s1" });

      const first = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "localhost:3001",
            origin: "http://localhost:5173",
            "sec-websocket-protocol": `pr-assistant.v1, ticket.${ticket}`,
          },
        },
        baseOptions(store)
      );
      expect(first).toEqual({ ok: true, method: "ticket" });

      // Second attempt with the same ticket must fail
      const replay = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "localhost:3001",
            origin: "http://localhost:5173",
            "sec-websocket-protocol": `pr-assistant.v1, ticket.${ticket}`,
          },
        },
        baseOptions(store)
      );
      expect(replay.ok).toBe(false);
      if (!replay.ok) {
        expect(replay.statusCode).toBe(401);
        expect(replay.code).toBe("UNAUTHORIZED");
      }
    });

    it("authenticates via X-Upgrade-Ticket header", () => {
      const store = new UpgradeTicketStore();
      const { ticket } = store.issue();

      const result = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://127.0.0.1:5173",
            "x-upgrade-ticket": ticket,
          },
        },
        baseOptions(store)
      );

      expect(result).toEqual({ ok: true, method: "ticket" });
    });

    it("enforces requireOriginForBrowserWs when authenticating with a ticket without Origin", () => {
      const store = new UpgradeTicketStore();
      const { ticket } = store.issue();

      const result = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "127.0.0.1:3001",
            "x-upgrade-ticket": ticket,
          },
        },
        {
          ...baseOptions(store),
          requireOriginForBrowserWs: true,
        }
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.statusCode).toBe(403);
        expect(result.code).toBe("ORIGIN_NOT_ALLOWED");
      }

      // Non-browser Bearer client without Origin is still allowed even when requireOriginForBrowserWs is true
      const bearerResult = authenticateUpgradeRequest(
        {
          url: "/ahp",
          headers: {
            host: "127.0.0.1:3001",
            authorization: "Bearer ahp-secret-token",
          },
        },
        {
          ...baseOptions(store),
          requireOriginForBrowserWs: true,
        }
      );
      expect(bearerResult).toEqual({ ok: true, method: "bearer" });
    });

    it("rejects missing or wrong credentials with 401 UNAUTHORIZED", () => {
      const missing = authenticateUpgradeRequest(
        {
          url: "/ws",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://127.0.0.1:5173",
          },
        },
        baseOptions()
      );
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.statusCode).toBe(401);
        expect(missing.code).toBe("UNAUTHORIZED");
      }

      const wrongBearer = authenticateUpgradeRequest(
        {
          url: "/ahp",
          headers: {
            host: "127.0.0.1:3001",
            authorization: "Bearer wrong-token",
          },
        },
        baseOptions()
      );
      expect(wrongBearer.ok).toBe(false);
      if (!wrongBearer.ok) {
        expect(wrongBearer.statusCode).toBe(401);
        expect(wrongBearer.code).toBe("UNAUTHORIZED");
      }
    });
  });

  describe("validateClientToolInvocation", () => {
    it("accepts valid client.<tool> names and normalizes unprefixed names", () => {
      expect(validateClientToolInvocation("client.scroll_to_file")).toEqual({
        ok: true,
        normalizedName: "client.scroll_to_file",
      });
      expect(validateClientToolInvocation("scroll_to_file")).toEqual({
        ok: true,
        normalizedName: "client.scroll_to_file",
      });
    });

    it("rejects invalid namespaces, path traversal, and illegal characters", () => {
      expect(validateClientToolInvocation("").ok).toBe(false);
      expect(validateClientToolInvocation("client.").ok).toBe(false);
      expect(validateClientToolInvocation("server.exec").ok).toBe(false);
      expect(validateClientToolInvocation("client.foo/../bar").ok).toBe(false);
      expect(validateClientToolInvocation("client.foo;rm -rf /").ok).toBe(false);
      expect(validateClientToolInvocation("client.foo bar").ok).toBe(false);
    });

    it("enforces allowedTools allowlist when provided", () => {
      const allowed = ["client.open_diff", "client.highlight_lines"];
      expect(validateClientToolInvocation("client.open_diff", allowed)).toEqual({
        ok: true,
        normalizedName: "client.open_diff",
      });
      expect(validateClientToolInvocation("open_diff", allowed)).toEqual({
        ok: true,
        normalizedName: "client.open_diff",
      });

      const denied = validateClientToolInvocation("client.run_shell", allowed);
      expect(denied.ok).toBe(false);

      // Empty allowlist denies everything
      expect(validateClientToolInvocation("client.open_diff", []).ok).toBe(false);
    });
  });

  describe("capClientToolOutput", () => {
    it("leaves output within limit untouched", () => {
      expect(capClientToolOutput("hello world", 100)).toEqual({
        text: "hello world",
        truncated: false,
      });
    });

    it("truncates output exceeding limit and marks truncated: true", () => {
      const longText = "a".repeat(20_000);
      const res = capClientToolOutput(longText);
      expect(res.truncated).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(12_000);
    });

    it("respects custom maxChars including very small limits", () => {
      const res = capClientToolOutput("abcdefghij", 5);
      expect(res.truncated).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(5);
    });
  });
});
