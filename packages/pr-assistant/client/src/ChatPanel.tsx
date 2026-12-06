import { useState, type CSSProperties, type FormEvent, type KeyboardEvent } from "react";
import type { ChatMessage } from "@self-evolving/pr-assistant-shared";

export interface ChatPanelProps {
  messages: ChatMessage[];
  streamingText?: string;
  disabled?: boolean;
  onSend: (text: string) => void;
}

const ROLE_STYLES: Record<
  ChatMessage["role"],
  { bg: string; border: string; label: string; labelColor: string }
> = {
  user: {
    bg: "#eff6ff",
    border: "#bfdbfe",
    label: "User",
    labelColor: "#1d4ed8",
  },
  assistant: {
    bg: "#f8fafc",
    border: "#e2e8f0",
    label: "Assistant",
    labelColor: "#0f172a",
  },
  system: {
    bg: "#fefce8",
    border: "#fde68a",
    label: "System",
    labelColor: "#92400e",
  },
};

const SOURCE_BADGE_STYLES: Record<string, CSSProperties> = {
  web: {
    background: "#dbeafe",
    color: "#1e40af",
  },
  ahp: {
    background: "#ede9fe",
    color: "#5b21b6",
  },
  system: {
    background: "#f1f5f9",
    color: "#475569",
  },
};

export function ChatPanel({
  messages,
  streamingText,
  disabled = false,
  onSend,
}: ChatPanelProps) {
  // Draft state is intentionally local and never cleared by incoming messages.
  const [draft, setDraft] = useState("");

  const submitDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setDraft("");
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitDraft();
    }
  };

  return (
    <section
      aria-label="PR Review Chat"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "#ffffff",
        borderLeft: "1px solid #e2e8f0",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "14px 16px 12px",
          borderBottom: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <h2
          style={{
            margin: 0,
            fontSize: "14px",
            fontWeight: 600,
            color: "#0f172a",
          }}
        >
          Agent Chat
        </h2>
        <span style={{ fontSize: "12px", color: "#64748b" }}>
          {messages.length} {messages.length === 1 ? "message" : "messages"}
        </span>
      </div>

      <div
        data-testid="chat-messages"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "12px",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        }}
      >
        {messages.length === 0 && !streamingText ? (
          <div
            style={{
              padding: "24px 12px",
              fontSize: "13px",
              color: "#64748b",
              textAlign: "center",
            }}
          >
            Ask a question about this PR or send an instruction.
          </div>
        ) : null}

        {messages.map((msg) => {
          const roleStyle = ROLE_STYLES[msg.role];
          const sourceStyle = msg.source
            ? SOURCE_BADGE_STYLES[msg.source] ?? SOURCE_BADGE_STYLES.system
            : undefined;

          return (
            <article
              key={msg.id}
              data-testid={`chat-message-${msg.id}`}
              style={{
                padding: "10px 12px",
                borderRadius: "8px",
                background: roleStyle.bg,
                border: `1px solid ${roleStyle.border}`,
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <span
                    style={{
                      fontSize: "11px",
                      fontWeight: 700,
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                      color: roleStyle.labelColor,
                    }}
                  >
                    {roleStyle.label}
                  </span>
                  {msg.source ? (
                    <span
                      data-testid={`chat-source-${msg.id}`}
                      style={{
                        fontSize: "10px",
                        fontWeight: 700,
                        padding: "1px 6px",
                        borderRadius: "9999px",
                        textTransform: "lowercase",
                        ...sourceStyle,
                      }}
                    >
                      {msg.source}
                    </span>
                  ) : null}
                </div>
                <time
                  style={{
                    fontSize: "11px",
                    color: "#94a3b8",
                  }}
                >
                  {msg.timestamp}
                </time>
              </div>
              <div
                style={{
                  fontSize: "13px",
                  lineHeight: 1.45,
                  color: "#1e293b",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {msg.content}
              </div>
            </article>
          );
        })}

        {streamingText ? (
          <div
            data-testid="chat-streaming"
            style={{
              padding: "10px 12px",
              borderRadius: "8px",
              background: "#f8fafc",
              border: "1px dashed #94a3b8",
              fontSize: "13px",
              lineHeight: 1.45,
              color: "#334155",
              whiteSpace: "pre-wrap",
            }}
          >
            {streamingText}
          </div>
        ) : null}
      </div>

      <form
        data-testid="chat-form"
        onSubmit={handleSubmit}
        style={{
          padding: "12px",
          borderTop: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <textarea
          data-testid="chat-draft-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          rows={3}
          placeholder="Ask about this PR or request a review update..."
          style={{
            width: "100%",
            boxSizing: "border-box",
            resize: "vertical",
            padding: "8px 10px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            fontSize: "13px",
            fontFamily: "inherit",
            color: "#0f172a",
            background: disabled ? "#f1f5f9" : "#ffffff",
          }}
        />
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="submit"
            data-testid="chat-send-button"
            disabled={disabled || draft.trim().length === 0}
            style={{
              padding: "6px 14px",
              borderRadius: "6px",
              border: "none",
              background:
                disabled || draft.trim().length === 0 ? "#94a3b8" : "#2563eb",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: 600,
              cursor:
                disabled || draft.trim().length === 0 ? "not-allowed" : "pointer",
            }}
          >
            Send
          </button>
        </div>
      </form>
    </section>
  );
}
