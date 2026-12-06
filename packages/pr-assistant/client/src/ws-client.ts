import {
  WsServerMessageSchema,
  type SessionEventPayload,
  type SessionSnapshot,
  type WsClientMessage,
} from "@self-evolving/pr-assistant-shared";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface HmrHot {
  dispose(cb: () => void): void;
}

export interface PrAssistantWsClientOptions {
  url: string;
  sessionId: string;
  WebSocketImpl?: WebSocketConstructor;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  onConnectionChange?: (state: ConnectionState) => void;
  onSnapshot?: (
    snapshot: SessionSnapshot,
    meta: { serverBootId: string; snapshotSeq: number; reset: boolean }
  ) => void;
  onEvent?: (
    event: SessionEventPayload,
    meta: { serverBootId: string; seq: number }
  ) => void;
  onError?: (code: string, message: string) => void;
}

const WS_OPEN = 1;

export class PrAssistantWsClient {
  private readonly url: string;
  private readonly sessionId: string;
  private readonly WebSocketImpl: WebSocketConstructor;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly onConnectionChange?: (state: ConnectionState) => void;
  private readonly onSnapshot?: PrAssistantWsClientOptions["onSnapshot"];
  private readonly onEvent?: PrAssistantWsClientOptions["onEvent"];
  private readonly onError?: PrAssistantWsClientOptions["onError"];

  private socket: WebSocketLike | null = null;
  private serverBootId: string | undefined;
  private lastSeenSeq: number | undefined;
  private connectionState: ConnectionState = "closed";
  private closed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PrAssistantWsClientOptions) {
    this.url = options.url;
    this.sessionId = options.sessionId;
    this.WebSocketImpl =
      options.WebSocketImpl ??
      (globalThis.WebSocket as unknown as WebSocketConstructor);
    this.reconnectDelayMs = options.reconnectDelayMs ?? 500;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 8000;
    this.onConnectionChange = options.onConnectionChange;
    this.onSnapshot = options.onSnapshot;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }

  getServerBootId(): string | undefined {
    return this.serverBootId;
  }

  getLastSeenSeq(): number | undefined {
    return this.lastSeenSeq;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  connect(): void {
    this.closed = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    this.setConnectionState("closed");
    const active = this.socket;
    this.socket = null;
    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onclose = null;
      active.onerror = null;
      active.close();
    }
  }

  sendPrompt(text: string): boolean {
    return this.sendMessage({
      type: "prompt",
      sessionId: this.sessionId,
      text,
    });
  }

  toggleSelfMod(enabled: boolean, confirmed: boolean): boolean {
    return this.sendMessage({
      type: "toggle_self_mod",
      sessionId: this.sessionId,
      enabled,
      confirmed,
    });
  }

  ping(): boolean {
    return this.sendMessage({ type: "ping" });
  }

  private sendMessage(message: WsClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private openSocket(): void {
    if (this.closed) return;
    this.setConnectionState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");

    const ws = new this.WebSocketImpl(this.url);
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed || this.socket !== ws) return;
      this.reconnectAttempts = 0;
      this.setConnectionState("connected");

      const subscribeMsg: WsClientMessage = {
        type: "subscribe",
        sessionId: this.sessionId,
        ...(this.lastSeenSeq !== undefined ? { lastSeenSeq: this.lastSeenSeq } : {}),
        ...(this.serverBootId !== undefined ? { lastBootId: this.serverBootId } : {}),
      };
      ws.send(JSON.stringify(subscribeMsg));
    };

    ws.onmessage = (ev) => {
      if (this.closed || this.socket !== ws) return;
      this.handleRawMessage(ev.data);
    };

    ws.onerror = () => {
      // Errors are followed by close; reconnect is scheduled in onclose.
    };

    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
      }
      if (this.closed) {
        this.setConnectionState("closed");
        return;
      }
      this.scheduleReconnect();
    };
  }

  private handleRawMessage(raw: unknown): void {
    if (typeof raw !== "string") return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = WsServerMessageSchema.safeParse(parsedJson);
    if (!parsed.success) return;

    const msg = parsed.data;
    switch (msg.type) {
      case "hello": {
        const bootChanged = msg.serverBootId !== this.serverBootId;
        this.serverBootId = msg.serverBootId;
        this.lastSeenSeq = bootChanged
          ? msg.snapshotSeq
          : Math.max(this.lastSeenSeq ?? -1, msg.snapshotSeq);
        this.onSnapshot?.(msg.snapshot, {
          serverBootId: msg.serverBootId,
          snapshotSeq: msg.snapshotSeq,
          reset: bootChanged,
        });
        break;
      }
      case "event": {
        if (this.serverBootId !== undefined && msg.serverBootId !== this.serverBootId) {
          return;
        }
        if (this.lastSeenSeq !== undefined && msg.seq <= this.lastSeenSeq) {
          return;
        }
        this.lastSeenSeq = msg.seq;
        this.onEvent?.(msg.event, {
          serverBootId: msg.serverBootId,
          seq: msg.seq,
        });
        break;
      }
      case "error": {
        this.onError?.(msg.code, msg.message);
        break;
      }
      case "pong": {
        break;
      }
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.setConnectionState("reconnecting");
    const delay = Math.min(
      this.reconnectDelayMs * Math.pow(2, this.reconnectAttempts),
      this.maxReconnectDelayMs
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState !== next) {
      this.connectionState = next;
      this.onConnectionChange?.(next);
    }
  }
}

export function registerHmrDispose(
  client: Pick<PrAssistantWsClient, "close">,
  hot: HmrHot | undefined
): void {
  hot?.dispose(() => {
    client.close();
  });
}
