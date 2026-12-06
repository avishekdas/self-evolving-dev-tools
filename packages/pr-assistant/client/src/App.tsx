import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SessionEventPayload,
  SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";
import { ArchitectureDiagram } from "./ArchitectureDiagram.js";
import { ChatPanel } from "./ChatPanel.js";
import { ChecklistSidebar } from "./ChecklistSidebar.js";
import { SelfModBanner } from "./SelfModBanner.js";
import {
  PrAssistantWsClient,
  registerHmrDispose,
  type ConnectionState,
} from "./ws-client.js";

const DEFAULT_SESSION_ID = "default";

function resolveWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function resolveSessionId(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get("sessionId") || DEFAULT_SESSION_ID;
}

const EMPTY_SNAPSHOT: SessionSnapshot = {
  sessionId: DEFAULT_SESSION_ID,
  title: "PR Review Assistant",
  selfModEnabled: false,
  selfModStatus: "idle",
  diagram: { title: "Architecture", nodes: [], edges: [] },
  checklist: { items: [] },
  messages: [],
};

const CONNECTION_BADGE: Record<
  ConnectionState,
  { label: string; bg: string; color: string; dot: string }
> = {
  connected: {
    label: "Connected",
    bg: "#dcfce7",
    color: "#166534",
    dot: "#22c55e",
  },
  connecting: {
    label: "Connecting",
    bg: "#fef9c3",
    color: "#854d0e",
    dot: "#eab308",
  },
  reconnecting: {
    label: "Reconnecting",
    bg: "#ffedd5",
    color: "#9a3412",
    dot: "#f97316",
  },
  closed: {
    label: "Disconnected",
    bg: "#f1f5f9",
    color: "#475569",
    dot: "#94a3b8",
  },
};

export function applySessionEvent(
  prev: SessionSnapshot,
  event: SessionEventPayload
): SessionSnapshot {
  switch (event.type) {
    case "diagram_update":
      return { ...prev, diagram: event.diagram };
    case "checklist_update":
      return { ...prev, checklist: event.checklist };
    case "chat_message": {
      const exists = prev.messages.some((m) => m.id === event.message.id);
      if (exists) {
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === event.message.id ? event.message : m
          ),
        };
      }
      return {
        ...prev,
        messages: [...prev.messages, event.message],
      };
    }
    case "self_mod_status":
      return {
        ...prev,
        selfModEnabled: event.enabled,
        selfModStatus: event.status,
      };
    case "chat_delta":
    case "tool_activity":
      return prev;
  }
}

export function App() {
  const [snapshot, setSnapshot] = useState<SessionSnapshot>(EMPTY_SNAPSHOT);
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("connecting");
  const [streamingText, setStreamingText] = useState("");
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [pendingSelfModConfirm, setPendingSelfModConfirm] = useState(false);
  const [selfModDetail, setSelfModDetail] = useState<string | undefined>(undefined);

  const clientRef = useRef<PrAssistantWsClient | null>(null);

  useEffect(() => {
    const sessionId = resolveSessionId();
    const client = new PrAssistantWsClient({
      url: resolveWsUrl(),
      sessionId,
      onConnectionChange: (state) => {
        setConnectionState(state);
      },
      onSnapshot: (nextSnapshot, meta) => {
        setSnapshot(nextSnapshot);
        if (meta.reset) {
          setStreamingText("");
          setActiveTool(null);
        }
        setErrorBanner(null);
      },
      onEvent: (event) => {
        if (event.type === "chat_delta") {
          setStreamingText((prev) => prev + event.text);
          return;
        }
        if (event.type === "chat_message" && event.message.role === "assistant") {
          setStreamingText("");
        }
        if (event.type === "tool_activity") {
          setActiveTool(event.phase === "start" ? event.toolName : null);
          return;
        }
        if (event.type === "self_mod_status") {
          setSelfModDetail(event.detail);
        }
        setSnapshot((prev) => applySessionEvent(prev, event));
      },
      onError: (code, message) => {
        setErrorBanner(`${code}: ${message}`);
      },
    });

    clientRef.current = client;
    registerHmrDispose(client, import.meta.hot);
    client.connect();

    return () => {
      client.close();
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    };
  }, []);

  const handleSendPrompt = useCallback((text: string) => {
    clientRef.current?.sendPrompt(text);
  }, []);

  const handleSelfModButtonClick = () => {
    if (snapshot.selfModEnabled) {
      // Disabling self-mod mode does not require elevated confirmation
      clientRef.current?.toggleSelfMod(false, true);
      setPendingSelfModConfirm(false);
    } else {
      // Enabling self-mod mode requires explicit confirmation
      setPendingSelfModConfirm(true);
    }
  };

  const handleConfirmEnableSelfMod = () => {
    clientRef.current?.toggleSelfMod(true, true);
    setPendingSelfModConfirm(false);
  };

  const conn = CONNECTION_BADGE[connectionState];

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        width: "100vw",
        margin: 0,
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
        background: "#f8fafc",
        color: "#0f172a",
        overflow: "hidden",
      }}
    >
      {/* Header Bar */}
      <header
        style={{
          height: "54px",
          padding: "0 16px",
          background: "#ffffff",
          borderBottom: "1px solid #e2e8f0",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "16px",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
          {snapshot.prNumber ? (
            <span
              style={{
                fontSize: "12px",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: "9999px",
                background: "#e0e7ff",
                color: "#3730a3",
                flexShrink: 0,
              }}
            >
              PR #{snapshot.prNumber}
            </span>
          ) : null}
          <h1
            style={{
              margin: 0,
              fontSize: "15px",
              fontWeight: 700,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {snapshot.title}
          </h1>
          {activeTool ? (
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "9999px",
                background: "#f3e8ff",
                color: "#6b21a8",
                flexShrink: 0,
              }}
            >
              Running {activeTool}…
            </span>
          ) : null}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexShrink: 0 }}>
          <span
            data-testid="connection-status"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12px",
              fontWeight: 600,
              padding: "4px 10px",
              borderRadius: "9999px",
              background: conn.bg,
              color: conn.color,
            }}
          >
            <span
              style={{
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                background: conn.dot,
              }}
            />
            {conn.label}
          </span>

          <button
            type="button"
            data-testid="self-mod-toggle"
            onClick={handleSelfModButtonClick}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: snapshot.selfModEnabled
                ? "1px solid #dc2626"
                : "1px solid #cbd5e1",
              background: snapshot.selfModEnabled ? "#fef2f2" : "#ffffff",
              color: snapshot.selfModEnabled ? "#991b1b" : "#334155",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Self-Mod: {snapshot.selfModEnabled ? "ON" : "OFF"}
            {snapshot.selfModStatus !== "idle"
              ? ` (${snapshot.selfModStatus})`
              : ""}
          </button>
        </div>
      </header>

      {/* Explicit Self-Mod Confirmation Banner */}
      {pendingSelfModConfirm ? (
        <div
          role="dialog"
          aria-label="Confirm Self-Mod Mode"
          style={{
            padding: "10px 16px",
            background: "#fffbeb",
            borderBottom: "1px solid #fcd34d",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            fontSize: "13px",
            color: "#92400e",
          }}
        >
          <span>
            Enable Self-Mod Mode? This allows the assistant to stage, verify,
            and hot-swap changes to its own source code.
          </span>
          <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
            <button
              type="button"
              onClick={() => setPendingSelfModConfirm(false)}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #d97706",
                background: "#ffffff",
                color: "#92400e",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleConfirmEnableSelfMod}
              style={{
                padding: "5px 12px",
                borderRadius: "6px",
                border: "none",
                background: "#d97706",
                color: "#ffffff",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Confirm Enable
            </button>
          </div>
        </div>
      ) : null}

      {/* Transactional Self-Mod Lifecycle Banner */}
      <SelfModBanner
        status={snapshot.selfModStatus}
        enabled={snapshot.selfModEnabled}
        detail={selfModDetail}
        onDismiss={() => {
          setSelfModDetail(undefined);
          setSnapshot((prev) =>
            prev.selfModStatus === "rolled_back"
              ? { ...prev, selfModStatus: "idle" }
              : prev
          );
        }}
      />

      {errorBanner ? (
        <div
          role="alert"
          style={{
            padding: "8px 16px",
            background: "#fef2f2",
            borderBottom: "1px solid #fecaca",
            color: "#991b1b",
            fontSize: "12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            style={{
              border: "none",
              background: "transparent",
              color: "#991b1b",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {/* Main 3-Pane Workspace */}
      <main
        style={{
          flex: 1,
          display: "grid",
          gridTemplateColumns: "280px 1fr 340px",
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        <ChecklistSidebar checklist={snapshot.checklist} />
        <ArchitectureDiagram diagram={snapshot.diagram} />
        <ChatPanel
          messages={snapshot.messages}
          streamingText={streamingText}
          disabled={connectionState !== "connected"}
          onSend={handleSendPrompt}
        />
      </main>
    </div>
  );
}
