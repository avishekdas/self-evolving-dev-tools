import { describe, expect, it } from "vitest";
import {
  AhpJsonRpcNotificationSchema,
  AhpJsonRpcRequestSchema,
  AhpJsonRpcResponseSchema,
  ChecklistStateSchema,
  DiagramStateSchema,
  WsClientMessageSchema,
  WsServerMessageSchema,
  buildAhpChannel,
  parseAhpChannel,
} from "../src/index.js";

describe("M3.0 pr-assistant shared wire contracts", () => {
  it("validates nested hierarchical DiagramState with nodes and edges", () => {
    const parsed = DiagramStateSchema.parse({
      title: "Auth Architecture",
      nodes: [
        {
          id: "api",
          label: "API Gateway",
          description: "Handles incoming HTTP requests",
          children: [
            { id: "auth", label: "Auth Middleware", filePath: "src/auth.ts" },
            { id: "router", label: "Router" },
          ],
        },
        { id: "db", label: "SQLite DB" },
      ],
      edges: [
        { id: "e1", source: "auth", target: "db", label: "reads session" },
      ],
    });

    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.nodes[0]?.children).toHaveLength(2);
    expect(parsed.edges[0]?.label).toBe("reads session");
  });

  it("validates ChecklistState with yes/no/pending statuses", () => {
    const parsed = ChecklistStateSchema.parse({
      items: [
        { id: "c1", label: "No SQL injection", status: "yes", note: "Parameterized queries" },
        { id: "c2", label: "Unit tests added", status: "no", note: "Missing edge case" },
        { id: "c3", label: "Docs updated", status: "pending" },
      ],
    });

    expect(parsed.items).toHaveLength(3);
    expect(parsed.items[0]?.status).toBe("yes");
  });

  it("validates /ws client and server envelopes including serverBootId and seq", () => {
    const clientMsg = WsClientMessageSchema.parse({
      type: "prompt",
      sessionId: "sess-1",
      text: "Review this PR",
    });
    expect(clientMsg.type).toBe("prompt");

    const serverHello = WsServerMessageSchema.parse({
      type: "hello",
      serverBootId: "boot-uuid-1",
      sessionId: "sess-1",
      snapshotSeq: 4,
      minRetainedSeq: 0,
      snapshot: {
        sessionId: "sess-1",
        title: "PR #42",
        prNumber: 42,
        selfModEnabled: false,
        selfModStatus: "idle",
        diagram: { title: "Overview", nodes: [], edges: [] },
        checklist: { items: [] },
        messages: [],
      },
    });
    expect(serverHello.type).toBe("hello");
  });

  it("parses and builds AHP channel URIs and validates JSON-RPC 2.0 envelopes", () => {
    expect(parseAhpChannel("ahp-root://")).toEqual({ kind: "root" });
    expect(parseAhpChannel("ahp-session:/abc-123")).toEqual({
      kind: "session",
      sessionId: "abc-123",
    });
    expect(parseAhpChannel("ahp-chat:/abc-123")).toEqual({
      kind: "chat",
      sessionId: "abc-123",
    });
    expect(parseAhpChannel("invalid://foo")).toBeNull();

    expect(buildAhpChannel({ kind: "root" })).toBe("ahp-root://");
    expect(buildAhpChannel({ kind: "session", sessionId: "s1" })).toBe("ahp-session:/s1");
    expect(buildAhpChannel({ kind: "chat", sessionId: "s1" })).toBe("ahp-chat:/s1");

    const req = AhpJsonRpcRequestSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      channel: "ahp-root://",
      method: "sessions/list",
      params: {},
    });
    expect(req.method).toBe("sessions/list");

    const res = AhpJsonRpcResponseSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      result: { sessions: [] },
    });
    expect(res.id).toBe(1);

    const notif = AhpJsonRpcNotificationSchema.parse({
      jsonrpc: "2.0",
      channel: "ahp-session:/s1",
      method: "session/event",
      params: { seq: 1, event: { type: "checklist_update", checklist: { items: [] } } },
    });
    expect(notif.method).toBe("session/event");
  });
});
