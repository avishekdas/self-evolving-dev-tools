import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import {
  AhpClientToolSpecSchema,
  AhpJsonRpcRequestSchema,
  AhpJsonRpcResponseSchema,
  buildAhpChannel,
  parseAhpChannel,
  type AhpJsonRpcRequest,
  type AhpJsonRpcResponse,
} from "@self-evolving/pr-assistant-shared";
import type { SessionEventBus, SessionStore } from "../types.js";
import {
  capClientToolOutput,
  validateClientToolInvocation,
} from "../security/ws-auth.js";
import { SessionNotFoundError, subscribeWithReplay } from "./replay.js";
import {
  AHP_PROTOCOL_VERSION,
  AHP_SUPPORTED_CHANNELS,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  makeJsonRpcError,
  makeJsonRpcNotification,
  makeJsonRpcRequest,
  makeJsonRpcResult,
  namespaceClientToolName,
  resolveSessionIdFromRequest,
} from "./protocol.js";

const PromptParamsSchema = z.object({
  text: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});

const RegisterToolsParamsSchema = z.object({
  tools: z.array(AhpClientToolSpecSchema),
});

export interface RegisteredClientTool {
  clientId: string;
  name: string;
  rawName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type AhpSendImpl = (
  ws: WebSocket,
  payload: string,
  onDone: (err?: Error) => void,
  clientId: string
) => void;

export interface AhpServerOptions {
  store: SessionStore;
  bus: SessionEventBus;
  onPrompt?: (
    sessionId: string,
    text: string,
    source: "ahp"
  ) => Promise<void> | void;
  /** Maximum bounded outbound messages queued per client before eviction (DS-1, default: 100). */
  maxQueuedMessages?: number;
  /** Maximum characters returned from an untrusted client tool call (SEC-4, default: 12_000). */
  maxToolOutputChars?: number;
  /** Optional allowlist of tunneled `client.<tool>` names (SEC-4). */
  allowedClientTools?: string[];
  /** Default timeout in ms for server-initiated client tool invocations (default: 15_000). */
  defaultToolTimeoutMs?: number;
  /** Optional send seam for deterministic backpressure testing. */
  sendImpl?: AhpSendImpl;
}

interface PendingClientCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ClientConnection {
  readonly clientId: string;
  readonly ws: WebSocket;
  readonly subscriptions: Map<string, () => void>;
  readonly tools: Map<string, RegisteredClientTool>;
  readonly pendingCalls: Map<string, PendingClientCall>;
  readonly outboundQueue: string[];
  flushing: boolean;
  evicted: boolean;
}

export class AhpServer {
  private readonly store: SessionStore;
  private readonly bus: SessionEventBus;
  private readonly onPrompt?: AhpServerOptions["onPrompt"];
  private readonly maxQueuedMessages: number;
  private readonly maxToolOutputChars: number;
  private readonly allowedClientTools?: readonly string[];
  private readonly defaultToolTimeoutMs: number;
  private readonly sendImpl: AhpSendImpl;

  private readonly wss: WebSocketServer;
  private readonly clients = new Map<string, ClientConnection>();
  private ownedHttpServer: HttpServer | null = null;

  constructor(options: AhpServerOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.onPrompt = options.onPrompt;
    this.maxQueuedMessages = Math.max(1, options.maxQueuedMessages ?? 100);
    this.maxToolOutputChars = Math.max(1, options.maxToolOutputChars ?? 12_000);
    this.allowedClientTools = options.allowedClientTools;
    this.defaultToolTimeoutMs = options.defaultToolTimeoutMs ?? 15_000;
    this.sendImpl =
      options.sendImpl ??
      ((ws, payload, onDone) => {
        ws.send(payload, onDone);
      });

    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  /**
   * Handle an HTTP upgrade request (for mounting `/ahp` onto a shared HTTP server).
   */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit("connection", ws, request);
    });
  }

  /**
   * Attach this AHP server to an existing HTTP server on the given path (default `/ahp`).
   */
  attachToServer(httpServer: HttpServer, path = "/ahp"): void {
    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === path) {
        this.handleUpgrade(req, socket, head);
      }
    });
  }

  /**
   * Start a standalone HTTP + WebSocket listener (ideal for tests using port 0).
   */
  async listen(
    port = 0,
    host = "127.0.0.1",
    path = "/ahp"
  ): Promise<{ port: number; host: string; url: string }> {
    const httpServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.attachToServer(httpServer, path);
    this.ownedHttpServer = httpServer;

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, host, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve bound AHP server address");
    }

    return {
      port: address.port,
      host,
      url: `ws://${host}:${address.port}${path}`,
    };
  }

  /**
   * Cleanly close all clients, subscriptions, pending tool calls, and the listener.
   */
  async close(): Promise<void> {
    for (const client of [...this.clients.values()]) {
      this.cleanupClient(client, "AHP server shutting down");
      if (
        client.ws.readyState === WebSocket.OPEN ||
        client.ws.readyState === WebSocket.CONNECTING
      ) {
        client.ws.close(1001, "Server shutdown");
      }
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });

    if (this.ownedHttpServer) {
      const serverToClose = this.ownedHttpServer;
      this.ownedHttpServer = null;
      await new Promise<void>((resolve) => {
        serverToClose.close(() => resolve());
      });
    }
  }

  getRegisteredClientTools(): RegisteredClientTool[] {
    const all: RegisteredClientTool[] = [];
    for (const client of this.clients.values()) {
      for (const tool of client.tools.values()) {
        all.push({ ...tool });
      }
    }
    return all;
  }

  /**
   * Server-initiated bidirectional invocation of a client-registered `client.<tool>` (SEC-4).
   */
  async invokeClientTool(
    sessionIdOrClientId: string,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<string> {
    const namespaced = namespaceClientToolName(toolName);
    const guard = validateClientToolInvocation(namespaced, this.allowedClientTools);
    if (!guard.ok) {
      throw new Error(guard.reason);
    }
    const target = this.findClientForTool(sessionIdOrClientId, namespaced);
    if (!target) {
      throw new Error(
        `No connected AHP client has registered tool '${namespaced}' for '${sessionIdOrClientId}'`
      );
    }

    const tool = target.client.tools.get(namespaced)!;
    const callId = randomUUID();
    const effectiveTimeout = timeoutMs ?? this.defaultToolTimeoutMs;

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        target.client.pendingCalls.delete(callId);
        reject(
          new Error(
            `Client tool '${namespaced}' timed out after ${effectiveTimeout}ms`
          )
        );
      }, effectiveTimeout);

      target.client.pendingCalls.set(callId, { resolve, reject, timer });
    });

    this.enqueueSend(
      target.client,
      makeJsonRpcRequest(callId, "tools/call", {
        name: tool.rawName,
        namespacedName: tool.name,
        arguments: args,
      })
    );

    const rawResult = await resultPromise;
    const stringified =
      typeof rawResult === "string"
        ? rawResult
        : JSON.stringify(rawResult ?? null);

    return capClientToolOutput(stringified, this.maxToolOutputChars).text;
  }

  private findClientForTool(
    sessionIdOrClientId: string,
    namespacedTool: string
  ): { client: ClientConnection } | null {
    // 1. Direct clientId match
    const direct = this.clients.get(sessionIdOrClientId);
    if (direct && !direct.evicted && direct.tools.has(namespacedTool)) {
      return { client: direct };
    }

    // 2. Client subscribed to the given sessionId
    for (const client of this.clients.values()) {
      if (
        !client.evicted &&
        client.subscriptions.has(sessionIdOrClientId) &&
        client.tools.has(namespacedTool)
      ) {
        return { client };
      }
    }

    return null;
  }

  private handleConnection(ws: WebSocket): void {
    const client: ClientConnection = {
      clientId: randomUUID(),
      ws,
      subscriptions: new Map(),
      tools: new Map(),
      pendingCalls: new Map(),
      outboundQueue: [],
      flushing: false,
      evicted: false,
    };

    this.clients.set(client.clientId, client);

    ws.on("message", (data) => {
      void this.handleRawMessage(client, data);
    });

    ws.on("close", () => {
      this.cleanupClient(client, "AHP client disconnected");
    });

    ws.on("error", () => {
      this.cleanupClient(client, "AHP client socket error");
    });
  }

  private cleanupClient(client: ClientConnection, reason: string): void {
    this.clients.delete(client.clientId);
    for (const unsub of client.subscriptions.values()) {
      unsub();
    }
    client.subscriptions.clear();
    client.tools.clear();
    client.outboundQueue.length = 0;

    for (const [id, pending] of client.pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      client.pendingCalls.delete(id);
    }
  }

  private enqueueSend(client: ClientConnection, message: unknown): void {
    if (client.evicted || client.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const pendingCount = client.outboundQueue.length + (client.flushing ? 1 : 0);
    if (pendingCount >= this.maxQueuedMessages) {
      client.evicted = true;
      this.cleanupClient(client, "Slow consumer queue overflow");
      client.ws.close(1008, "Slow consumer queue overflow");
      return;
    }

    client.outboundQueue.push(JSON.stringify(message));
    this.flushQueue(client);
  }

  private flushQueue(client: ClientConnection): void {
    if (
      client.flushing ||
      client.evicted ||
      client.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    const nextPayload = client.outboundQueue.shift();
    if (nextPayload === undefined) {
      return;
    }

    client.flushing = true;
    this.sendImpl(
      client.ws,
      nextPayload,
      (err) => {
        client.flushing = false;
        if (err) {
          this.cleanupClient(client, `Socket send error: ${err.message}`);
          return;
        }
        this.flushQueue(client);
      },
      client.clientId
    );
  }

  private async handleRawMessage(
    client: ClientConnection,
    raw: RawData
  ): Promise<void> {
    let parsedJson: unknown;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      parsedJson = JSON.parse(text);
    } catch {
      this.enqueueSend(
        client,
        makeJsonRpcError(null, PARSE_ERROR, "Parse error")
      );
      return;
    }

    if (
      typeof parsedJson === "object" &&
      parsedJson !== null &&
      !("method" in parsedJson) &&
      ("result" in parsedJson || "error" in parsedJson)
    ) {
      const responseResult = AhpJsonRpcResponseSchema.safeParse(parsedJson);
      if (responseResult.success) {
        this.handleClientResponse(client, responseResult.data);
      }
      return;
    }

    const reqResult = AhpJsonRpcRequestSchema.safeParse(parsedJson);
    if (!reqResult.success) {
      const rawId =
        typeof parsedJson === "object" &&
        parsedJson !== null &&
        "id" in parsedJson &&
        (typeof (parsedJson as { id?: unknown }).id === "string" ||
          typeof (parsedJson as { id?: unknown }).id === "number")
          ? ((parsedJson as { id: string | number }).id)
          : null;
      this.enqueueSend(
        client,
        makeJsonRpcError(
          rawId,
          INVALID_REQUEST,
          "Invalid JSON-RPC 2.0 request",
          reqResult.error.flatten()
        )
      );
      return;
    }

    const req = reqResult.data;
    try {
      const result = await this.dispatchRequest(client, req);
      this.enqueueSend(client, makeJsonRpcResult(req.id, result));
    } catch (err) {
      if (err instanceof JsonRpcMethodError) {
        this.enqueueSend(
          client,
          makeJsonRpcError(req.id, err.code, err.message, err.data)
        );
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.enqueueSend(
          client,
          makeJsonRpcError(req.id, INTERNAL_ERROR, message)
        );
      }
    }
  }

  private handleClientResponse(
    client: ClientConnection,
    response: AhpJsonRpcResponse
  ): void {
    if (response.id === null) {
      return;
    }
    const key = String(response.id);
    const pending = client.pendingCalls.get(key);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    client.pendingCalls.delete(key);

    if (response.error) {
      pending.reject(
        new Error(
          `Client tool error (${response.error.code}): ${response.error.message}`
        )
      );
    } else {
      pending.resolve(response.result);
    }
  }

  private async dispatchRequest(
    client: ClientConnection,
    req: AhpJsonRpcRequest
  ): Promise<unknown> {
    switch (req.method) {
      case "ahp/hello":
      case "initialize":
        return {
          serverBootId: this.bus.serverBootId,
          protocol: AHP_PROTOCOL_VERSION,
          channels: [...AHP_SUPPORTED_CHANNELS],
          clientId: client.clientId,
        };

      case "sessions/list": {
        if (req.channel !== undefined) {
          const parsed = parseAhpChannel(req.channel);
          if (!parsed || parsed.kind !== "root") {
            throw new JsonRpcMethodError(
              INVALID_PARAMS,
              `Invalid channel for sessions/list: ${req.channel}`
            );
          }
        }
        return {
          serverBootId: this.bus.serverBootId,
          sessions: this.store.listSessions(),
        };
      }

      case "sessions/subscribe": {
        const sessionId = resolveSessionIdFromRequest(req);
        if (!sessionId) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            "sessions/subscribe requires a valid ahp-session:/<id> channel or params.sessionId"
          );
        }

        const rawLastSeen = req.params?.lastSeenSeq;
        const lastSeenSeq =
          typeof rawLastSeen === "number" && Number.isInteger(rawLastSeen) && rawLastSeen >= 0
            ? rawLastSeen
            : undefined;
        const rawLastBoot = req.params?.lastBootId;
        const lastBootId = typeof rawLastBoot === "string" ? rawLastBoot : undefined;

        const existingUnsub = client.subscriptions.get(sessionId);
        if (existingUnsub) {
          existingUnsub();
          client.subscriptions.delete(sessionId);
        }

        let snapshotResult: ReturnType<SessionStore["getSnapshot"]> = null;
        try {
          const sub = subscribeWithReplay({
            sessionId,
            store: this.store,
            bus: this.bus,
            lastSeenSeq,
            lastBootId,
            onDelivery: (delivery) => {
              if (delivery.type === "snapshot") {
                snapshotResult = {
                  snapshot: delivery.snapshot,
                  snapshotSeq: delivery.snapshotSeq,
                  minRetainedSeq: delivery.minRetainedSeq,
                };
              } else if (delivery.type === "event") {
                this.enqueueSend(
                  client,
                  makeJsonRpcNotification(
                    "session/event",
                    {
                      serverBootId: delivery.serverBootId,
                      ...delivery.event,
                    },
                    buildAhpChannel({ kind: "session", sessionId })
                  )
                );
              }
            },
          });

          client.subscriptions.set(sessionId, sub.unsubscribe);
          const snap = snapshotResult ?? this.store.getSnapshot(sessionId);
          if (!snap) {
            throw new SessionNotFoundError(sessionId);
          }

          return {
            serverBootId: this.bus.serverBootId,
            snapshot: snap.snapshot,
            snapshotSeq: sub.snapshotSeq,
            minRetainedSeq: sub.minRetainedSeq,
            mode: sub.mode,
            replayedCount: sub.replayedCount,
          };
        } catch (err) {
          if (err instanceof SessionNotFoundError) {
            throw new JsonRpcMethodError(
              INVALID_PARAMS,
              `Session not found: ${sessionId}`
            );
          }
          throw err;
        }
      }

      case "sessions/unsubscribe": {
        const sessionId = resolveSessionIdFromRequest(req);
        if (!sessionId) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            "sessions/unsubscribe requires a valid channel or params.sessionId"
          );
        }
        const unsub = client.subscriptions.get(sessionId);
        if (unsub) {
          unsub();
          client.subscriptions.delete(sessionId);
        }
        return {
          unsubscribed: true,
          sessionId,
        };
      }

      case "sessions/prompt": {
        const sessionId = resolveSessionIdFromRequest(req);
        if (!sessionId) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            "sessions/prompt requires a valid ahp-chat:/<id> or ahp-session:/<id> channel or params.sessionId"
          );
        }
        const parsedParams = PromptParamsSchema.safeParse(req.params ?? {});
        if (!parsedParams.success) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            "sessions/prompt requires non-empty params.text",
            parsedParams.error.flatten()
          );
        }
        if (!this.store.getSnapshot(sessionId)) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            `Session not found: ${sessionId}`
          );
        }

        const messageId = randomUUID();
        const sequenced = this.bus.publish(sessionId, {
          type: "chat_message",
          message: {
            id: messageId,
            role: "user",
            content: parsedParams.data.text,
            timestamp: new Date().toISOString(),
            source: "ahp",
          },
        });

        await this.onPrompt?.(sessionId, parsedParams.data.text, "ahp");

        return {
          accepted: true,
          seq: sequenced.seq,
          messageId,
        };
      }

      case "tools/register": {
        const parsedParams = RegisterToolsParamsSchema.safeParse(
          req.params ?? {}
        );
        if (!parsedParams.success) {
          throw new JsonRpcMethodError(
            INVALID_PARAMS,
            "tools/register requires params.tools array of valid tool specs",
            parsedParams.error.flatten()
          );
        }

        const registered: string[] = [];
        for (const spec of parsedParams.data.tools) {
          let namespaced: string;
          try {
            namespaced = namespaceClientToolName(spec.name);
          } catch (err) {
            throw new JsonRpcMethodError(
              INVALID_PARAMS,
              err instanceof Error ? err.message : String(err)
            );
          }
          client.tools.set(namespaced, {
            clientId: client.clientId,
            name: namespaced,
            rawName: spec.name,
            description: spec.description,
            inputSchema: spec.inputSchema,
          });
          registered.push(namespaced);
        }

        return { registered };
      }

      default:
        throw new JsonRpcMethodError(
          METHOD_NOT_FOUND,
          `Method not found: ${req.method}`
        );
    }
  }
}

class JsonRpcMethodError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
