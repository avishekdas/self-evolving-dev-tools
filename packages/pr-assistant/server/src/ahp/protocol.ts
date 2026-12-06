import {
  type AhpJsonRpcNotification,
  type AhpJsonRpcRequest,
  type AhpJsonRpcResponse,
  type JsonRpcId,
  parseAhpChannel,
} from "@self-evolving/pr-assistant-shared";

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
  INTERNAL_ERROR,
} as const;

export const AHP_PROTOCOL_VERSION = "ahp-jsonrpc-2.0";

export const AHP_SUPPORTED_CHANNELS = [
  "ahp-root://",
  "ahp-session:/<id>",
  "ahp-chat:/<id>",
] as const;

export function makeJsonRpcResult(
  id: JsonRpcId,
  result: unknown
): AhpJsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function makeJsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown
): AhpJsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export function makeJsonRpcNotification(
  method: string,
  params?: Record<string, unknown>,
  channel?: string
): AhpJsonRpcNotification {
  const notification: AhpJsonRpcNotification = {
    jsonrpc: "2.0",
    method,
  };
  if (channel !== undefined) {
    notification.channel = channel;
  }
  if (params !== undefined) {
    notification.params = params;
  }
  return notification;
}

export function makeJsonRpcRequest(
  id: JsonRpcId,
  method: string,
  params?: Record<string, unknown>,
  channel?: string
): AhpJsonRpcRequest {
  const request: AhpJsonRpcRequest = {
    jsonrpc: "2.0",
    id,
    method,
  };
  if (channel !== undefined) {
    request.channel = channel;
  }
  if (params !== undefined) {
    request.params = params;
  }
  return request;
}

/**
 * Extracts a sessionId from an AHP channel URI (`ahp-session:/<id>` or `ahp-chat:/<id>`)
 * or falls back to `req.params.sessionId`.
 * Returns `null` if an explicit channel URI is malformed or no sessionId is present.
 */
export function resolveSessionIdFromRequest(
  req: Pick<AhpJsonRpcRequest, "channel" | "params">
): string | null {
  if (req.channel !== undefined) {
    const parsed = parseAhpChannel(req.channel);
    if (parsed === null) {
      return null;
    }
    if (parsed.kind === "session" || parsed.kind === "chat") {
      return parsed.sessionId;
    }
  }

  const fromParams = req.params?.sessionId;
  if (typeof fromParams === "string" && fromParams.length > 0) {
    return fromParams;
  }
  return null;
}

/**
 * Enforces the `client.<name>` namespace for AHP client-registered tools (SEC-4).
 */
export function namespaceClientToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    throw new Error("Client tool name cannot be empty");
  }
  if (trimmed.startsWith("client.")) {
    const suffix = trimmed.slice("client.".length);
    if (suffix.length === 0) {
      throw new Error("Client tool name must include a name after 'client.'");
    }
    return trimmed;
  }
  return `client.${trimmed}`;
}
