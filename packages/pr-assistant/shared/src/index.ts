import { z } from "zod";

// ============================================================================
// Diagram Contracts (ELK Hierarchical Graph)
// ============================================================================

export interface DiagramNode {
  id: string;
  label: string;
  description?: string;
  filePath?: string;
  status?: "added" | "modified" | "removed" | "unchanged";
  width?: number;
  height?: number;
  children?: DiagramNode[];
}

export const DiagramNodeSchema: z.ZodType<DiagramNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    filePath: z.string().optional(),
    status: z.enum(["added", "modified", "removed", "unchanged"]).optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    children: z.array(DiagramNodeSchema).optional(),
  })
);

export const DiagramEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
});
export type DiagramEdge = z.infer<typeof DiagramEdgeSchema>;

export const DiagramStateSchema = z.object({
  title: z.string().default("Architecture"),
  nodes: z.array(DiagramNodeSchema),
  edges: z.array(DiagramEdgeSchema),
});
export type DiagramState = z.infer<typeof DiagramStateSchema>;

// ============================================================================
// Checklist Contracts
// ============================================================================

export const ChecklistStatusSchema = z.enum(["yes", "no", "pending"]);
export type ChecklistStatus = z.infer<typeof ChecklistStatusSchema>;

export const ChecklistItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  status: ChecklistStatusSchema,
  note: z.string().optional(),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const ChecklistStateSchema = z.object({
  items: z.array(ChecklistItemSchema),
});
export type ChecklistState = z.infer<typeof ChecklistStateSchema>;

// ============================================================================
// Chat & Session Snapshot Contracts
// ============================================================================

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  timestamp: z.string(),
  source: z.enum(["web", "ahp", "system"]).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const SelfModStatusSchema = z.enum([
  "idle",
  "staging",
  "verifying",
  "swapping",
  "rolled_back",
]);
export type SelfModStatus = z.infer<typeof SelfModStatusSchema>;

export const SessionSnapshotSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  prNumber: z.number().int().positive().optional(),
  worktreePath: z.string().optional(),
  selfModEnabled: z.boolean(),
  selfModStatus: SelfModStatusSchema,
  diagram: DiagramStateSchema,
  checklist: ChecklistStateSchema,
  messages: z.array(ChatMessageSchema),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

// ============================================================================
// Canonical Session Events (shared across /ws and /ahp)
// ============================================================================

export const SessionEventPayloadSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("diagram_update"),
    diagram: DiagramStateSchema,
  }),
  z.object({
    type: z.literal("checklist_update"),
    checklist: ChecklistStateSchema,
  }),
  z.object({
    type: z.literal("chat_message"),
    message: ChatMessageSchema,
  }),
  z.object({
    type: z.literal("chat_delta"),
    messageId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    type: z.literal("self_mod_status"),
    enabled: z.boolean(),
    status: SelfModStatusSchema,
    detail: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool_activity"),
    toolName: z.string().min(1),
    phase: z.enum(["start", "end"]),
    summary: z.string().optional(),
  }),
]);
export type SessionEventPayload = z.infer<typeof SessionEventPayloadSchema>;

export const SequencedSessionEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  timestamp: z.string(),
  event: SessionEventPayloadSchema,
});
export type SequencedSessionEvent = z.infer<typeof SequencedSessionEventSchema>;

// ============================================================================
// Browser /ws Wire Messages
// ============================================================================

export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    sessionId: z.string().min(1),
    lastSeenSeq: z.number().int().nonnegative().optional(),
    lastBootId: z.string().optional(),
  }),
  z.object({
    type: z.literal("prompt"),
    sessionId: z.string().min(1),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal("toggle_self_mod"),
    sessionId: z.string().min(1),
    enabled: z.boolean(),
    confirmed: z.boolean(),
  }),
  z.object({
    type: z.literal("ping"),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    serverBootId: z.string().min(1),
    sessionId: z.string().min(1),
    snapshotSeq: z.number().int().nonnegative(),
    minRetainedSeq: z.number().int().nonnegative(),
    snapshot: SessionSnapshotSchema,
  }),
  z.object({
    type: z.literal("event"),
    serverBootId: z.string().min(1),
    seq: z.number().int().nonnegative(),
    sessionId: z.string().min(1),
    event: SessionEventPayloadSchema,
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string(),
  }),
  z.object({
    type: z.literal("pong"),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

// ============================================================================
// AHP (Agent Host Protocol) JSON-RPC 2.0 + Channel URIs
// ============================================================================

export type AhpChannel =
  | { kind: "root" }
  | { kind: "session"; sessionId: string }
  | { kind: "chat"; sessionId: string };

export function parseAhpChannel(uri: string): AhpChannel | null {
  if (uri === "ahp-root://") {
    return { kind: "root" };
  }
  if (uri.startsWith("ahp-session:/")) {
    const sessionId = uri.slice("ahp-session:/".length);
    return sessionId.length > 0 && !sessionId.includes("/")
      ? { kind: "session", sessionId }
      : null;
  }
  if (uri.startsWith("ahp-chat:/")) {
    const sessionId = uri.slice("ahp-chat:/".length);
    return sessionId.length > 0 && !sessionId.includes("/")
      ? { kind: "chat", sessionId }
      : null;
  }
  return null;
}

export function buildAhpChannel(channel: AhpChannel): string {
  switch (channel.kind) {
    case "root":
      return "ahp-root://";
    case "session":
      return `ahp-session:/${channel.sessionId}`;
    case "chat":
      return `ahp-chat:/${channel.sessionId}`;
  }
}

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const AhpJsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  channel: z.string().min(1).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});
export type AhpJsonRpcRequest = z.infer<typeof AhpJsonRpcRequestSchema>;

export const AhpJsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type AhpJsonRpcError = z.infer<typeof AhpJsonRpcErrorSchema>;

export const AhpJsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema.nullable(),
  result: z.unknown().optional(),
  error: AhpJsonRpcErrorSchema.optional(),
});
export type AhpJsonRpcResponse = z.infer<typeof AhpJsonRpcResponseSchema>;

export const AhpJsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  channel: z.string().min(1).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});
export type AhpJsonRpcNotification = z.infer<typeof AhpJsonRpcNotificationSchema>;

export const AhpClientToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  inputSchema: z.record(z.unknown()).default({ type: "object", properties: {} }),
});
export type AhpClientToolSpec = z.infer<typeof AhpClientToolSpecSchema>;
