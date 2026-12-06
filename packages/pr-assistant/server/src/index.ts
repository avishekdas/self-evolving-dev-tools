import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  createModelProviderFromEnv,
  type ModelProvider,
} from "@self-evolving/core";
import { Agent, createCoreTools } from "@self-evolving/agent-harness";
import {
  WsClientMessageSchema,
  type SessionSnapshot,
  type WsServerMessage,
} from "@self-evolving/pr-assistant-shared";
import { SessionNotFoundError, subscribeWithReplay } from "./ahp/replay.js";
import { AhpServer } from "./ahp/server.js";
import {
  SelfModController,
  createReviewTools,
  createSelfModTools,
} from "./review-tools.js";
import {
  authenticateUpgradeRequest,
  constantTimeTokenEqual,
  type WsSecurityOptions,
} from "./security/ws-auth.js";
import { DefaultSessionEventBus, InMemorySessionStore } from "./session-store.js";
import { SqliteSessionStore } from "./sqlite-store.js";
import type {
  PrProvider,
  PullRequestInfo,
  SessionEventBus,
  SessionStore,
  WorktreeLease,
} from "./types.js";
import type { WorktreeManager } from "./worktree.js";
import {
  WorktreeGarbageCollector,
  type WorktreeGcOptions,
} from "./worktree-gc.js";

export * from "./types.js";
export * from "./worktree.js";
export * from "./worktree-gc.js";
export * from "./github.js";
export * from "./review-tools.js";
export * from "./session-store.js";
export * from "./sqlite-store.js";
export * from "./ahp/protocol.js";
export * from "./ahp/replay.js";
export * from "./ahp/server.js";
export * from "./ahp/client.js";
export * from "./security/ws-auth.js";
export * from "./self-mod/staging.js";
export * from "./self-mod/supervisor.js";

export interface PrAssistantServerOptions {
  provider?: ModelProvider;
  store?: SessionStore;
  /** Optional SQLite database path; when set and `store` is omitted, uses `SqliteSessionStore` (WAL). */
  dbPath?: string;
  /** Boot SQLite store in read-only mode (DS-4 green server pre-promotion). */
  readOnly?: boolean;
  bus?: SessionEventBus;
  prProvider?: PrProvider;
  worktreeManager?: WorktreeManager;
  /** Optional lease-aware worktree GC settings (requires `worktreeManager`). */
  worktreeGc?: Omit<WorktreeGcOptions, "target" | "sessionStore" | "getActiveSessionPrNumbers">;
  /** Optional WS/AHP security options (Bearer/ticket auth + Origin/Host allowlists). */
  security?: WsSecurityOptions;
  /** Optional allowlist for tunneled AHP client tools. */
  allowedClientTools?: string[];
  appSourceDir?: string;
  model?: string;
}

interface ActiveSessionRuntime {
  sessionId: string;
  agent: Agent;
  selfModController: SelfModController;
  lease?: WorktreeLease;
  prInfo: PullRequestInfo | null;
  promptQueue: Promise<void>;
}

const DEFAULT_CHECKLIST = {
  items: [
    { id: "arch", label: "Architecture changes clearly explained", status: "pending" as const },
    { id: "tests", label: "Adequate automated test coverage", status: "pending" as const },
    { id: "security", label: "No security or injection regressions", status: "pending" as const },
  ],
};

export class PrAssistantServer {
  public readonly store: SessionStore;
  public readonly bus: SessionEventBus;
  public readonly ahpServer: AhpServer;
  public readonly serverBootId: string;
  public readonly worktreeGc?: WorktreeGarbageCollector;

  private readonly provider: ModelProvider;
  private readonly prProvider?: PrProvider;
  private readonly worktreeManager?: WorktreeManager;
  private readonly security?: WsSecurityOptions;
  private readonly appSourceDir?: string;
  private readonly model?: string;
  private readonly ownsSqliteStore: boolean;
  private _readOnly: boolean;
  private _draining = false;

  private readonly sessions = new Map<string, ActiveSessionRuntime>();
  private readonly wsServer: WebSocketServer;
  private readonly wsSubscriptions = new Map<WebSocket, Map<string, () => void>>();
  private httpServer: HttpServer | null = null;

  constructor(options: PrAssistantServerOptions = {}) {
    this.provider = options.provider ?? createModelProviderFromEnv();
    this._readOnly = Boolean(options.readOnly);
    if (options.store) {
      this.store = options.store;
      this.ownsSqliteStore = false;
    } else if (options.dbPath) {
      this.store = new SqliteSessionStore({
        dbPath: options.dbPath,
        readOnly: this._readOnly,
      });
      this.ownsSqliteStore = true;
    } else {
      this.store = new InMemorySessionStore();
      this.ownsSqliteStore = false;
    }
    this.bus = options.bus ?? new DefaultSessionEventBus(this.store);
    this.serverBootId = this.bus.serverBootId;
    this.prProvider = options.prProvider;
    this.worktreeManager = options.worktreeManager;
    this.security = options.security
      ? {
          ...options.security,
          allowedHosts: [...options.security.allowedHosts],
          allowedOrigins: [...options.security.allowedOrigins],
        }
      : undefined;
    this.appSourceDir = options.appSourceDir;
    this.model = options.model;

    if (this.worktreeManager && options.worktreeGc) {
      this.worktreeGc = new WorktreeGarbageCollector({
        ...options.worktreeGc,
        target: this.worktreeManager,
        sessionStore: this.store,
      });
    }

    this.wsServer = new WebSocketServer({ noServer: true });
    this.wsServer.on("connection", (ws) => this.handleBrowserConnection(ws));

    this.ahpServer = new AhpServer({
      store: this.store,
      bus: this.bus,
      allowedClientTools: options.allowedClientTools ?? this.security?.allowedClientTools,
      maxToolOutputChars: this.security?.maxClientToolOutputChars,
      onPrompt: async (sessionId, text) => {
        await this.runSessionPrompt(sessionId, text);
      },
    });
  }

  public get isReadOnly(): boolean {
    if (this.store instanceof SqliteSessionStore) {
      return this.store.isReadOnly;
    }
    return this._readOnly;
  }

  public get isDraining(): boolean {
    return this._draining;
  }

  /** Add an allowed `Host` header value (useful after binding an ephemeral port `0`). */
  public addAllowedHost(host: string): void {
    if (this.security && !this.security.allowedHosts.includes(host)) {
      this.security.allowedHosts.push(host);
    }
  }

  /**
   * DS-4 blue-server drain hook: stop accepting new writes, wait for in-flight
   * prompt queues, flush SQLite WAL, and close the DB handle cleanly.
   */
  public async drain(): Promise<void> {
    this._draining = true;
    this.worktreeGc?.stop();

    await Promise.allSettled(
      [...this.sessions.values()].map((r) => r.promptQueue)
    );

    if (this.store instanceof SqliteSessionStore && !this.store.isClosed) {
      if (!this.store.isReadOnly) {
        this.store.flushWal();
      }
      this.store.close();
    }
  }

  /**
   * DS-4 green-server promote hook: switch SQLite store from read-only to read-write.
   */
  public promoteToReadWrite(): void {
    if (this.store instanceof SqliteSessionStore && this.store.isReadOnly) {
      this.store.promoteToReadWrite();
    }
    this._readOnly = false;
  }

  public async createPrSession(input: {
    sessionId?: string;
    title?: string;
    prNumber?: number;
  }): Promise<SessionSnapshot> {
    let lease: WorktreeLease | undefined;
    let prInfo: PullRequestInfo | null = null;

    if (input.prNumber !== undefined) {
      if (this.worktreeManager) {
        lease = await this.worktreeManager.acquireLease(input.prNumber);
        this.worktreeGc?.touch(input.prNumber);
      }
      if (this.prProvider) {
        prInfo = await this.prProvider.fetchPullRequest(input.prNumber);
      }
    }

    const title =
      input.title ??
      (prInfo ? `PR #${prInfo.number}: ${prInfo.title}` : "PR Review Session");

    const snapshot = this.store.createSession({
      sessionId: input.sessionId,
      title,
      prNumber: input.prNumber,
      worktreePath: lease?.worktreePath,
      initialChecklist: DEFAULT_CHECKLIST,
    });

    const selfModController = new SelfModController({
      sessionId: snapshot.sessionId,
      eventBus: this.bus,
    });

    const reviewTools = createReviewTools({
      sessionId: snapshot.sessionId,
      eventBus: this.bus,
      getPullRequest: () => prInfo,
    });

    const workspaceTools = lease ? createCoreTools(lease.worktreePath) : [];
    const selfModTools = this.appSourceDir
      ? createSelfModTools({
          controller: selfModController,
          appSourceDir: this.appSourceDir,
        })
      : [];

    const systemPrompt = [
      "You are an interactive PR Review Assistant.",
      "Use inspect_diff to inspect the pull request diff, update_diagram to build a hierarchical architecture diagram, and update_checklist to evaluate review criteria.",
      prInfo ? `Active PR #${prInfo.number}: ${prInfo.title}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const agent = new Agent({
      provider: this.provider,
      tools: [...reviewTools, ...workspaceTools, ...selfModTools],
      systemPrompt,
      model: this.model,
    });

    this.sessions.set(snapshot.sessionId, {
      sessionId: snapshot.sessionId,
      agent,
      selfModController,
      lease,
      prInfo,
      promptQueue: Promise.resolve(),
    });

    return snapshot;
  }

  public async runSessionPrompt(sessionId: string, text: string): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    if (!runtime) {
      throw new Error(`Unknown session: ${sessionId}`);
    }

    const task = runtime.promptQueue.then(async () => {
      const assistantMessageId = randomUUID();
      let finalContent = "";

      for await (const event of runtime.agent.send(text)) {
        if (event.type === "delta") {
          this.bus.publish(sessionId, {
            type: "chat_delta",
            messageId: assistantMessageId,
            text: event.text,
          });
        } else if (event.type === "tool_start") {
          this.bus.publish(sessionId, {
            type: "tool_activity",
            toolName: event.call.name,
            phase: "start",
          });
        } else if (event.type === "tool_end") {
          this.bus.publish(sessionId, {
            type: "tool_activity",
            toolName: event.call.name,
            phase: "end",
            summary: event.result.slice(0, 160),
          });
        } else if (event.type === "done") {
          finalContent = event.content;
        }
      }

      this.bus.publish(sessionId, {
        type: "chat_message",
        message: {
          id: assistantMessageId,
          role: "assistant",
          content: finalContent,
          timestamp: new Date().toISOString(),
          source: "system",
        },
      });
    });

    runtime.promptQueue = task.catch(() => undefined);
    await task;
  }

  public async listen(
    port = 3001,
    host = "127.0.0.1"
  ): Promise<{ host: string; port: number }> {
    const server = createServer((req, res) => this.handleHttpRequest(req, res));
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.httpServer = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    return { host: address.address, port: address.port };
  }

  public async close(): Promise<void> {
    this.worktreeGc?.stop();

    for (const [ws, subs] of this.wsSubscriptions.entries()) {
      for (const unsub of subs.values()) {
        unsub();
      }
      subs.clear();
      ws.close(1001, "Server shutting down");
    }
    this.wsSubscriptions.clear();

    for (const runtime of this.sessions.values()) {
      runtime.agent.abort();
      runtime.lease?.release();
    }
    this.sessions.clear();

    await this.ahpServer.close();
    await new Promise<void>((resolve) => this.wsServer.close(() => resolve()));

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    if (
      this.ownsSqliteStore &&
      this.store instanceof SqliteSessionStore &&
      !this.store.isClosed
    ) {
      this.store.close();
    }
  }

  private isAdminAuthorized(req: IncomingMessage): boolean {
    if (!this.security?.bearerTokens || this.security.bearerTokens.length === 0) {
      return true;
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      return false;
    }
    const candidate = authHeader.slice("Bearer ".length).trim();
    return this.security.bearerTokens.some((token) =>
      constantTimeTokenEqual(candidate, token)
    );
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (req.method === "GET" && urlPath === "/healthz") {
      const statusCode = this._draining ? 503 : 200;
      const sessionCount =
        this.store instanceof SqliteSessionStore && this.store.isClosed
          ? 0
          : this.store.listSessions().length;
      res.writeHead(statusCode, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: this._draining ? "draining" : "ok",
          serverBootId: this.serverBootId,
          readOnly: this.isReadOnly,
          sessions: sessionCount,
        })
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/admin/drain") {
      if (!this.isAdminAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      void this.drain()
        .then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "drained" }));
        })
        .catch((err) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        });
      return;
    }

    if (req.method === "POST" && urlPath === "/admin/promote") {
      if (!this.isAdminAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      try {
        this.promoteToReadWrite();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "promoted", readOnly: this.isReadOnly }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/auth/ticket" && this.security?.ticketStore) {
      if (!this.isAdminAuthorized(req)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const issued = this.security.ticketStore.issue();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(issued));
      return;
    }

    if (req.method === "GET" && urlPath === "/sessions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          serverBootId: this.serverBootId,
          sessions: this.store.listSessions(),
        })
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (urlPath !== "/ws" && urlPath !== "/ahp") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (this.security) {
      const auth = authenticateUpgradeRequest(req, this.security);
      if (!auth.ok) {
        const statusText =
          auth.statusCode === 401
            ? "Unauthorized"
            : auth.statusCode === 403
              ? "Forbidden"
              : "Bad Request";
        socket.write(
          `HTTP/1.1 ${auth.statusCode} ${statusText}\r\n` +
            `Content-Type: application/json\r\n` +
            `Connection: close\r\n\r\n` +
            JSON.stringify({ code: auth.code, error: auth.reason })
        );
        socket.destroy();
        return;
      }
    }

    if (urlPath === "/ws") {
      this.wsServer.handleUpgrade(req, socket, head, (ws) => {
        this.wsServer.emit("connection", ws, req);
      });
      return;
    }

    this.ahpServer.handleUpgrade(req, socket, head);
  }

  private sendWs(ws: WebSocket, msg: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private handleBrowserConnection(ws: WebSocket): void {
    const subs = new Map<string, () => void>();
    this.wsSubscriptions.set(ws, subs);

    ws.on("close", () => {
      for (const unsub of subs.values()) {
        unsub();
      }
      subs.clear();
      this.wsSubscriptions.delete(ws);
    });

    ws.on("message", (raw: RawData) => {
      void this.handleBrowserMessage(ws, subs, raw);
    });
  }

  private async handleBrowserMessage(
    ws: WebSocket,
    subs: Map<string, () => void>,
    raw: RawData
  ): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(String(raw));
    } catch {
      this.sendWs(ws, { type: "error", code: "INVALID_JSON", message: "Invalid JSON payload" });
      return;
    }

    const parsed = WsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendWs(ws, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: parsed.error.message,
      });
      return;
    }

    const msg = parsed.data;
    if (msg.type === "ping") {
      this.sendWs(ws, { type: "pong" });
      return;
    }

    if (msg.type === "subscribe") {
      subs.get(msg.sessionId)?.();
      subs.delete(msg.sessionId);

      try {
        const sub = subscribeWithReplay({
          sessionId: msg.sessionId,
          store: this.store,
          bus: this.bus,
          lastSeenSeq: msg.lastSeenSeq,
          lastBootId: msg.lastBootId,
          onDelivery: (delivery) => {
            if (delivery.type === "snapshot") {
              this.sendWs(ws, {
                type: "hello",
                serverBootId: delivery.serverBootId,
                sessionId: delivery.sessionId,
                snapshotSeq: delivery.snapshotSeq,
                minRetainedSeq: delivery.minRetainedSeq,
                snapshot: delivery.snapshot,
              });
            } else if (delivery.type === "event") {
              this.sendWs(ws, {
                type: "event",
                serverBootId: delivery.serverBootId,
                seq: delivery.event.seq,
                sessionId: delivery.sessionId,
                event: delivery.event.event,
              });
            }
          },
        });
        subs.set(msg.sessionId, sub.unsubscribe);
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          this.sendWs(ws, {
            type: "error",
            code: "SESSION_NOT_FOUND",
            message: `Session "${msg.sessionId}" not found`,
          });
          return;
        }
        throw err;
      }
      return;
    }

    if (msg.type === "prompt") {
      if (this._draining) {
        this.sendWs(ws, {
          type: "error",
          code: "SERVER_DRAINING",
          message: "Server is draining for blue/green swap",
        });
        return;
      }
      if (!this.sessions.has(msg.sessionId)) {
        this.sendWs(ws, {
          type: "error",
          code: "SESSION_NOT_FOUND",
          message: `Session "${msg.sessionId}" not found`,
        });
        return;
      }

      this.bus.publish(msg.sessionId, {
        type: "chat_message",
        message: {
          id: randomUUID(),
          role: "user",
          content: msg.text,
          timestamp: new Date().toISOString(),
          source: "web",
        },
      });

      try {
        await this.runSessionPrompt(msg.sessionId, msg.text);
      } catch (err) {
        this.sendWs(ws, {
          type: "error",
          code: "PROMPT_FAILED",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === "toggle_self_mod") {
      const runtime = this.sessions.get(msg.sessionId);
      if (!runtime) {
        this.sendWs(ws, {
          type: "error",
          code: "SESSION_NOT_FOUND",
          message: `Session "${msg.sessionId}" not found`,
        });
        return;
      }

      try {
        if (msg.enabled) {
          runtime.selfModController.enableSelfMod({ confirmed: msg.confirmed });
        } else {
          runtime.selfModController.disableSelfMod();
        }
      } catch (err) {
        this.sendWs(ws, {
          type: "error",
          code: "SELF_MOD_CONFIRMATION_REQUIRED",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = process.env.PORT ? Number(process.env.PORT) : 3001;
  const server = new PrAssistantServer();
  server
    .createPrSession({ sessionId: "default", title: "Local PR Review Session" })
    .then(() => server.listen(port, "127.0.0.1"))
    .then(({ host, port: boundPort }) => {
      console.log(`PR Assistant Server listening on http://${host}:${boundPort}`);
      console.log(`  Browser WS: ws://${host}:${boundPort}/ws`);
      console.log(`  AHP WS:     ws://${host}:${boundPort}/ahp`);
      console.log(`  Health:     http://${host}:${boundPort}/healthz`);
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
