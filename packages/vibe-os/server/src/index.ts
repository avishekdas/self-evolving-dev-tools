import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createModelProviderFromEnv, type ModelProvider } from "@self-evolving/core";
import {
  VibeClientMessageSchema,
  type VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { CatalogGenerator } from "./catalog.js";
import { VibeSessionManager, type VibeDiffMode } from "./vibe-session.js";

export * from "./types.js";
export * from "./diff-parser.js";
export * from "./json-diff.js";
export * from "./compute-tools.js";
export * from "./vibe-session.js";
export * from "./catalog.js";

export interface VibeOsServerOptions {
  provider?: ModelProvider;
  model?: string;
  filePickerTimeoutMs?: number;
  hardened?: boolean;
  diffMode?: VibeDiffMode;
  enableComputeTools?: boolean;
  maxDiffRetries?: number;
}

export class VibeOsServer {
  private readonly provider: ModelProvider;
  private readonly model?: string;
  private readonly filePickerTimeoutMs?: number;
  private readonly hardened?: boolean;
  private readonly diffMode?: VibeDiffMode;
  private readonly enableComputeTools?: boolean;
  private readonly maxDiffRetries?: number;
  private readonly catalog: CatalogGenerator;

  private readonly wss: WebSocketServer;
  private readonly connections = new Map<WebSocket, VibeSessionManager>();
  private httpServer: HttpServer | null = null;

  constructor(options: VibeOsServerOptions = {}) {
    this.provider = options.provider ?? createModelProviderFromEnv();
    this.model = options.model;
    this.filePickerTimeoutMs = options.filePickerTimeoutMs;
    this.hardened = options.hardened;
    this.diffMode = options.diffMode;
    this.enableComputeTools = options.enableComputeTools;
    this.maxDiffRetries = options.maxDiffRetries;
    this.catalog = new CatalogGenerator({
      provider: this.provider,
      model: this.model,
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  public async listen(
    port = 3002,
    host = "127.0.0.1"
  ): Promise<{ host: string; port: number; wsUrl: string }> {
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
    return {
      host: address.address,
      port: address.port,
      wsUrl: `ws://${address.address}:${address.port}/ws`,
    };
  }

  public async close(): Promise<void> {
    for (const [ws, manager] of this.connections.entries()) {
      manager.disconnect();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1001, "Server shutting down");
      }
    }
    this.connections.clear();

    await new Promise<void>((resolve) => this.wss.close(() => resolve()));

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (req.method === "GET" && urlPath === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          connections: this.connections.size,
        })
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (urlPath === "/ws") {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit("connection", ws, req);
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  }

  private send(ws: WebSocket, msg: VibeServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private handleConnection(ws: WebSocket): void {
    const manager = new VibeSessionManager({
      provider: this.provider,
      model: this.model,
      filePickerTimeoutMs: this.filePickerTimeoutMs,
      hardened: this.hardened,
      diffMode: this.diffMode,
      enableComputeTools: this.enableComputeTools,
      maxDiffRetries: this.maxDiffRetries,
      emit: (msg) => this.send(ws, msg),
    });
    this.connections.set(ws, manager);

    ws.on("close", () => {
      manager.disconnect();
      this.connections.delete(ws);
    });

    ws.on("error", () => {
      manager.disconnect();
      this.connections.delete(ws);
    });

    ws.on("message", (raw: RawData) => {
      void this.handleClientMessage(ws, manager, raw);
    });
  }

  private async handleClientMessage(
    ws: WebSocket,
    manager: VibeSessionManager,
    raw: RawData
  ): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(String(raw));
    } catch {
      return;
    }

    const parsed = VibeClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    switch (msg.type) {
      case "ping":
        this.send(ws, { type: "pong" });
        return;

      case "open_window":
        await manager.openWindow({
          windowId: msg.windowId,
          appName: msg.appName,
          appDescription: msg.appDescription,
          initialPrompt: msg.initialPrompt,
        });
        return;

      case "ui_event":
        await manager.handleUiEvent(msg.event);
        return;

      case "close_window":
        manager.closeWindow(msg.windowId);
        return;

      case "file_picker_response":
        manager.resolveFilePickerRpc(msg.response);
        return;

      case "catalog_search": {
        const apps = await this.catalog.generate(msg.query);
        this.send(ws, {
          type: "catalog_results",
          requestId: msg.requestId,
          query: msg.query,
          apps,
        });
        return;
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = process.env.PORT ? Number(process.env.PORT) : 3002;
  const server = new VibeOsServer({
    hardened: process.env.VIBE_PHASE_A !== "1",
  });
  server
    .listen(port, "127.0.0.1")
    .then(({ host, port: boundPort, wsUrl }) => {
      console.log(`Vibe OS Server listening on http://${host}:${boundPort}`);
      console.log(`  Desktop WS: ${wsUrl}`);
      console.log(`  Health:     http://${host}:${boundPort}/healthz`);
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
