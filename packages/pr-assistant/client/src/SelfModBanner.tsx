import type { CSSProperties } from "react";
import type { SelfModStatus } from "@self-evolving/pr-assistant-shared";

export interface SelfModBannerProps {
  status: SelfModStatus;
  enabled: boolean;
  detail?: string;
  onDismiss?: () => void;
}

type ActiveSelfModStatus = Exclude<SelfModStatus, "idle">;

interface StatusPresentation {
  label: string;
  badge: string;
  bg: string;
  border: string;
  text: string;
  badgeBg: string;
  badgeText: string;
  role: "status" | "alert";
  ariaLive: "polite" | "assertive";
}

const STATUS_PRESENTATION: Record<ActiveSelfModStatus, StatusPresentation> = {
  staging: {
    label: "Staging Self-Modification",
    badge: "STAGING",
    bg: "#eff6ff",
    border: "#93c5fd",
    text: "#1e3a8a",
    badgeBg: "#dbeafe",
    badgeText: "#1d4ed8",
    role: "status",
    ariaLive: "polite",
  },
  verifying: {
    label: "Verifying Build & Checks",
    badge: "VERIFYING",
    bg: "#fffbeb",
    border: "#fcd34d",
    text: "#78350f",
    badgeBg: "#fef3c7",
    badgeText: "#b45309",
    role: "status",
    ariaLive: "polite",
  },
  swapping: {
    label: "Swapping Live Server",
    badge: "SWAPPING",
    bg: "#f5f3ff",
    border: "#c4b5fd",
    text: "#4c1d95",
    badgeBg: "#ede9fe",
    badgeText: "#6d28d9",
    role: "status",
    ariaLive: "polite",
  },
  rolled_back: {
    label: "Self-Modification Rolled Back",
    badge: "ROLLED BACK",
    bg: "#fef2f2",
    border: "#fca5a5",
    text: "#7f1d1d",
    badgeBg: "#fee2e2",
    badgeText: "#b91c1c",
    role: "alert",
    ariaLive: "assertive",
  },
};

export function SelfModBanner({
  status,
  enabled,
  detail,
  onDismiss,
}: SelfModBannerProps) {
  if (status === "idle") {
    return null;
  }

  const presentation = STATUS_PRESENTATION[status];

  const containerStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "10px 16px",
    background: presentation.bg,
    borderBottom: `1px solid ${presentation.border}`,
    color: presentation.text,
    fontSize: "13px",
    lineHeight: 1.4,
  };

  return (
    <div
      role={presentation.role}
      aria-live={presentation.ariaLive}
      data-testid="self-mod-banner"
      data-status={status}
      data-enabled={String(enabled)}
      style={containerStyle}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "10px",
          minWidth: 0,
          flexWrap: "wrap",
        }}
      >
        <span
          data-testid="self-mod-banner-badge"
          style={{
            flexShrink: 0,
            fontSize: "11px",
            fontWeight: 700,
            letterSpacing: "0.04em",
            padding: "2px 8px",
            borderRadius: "9999px",
            background: presentation.badgeBg,
            color: presentation.badgeText,
            border: `1px solid ${presentation.border}`,
          }}
        >
          {presentation.badge}
        </span>
        <strong style={{ fontWeight: 600 }}>{presentation.label}</strong>
        {detail ? (
          <span
            data-testid="self-mod-banner-detail"
            style={{ opacity: 0.9, wordBreak: "break-word" }}
          >
            {detail}
          </span>
        ) : null}
      </div>

      {status === "rolled_back" && onDismiss ? (
        <button
          type="button"
          data-testid="self-mod-banner-dismiss"
          onClick={onDismiss}
          style={{
            flexShrink: 0,
            padding: "4px 10px",
            fontSize: "12px",
            fontWeight: 600,
            borderRadius: "6px",
            border: `1px solid ${presentation.border}`,
            background: "#ffffff",
            color: presentation.text,
            cursor: "pointer",
          }}
        >
          Dismiss
        </button>
      ) : null}
    </div>
  );
}
