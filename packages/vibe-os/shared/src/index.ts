import { z } from "zod";

// ============================================================================
// Safe Attribute Allowlist for `setAttr` DiffOp (SEC-1 / FE-2)
// ============================================================================

export const SAFE_SET_ATTR_EXACT = new Set<string>([
  "class",
  "value",
  "checked",
  "disabled",
  "placeholder",
  "title",
]);

export function isSafeSetAttrName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower.length === 0) {
    return false;
  }
  if (SAFE_SET_ATTR_EXACT.has(lower)) {
    return true;
  }
  if (lower.startsWith("aria-") && /^aria-[a-z0-9-]+$/.test(lower)) {
    return true;
  }
  if (lower.startsWith("data-") && /^data-[a-z0-9-]+$/.test(lower)) {
    return true;
  }
  return false;
}

// ============================================================================
// Unified DiffOp Contract (Phase A Regex Parser & Phase B Zod JSON Parser)
// ============================================================================

export const ReplaceDiffOpSchema = z.object({
  op: z.literal("replace"),
  targetId: z.string().min(1),
  html: z.string(),
});
export type ReplaceDiffOp = z.infer<typeof ReplaceDiffOpSchema>;

export const AppendDiffOpSchema = z.object({
  op: z.literal("append"),
  targetId: z.string().min(1),
  html: z.string(),
});
export type AppendDiffOp = z.infer<typeof AppendDiffOpSchema>;

export const SetAttrDiffOpSchema = z.object({
  op: z.literal("setAttr"),
  targetId: z.string().min(1),
  name: z.string().min(1),
  value: z.union([z.string(), z.boolean()]),
});
export type SetAttrDiffOp = z.infer<typeof SetAttrDiffOpSchema>;

export const RemoveDiffOpSchema = z.object({
  op: z.literal("remove"),
  targetId: z.string().min(1),
});
export type RemoveDiffOp = z.infer<typeof RemoveDiffOpSchema>;

export const DiffOpSchema = z.discriminatedUnion("op", [
  ReplaceDiffOpSchema,
  AppendDiffOpSchema,
  SetAttrDiffOpSchema,
  RemoveDiffOpSchema,
]);
export type DiffOp = z.infer<typeof DiffOpSchema>;

export const DiffOpListSchema = z.array(DiffOpSchema);

// ============================================================================
// UI Event & Form State Snapshot Contract (FE-2)
// ============================================================================

export const FormStateSchema = z.record(z.union([z.string(), z.boolean()]));
export type FormState = z.infer<typeof FormStateSchema>;

export const UiEventSchema = z.object({
  windowId: z.string().min(1),
  eventType: z.enum(["click", "submit", "change", "input", "keydown"]),
  targetId: z.string().min(1),
  targetTag: z.string().optional(),
  value: z.string().optional(),
  checked: z.boolean().optional(),
  key: z.string().optional(),
  baseDomVersion: z.number().int().nonnegative(),
  formState: FormStateSchema.default({}),
});
export type UiEvent = z.infer<typeof UiEventSchema>;

// ============================================================================
// Cross-App OS File Picker RPC Contract (DS-3)
// ============================================================================

export const FilePickerRpcRequestSchema = z.object({
  rpcId: z.string().min(1),
  windowId: z.string().min(1),
  toolCallId: z.string().min(1),
  kind: z.enum(["open_file", "save_file"]),
  suggestedFilename: z.string().optional(),
  content: z.string().optional(),
  prompt: z.string().optional(),
});
export type FilePickerRpcRequest = z.infer<typeof FilePickerRpcRequestSchema>;

export const FilePickerRpcResponseSchema = z.object({
  rpcId: z.string().min(1),
  windowId: z.string().min(1),
  status: z.enum(["ok", "cancelled", "error"]),
  filename: z.string().optional(),
  content: z.string().optional(),
  error: z.string().optional(),
});
export type FilePickerRpcResponse = z.infer<typeof FilePickerRpcResponseSchema>;

// ============================================================================
// Infinite App Catalog & Pin/Save Template Caching Contracts (M5 / M6)
// ============================================================================

export const CatalogAppSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().min(1),
  description: z.string().min(1),
  category: z.string().optional(),
  initialPrompt: z.string().optional(),
});
export type CatalogApp = z.infer<typeof CatalogAppSchema>;

export const PinBindingSchema = z.object({
  event: z.enum(["click", "submit", "change"]),
  selector: z.string().min(1),
  tool: z.string().min(1),
  argSelectors: z.record(z.string().min(1)),
  targetSelector: z.string().min(1),
});
export type PinBinding = z.infer<typeof PinBindingSchema>;

export const PinnedAppTemplateSchema = z.object({
  appName: z.string().min(1),
  icon: z.string().optional(),
  htmlSnapshot: z.string(),
  bindings: z.array(PinBindingSchema),
  pinnedAt: z.string(),
});
export type PinnedAppTemplate = z.infer<typeof PinnedAppTemplateSchema>;

// ============================================================================
// WebSocket Wire Protocol (Client <-> Server)
// ============================================================================

export const VibeClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("open_window"),
    windowId: z.string().min(1),
    appName: z.string().min(1),
    appDescription: z.string().optional(),
    initialPrompt: z.string().optional(),
  }),
  z.object({
    type: z.literal("ui_event"),
    event: UiEventSchema,
  }),
  z.object({
    type: z.literal("close_window"),
    windowId: z.string().min(1),
  }),
  z.object({
    type: z.literal("file_picker_response"),
    response: FilePickerRpcResponseSchema,
  }),
  z.object({
    type: z.literal("catalog_search"),
    requestId: z.string().min(1),
    query: z.string().min(1),
  }),
  z.object({
    type: z.literal("ping"),
  }),
]);
export type VibeClientMessage = z.infer<typeof VibeClientMessageSchema>;

export const VibeServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("window_init"),
    windowId: z.string().min(1),
    appName: z.string().min(1),
    html: z.string(),
    domVersion: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("window_diff"),
    windowId: z.string().min(1),
    targetDomVersion: z.number().int().positive(),
    ops: DiffOpListSchema,
  }),
  z.object({
    type: z.literal("window_busy"),
    windowId: z.string().min(1),
    busy: z.boolean(),
  }),
  z.object({
    type: z.literal("window_error"),
    windowId: z.string().min(1),
    message: z.string(),
  }),
  z.object({
    type: z.literal("file_picker_request"),
    rpc: FilePickerRpcRequestSchema,
  }),
  z.object({
    type: z.literal("catalog_results"),
    requestId: z.string().min(1),
    query: z.string(),
    apps: z.array(CatalogAppSchema),
  }),
  z.object({
    type: z.literal("pong"),
  }),
]);
export type VibeServerMessage = z.infer<typeof VibeServerMessageSchema>;

export * from "./compute.js";
