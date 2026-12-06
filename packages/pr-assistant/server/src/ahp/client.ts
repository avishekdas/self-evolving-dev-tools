import { WebSocket, type RawData } from "ws";
import {
  AhpJsonRpcNotificationSchema,
  AhpJsonRpcRequestSchema,
  AhpJsonRpcResponseSchema,
  SequencedSessionEventSchema,
  buildAhpChannel,
  type AhpClientToolSpec,
  type AhpJsonRpcNotification,
  type AhpJsonRpcRequest,
  type AhpJsonRpcResponse,
  type SequencedSessionEvent,
  type SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";
import type { SessionSummary } from "../types.js";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  makeJsonRpcError,
  makeJsonRpcRequest,
  makeJsonRpcResult,
} from "./protocol.js";

export interface AhpHelloResult {
  serverBootId: string;
  protocol: string;
  channels: string[];
  clientId: string;
}

export interface AhpListSessionsResult {
  serverBootId: string;
  sessions: SessionSummary[];
}

export interface AhpSubscribeResult {
  serverBootId: string;
  snapshot: SessionSnapshot;
  snapshotSeq: number;
  minRetainedSeq: number;
  mode?: "delta" | "snapshot";
  replayedCount?: number;
}

export interface AhpClientOptions {
  headers?: Record<string, string>;
}

export interface AhpUnsubscribeResult {
  unsubscribed: boolean;
  sessionId: string;
}

export interface AhpPromptResult {
  accepted: boolean;
  seq: number;
  messageId: string;
}

export interface AhpRegisterToolsResult {
  registered: string[];
}

export interface AhpSessionEventNotification extends SequencedSessionEvent {
  serverBootId: string;
  channel?: string;
}

export type AhpClientToolHandler = (
  toolName: string,
  args: Record<string, unknown>
) => Promise<unknown> | unknown;

export class AhpJsonRpcClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AhpJsonRpcClientError";
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

export class AhpClient {
  private readonly url: string;
  private readonly headers?: Record<string, string>;
  private ws: WebSocket | null = null;
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<
    (event: AhpSessionEventNotification) => void
  >();
  private readonly closeListeners = new Set<
    (code: number, reason: string) => void
  >();
  private toolHandler: AhpClientToolHandler | null = null;

  constructor(url: string, options?: AhpClientOptions) {
    this.url = url;
    this.headers = options?.headers;
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    const ws = this.headers
      ? new WebSocket(this.url, { headers: this.headers })
      : new WebSocket(this.url);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        ws.off("open", onOpen);
        reject(err);
      };
      ws.once("open", onOpen);
      ws.once("error", onError);
    });

    ws.on("message", (data) => {
      void this.handleMessage(data);
    });

    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf.toString("utf8");
      this.rejectAllPending(
        new Error(`AHP connection closed (${code}): ${reason}`)
      );
      for (const listener of [...this.closeListeners]) {
        listener(code, reason);
      }
    });
  }

  async close(): Promise<void> {
    const ws = this.ws;
    if (!ws) {
      return;
    }
    this.ws = null;
    this.rejectAllPending(new Error("AHP client closed"));

    if (ws.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close();
    });
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    channel?: string
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("AHP client is not connected");
    }

    const id = this.nextRequestId++;
    const payload = makeJsonRpcRequest(id, method, params, channel);

    const responsePromise = new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(String(id), {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
    });

    ws.send(JSON.stringify(payload));
    return responsePromise;
  }

  hello(): Promise<AhpHelloResult> {
    return this.request<AhpHelloResult>("ahp/hello");
  }

  listSessions(): Promise<AhpListSessionsResult> {
    return this.request<AhpListSessionsResult>(
      "sessions/list",
      undefined,
      buildAhpChannel({ kind: "root" })
    );
  }

  subscribe(sessionId: string): Promise<AhpSubscribeResult> {
    return this.request<AhpSubscribeResult>(
      "sessions/subscribe",
      undefined,
      buildAhpChannel({ kind: "session", sessionId })
    );
  }

  unsubscribe(sessionId: string): Promise<AhpUnsubscribeResult> {
    return this.request<AhpUnsubscribeResult>(
      "sessions/unsubscribe",
      undefined,
      buildAhpChannel({ kind: "session", sessionId })
    );
  }

  sendPrompt(sessionId: string, text: string): Promise<AhpPromptResult> {
    return this.request<AhpPromptResult>(
      "sessions/prompt",
      { text },
      buildAhpChannel({ kind: "chat", sessionId })
    );
  }

  registerTools(
    specs: AhpClientToolSpec[],
    handler: AhpClientToolHandler
  ): Promise<AhpRegisterToolsResult> {
    this.toolHandler = handler;
    return this.request<AhpRegisterToolsResult>("tools/register", {
      tools: specs,
    });
  }

  onEvent(listener: (event: AhpSessionEventNotification) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /**
   * Event-driven helper that resolves on the first matching session event (zero polling).
   */
  waitForEvent(
    predicate: (event: AhpSessionEventNotification) => boolean,
    timeoutMs = 5_000
  ): Promise<AhpSessionEventNotification> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for AHP event`));
      }, timeoutMs);

      const unsub = this.onEvent((event) => {
        if (predicate(event)) {
          clearTimeout(timer);
          unsub();
          resolve(event);
        }
      });
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pendingRequests.entries()) {
      pending.reject(err);
      this.pendingRequests.delete(id);
    }
  }

  private async handleMessage(raw: RawData): Promise<void> {
    let parsed: unknown;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof parsed !== "object" || parsed === null) {
      return;
    }

    // 1. Server-initiated JSON-RPC request (e.g. tools/call)
    if ("method" in parsed && "id" in parsed) {
      const req = AhpJsonRpcRequestSchema.safeParse(parsed);
      if (req.success) {
        await this.handleServerRequest(req.data);
      }
      return;
    }

    // 2. JSON-RPC notification (e.g. session/event)
    if ("method" in parsed) {
      const notif = AhpJsonRpcNotificationSchema.safeParse(parsed);
      if (notif.success) {
        this.handleNotification(notif.data);
      }
      return;
    }

    // 3. JSON-RPC response to our own request
    const res = AhpJsonRpcResponseSchema.safeParse(parsed);
    if (res.success) {
      this.handleResponse(res.data);
    }
  }

  private handleResponse(res: AhpJsonRpcResponse): void {
    if (res.id === null) {
      return;
    }
    const key = String(res.id);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      return;
    }
    this.pendingRequests.delete(key);

    if (res.error) {
      pending.reject(
        new AhpJsonRpcClientError(
          res.error.code,
          res.error.message,
          res.error.data
        )
      );
    } else {
      pending.resolve(res.result);
    }
  }

  private handleNotification(notif: AhpJsonRpcNotification): void {
    if (notif.method !== "session/event" || !notif.params) {
      return;
    }
    const parsedEvent = SequencedSessionEventSchema.safeParse(notif.params);
    if (!parsedEvent.success) {
      return;
    }
    const serverBootId =
      typeof notif.params.serverBootId === "string"
        ? notif.params.serverBootId
        : "";
    const eventNotification: AhpSessionEventNotification = {
      ...parsedEvent.data,
      serverBootId,
      channel: notif.channel,
    };
    for (const listener of [...this.eventListeners]) {
      listener(eventNotification);
    }
  }

  private async handleServerRequest(req: AhpJsonRpcRequest): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (req.method !== "tools/call") {
      ws.send(
        JSON.stringify(
          makeJsonRpcError(
            req.id,
            METHOD_NOT_FOUND,
            `Unsupported client method: ${req.method}`
          )
        )
      );
      return;
    }

    if (!this.toolHandler) {
      ws.send(
        JSON.stringify(
          makeJsonRpcError(
            req.id,
            METHOD_NOT_FOUND,
            "No client tool handler registered"
          )
        )
      );
      return;
    }

    const name = req.params?.name;
    const args = req.params?.arguments;
    if (typeof name !== "string" || name.length === 0) {
      ws.send(
        JSON.stringify(
          makeJsonRpcError(
            req.id,
            INVALID_PARAMS,
            "tools/call requires params.name"
          )
        )
      );
      return;
    }

    const normalizedArgs =
      typeof args === "object" && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};

    try {
      const result = await this.toolHandler(name, normalizedArgs);
      ws.send(JSON.stringify(makeJsonRpcResult(req.id, result)));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ws.send(
        JSON.stringify(makeJsonRpcError(req.id, INTERNAL_ERROR, message))
      );
    }
  }
}
