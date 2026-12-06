import type { CSSProperties } from "react";
import type {
  ChecklistItem,
  ChecklistState,
  ChecklistStatus,
} from "@self-evolving/pr-assistant-shared";

export interface ChecklistSidebarProps {
  checklist: ChecklistState;
}

const STATUS_STYLE: Record<
  ChecklistStatus,
  { label: string; bg: string; color: string; border: string }
> = {
  yes: {
    label: "YES",
    bg: "#dcfce7",
    color: "#166534",
    border: "#86efac",
  },
  no: {
    label: "NO",
    bg: "#fee2e2",
    color: "#991b1b",
    border: "#fca5a5",
  },
  pending: {
    label: "PENDING",
    bg: "#f1f5f9",
    color: "#475569",
    border: "#cbd5e1",
  },
};

const containerStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  background: "#ffffff",
  borderRight: "1px solid #e2e8f0",
  overflow: "hidden",
};

const headerStyle: CSSProperties = {
  padding: "14px 16px 12px",
  borderBottom: "1px solid #e2e8f0",
  background: "#f8fafc",
};

const listStyle: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: "12px",
  display: "flex",
  flexDirection: "column",
  gap: "10px",
  overflowY: "auto",
  flex: 1,
};

function renderItem(item: ChecklistItem) {
  const badge = STATUS_STYLE[item.status];
  return (
    <li
      key={item.id}
      style={{
        padding: "10px 12px",
        borderRadius: "8px",
        border: "1px solid #e2e8f0",
        background: "#ffffff",
        display: "flex",
        flexDirection: "column",
        gap: "6px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <span
          style={{
            fontSize: "13px",
            fontWeight: 500,
            color: "#0f172a",
            lineHeight: 1.35,
          }}
        >
          {item.label}
        </span>
        <span
          data-testid={`checklist-badge-${item.id}`}
          data-status={item.status}
          style={{
            flexShrink: 0,
            fontSize: "11px",
            fontWeight: 700,
            letterSpacing: "0.03em",
            padding: "2px 8px",
            borderRadius: "9999px",
            background: badge.bg,
            color: badge.color,
            border: `1px solid ${badge.border}`,
          }}
        >
          {badge.label}
        </span>
      </div>
      {item.note ? (
        <p
          style={{
            margin: 0,
            fontSize: "12px",
            color: "#475569",
            lineHeight: 1.4,
          }}
        >
          {item.note}
        </p>
      ) : null}
    </li>
  );
}

export function ChecklistSidebar({ checklist }: ChecklistSidebarProps) {
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const item of checklist.items) {
    if (item.status === "yes") passed += 1;
    else if (item.status === "no") failed += 1;
    else pending += 1;
  }

  return (
    <aside aria-label="Review Checklist" style={containerStyle}>
      <div style={headerStyle}>
        <h2
          style={{
            margin: 0,
            fontSize: "14px",
            fontWeight: 600,
            color: "#0f172a",
          }}
        >
          Review Checklist
        </h2>
        <div
          data-testid="checklist-summary"
          style={{
            marginTop: "6px",
            fontSize: "12px",
            color: "#64748b",
            display: "flex",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          <span style={{ color: "#166534", fontWeight: 600 }}>
            {passed} passed
          </span>
          <span>/</span>
          <span style={{ color: "#991b1b", fontWeight: 600 }}>
            {failed} failed
          </span>
          <span>/</span>
          <span style={{ color: "#475569", fontWeight: 600 }}>
            {pending} pending
          </span>
        </div>
      </div>

      {checklist.items.length === 0 ? (
        <div
          data-testid="checklist-empty"
          style={{
            padding: "24px 16px",
            fontSize: "13px",
            color: "#64748b",
            textAlign: "center",
          }}
        >
          No checklist items yet.
        </div>
      ) : (
        <ul style={listStyle}>{checklist.items.map(renderItem)}</ul>
      )}
    </aside>
  );
}
