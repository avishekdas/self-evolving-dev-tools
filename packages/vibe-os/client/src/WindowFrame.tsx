import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { VibeWindowState } from "./types.js";

const TASKBAR_HEIGHT_PX = 40;
const TITLEBAR_VISIBLE_PX = 32;
const MIN_WINDOW_WIDTH = 260;
const MIN_WINDOW_HEIGHT = 180;

export interface WindowFrameProps {
  window: VibeWindowState;
  active?: boolean;
  pinned?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  onFocus: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onPin?: () => void;
  onMove: (x: number, y: number) => void;
  onResize: (width: number, height: number) => void;
  children: ReactNode | ((args: { isDragging: boolean }) => ReactNode);
}

/**
 * Clamps a window's top-left (x, y) position so x >= 0, y >= 0,
 * and the window titlebar stays inside the visible desktop viewport above the taskbar.
 */
export function clampWindowPosition(
  x: number,
  y: number,
  width: number,
  _height: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  const maxX = Math.max(0, viewportWidth - Math.min(width, viewportWidth));
  const maxY = Math.max(0, viewportHeight - TASKBAR_HEIGHT_PX - TITLEBAR_VISIBLE_PX);
  return {
    x: Math.min(Math.max(0, Math.round(x)), maxX),
    y: Math.min(Math.max(0, Math.round(y)), maxY),
  };
}

/**
 * Windows XP Luna-inspired draggable & resizable window frame.
 */
export function WindowFrame({
  window: win,
  active = false,
  pinned,
  viewportWidth,
  viewportHeight,
  onFocus,
  onMinimize,
  onClose,
  onPin,
  onMove,
  onResize,
  children,
}: WindowFrameProps) {
  const isPinned = pinned ?? Boolean(win.pinned);
  const [isDragging, setIsDragging] = useState(false);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      resizeCleanupRef.current?.();
    };
  }, []);

  const getViewport = () => ({
    vw: viewportWidth ?? (typeof globalThis.window !== "undefined" ? globalThis.window.innerWidth : 1280),
    vh: viewportHeight ?? (typeof globalThis.window !== "undefined" ? globalThis.window.innerHeight : 800),
  });

  const handleTitlebarPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Ignore drags initiated on window control buttons
    if (e.target instanceof Element && e.target.closest("button")) {
      return;
    }
    e.preventDefault();
    onFocus();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startX = win.x;
    const startY = win.y;
    const winW = win.width;
    const winH = win.height;

    setIsDragging(true);

    const handlePointerMove = (moveEvent: PointerEvent | MouseEvent) => {
      const { vw, vh } = getViewport();
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      const clamped = clampWindowPosition(startX + dx, startY + dy, winW, winH, vw, vh);
      onMove(clamped.x, clamped.y);
    };

    const cleanup = () => {
      setIsDragging(false);
      globalThis.window.removeEventListener("pointermove", handlePointerMove);
      globalThis.window.removeEventListener("pointerup", cleanup);
      globalThis.window.removeEventListener("pointercancel", cleanup);
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;

    globalThis.window.addEventListener("pointermove", handlePointerMove);
    globalThis.window.addEventListener("pointerup", cleanup);
    globalThis.window.addEventListener("pointercancel", cleanup);
  };

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    onFocus();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startWidth = win.width;
    const startHeight = win.height;

    setIsDragging(true);

    const handlePointerMove = (moveEvent: PointerEvent | MouseEvent) => {
      const { vw, vh } = getViewport();
      const maxW = Math.max(MIN_WINDOW_WIDTH, vw - win.x);
      const maxH = Math.max(MIN_WINDOW_HEIGHT, vh - TASKBAR_HEIGHT_PX - win.y);
      const nextWidth = Math.min(
        Math.max(MIN_WINDOW_WIDTH, Math.round(startWidth + (moveEvent.clientX - startClientX))),
        maxW
      );
      const nextHeight = Math.min(
        Math.max(MIN_WINDOW_HEIGHT, Math.round(startHeight + (moveEvent.clientY - startClientY))),
        maxH
      );
      onResize(nextWidth, nextHeight);
    };

    const cleanup = () => {
      setIsDragging(false);
      globalThis.window.removeEventListener("pointermove", handlePointerMove);
      globalThis.window.removeEventListener("pointerup", cleanup);
      globalThis.window.removeEventListener("pointercancel", cleanup);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current?.();
    resizeCleanupRef.current = cleanup;

    globalThis.window.addEventListener("pointermove", handlePointerMove);
    globalThis.window.addEventListener("pointerup", cleanup);
    globalThis.window.addEventListener("pointercancel", cleanup);
  };

  const titlebarBackground = active
    ? "linear-gradient(180deg, #0997ff 0%, #0053ee 8%, #0050ee 40%, #0066ff 88%, #005bff 100%)"
    : "linear-gradient(180deg, #8aa9e6 0%, #7697dc 10%, #7a96df 50%, #6d8fd8 100%)";

  const borderColor = active ? "#003ddc" : "#6c87c4";

  return (
    <div
      data-testid={`window-frame-${win.windowId}`}
      data-minimized={win.minimized ? "true" : "false"}
      data-active={active ? "true" : "false"}
      hidden={win.minimized}
      onPointerDown={() => onFocus()}
      style={{
        position: "absolute",
        left: win.x,
        top: win.y,
        width: win.width,
        height: win.height,
        zIndex: win.zIndex,
        display: win.minimized ? "none" : "flex",
        flexDirection: "column",
        borderRadius: "8px 8px 4px 4px",
        border: `3px solid ${borderColor}`,
        boxShadow: active
          ? "0 10px 28px rgba(0, 20, 80, 0.45), inset 0 1px 0 rgba(255,255,255,0.45)"
          : "0 4px 14px rgba(0, 0, 0, 0.25)",
        background: "#ece9d8",
        overflow: "hidden",
        userSelect: isDragging ? "none" : "auto",
        fontFamily: '"Tahoma", "Segoe UI", system-ui, sans-serif',
      }}
    >
      {/* XP Luna Titlebar */}
      <div
        data-testid={`window-titlebar-${win.windowId}`}
        onPointerDown={handleTitlebarPointerDown}
        style={{
          height: 30,
          minHeight: 30,
          padding: "0 6px 0 8px",
          background: titlebarBackground,
          color: "#ffffff",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          cursor: isDragging ? "grabbing" : "grab",
          textShadow: "1px 1px 1px rgba(0,0,0,0.45)",
          fontSize: 13,
          fontWeight: 700,
          userSelect: "none",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            overflow: "hidden",
            whiteSpace: "nowrap",
            textOverflow: "ellipsis",
          }}
        >
          <span aria-hidden="true" style={{ fontSize: 15, lineHeight: 1 }}>
            {win.icon}
          </span>
          <span
            data-testid={`window-title-${win.windowId}`}
            style={{ overflow: "hidden", textOverflow: "ellipsis" }}
          >
            {win.appName}
          </span>
          {win.busy && (
            <span
              data-testid={`window-busy-${win.windowId}`}
              style={{
                marginLeft: 6,
                padding: "1px 7px",
                fontSize: 11,
                fontWeight: 600,
                borderRadius: 10,
                background: "rgba(255, 255, 255, 0.22)",
                border: "1px solid rgba(255, 255, 255, 0.5)",
                color: "#fffbe6",
                letterSpacing: "0.02em",
              }}
            >
              ⏳ Working...
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {onPin && (
            <button
              type="button"
              aria-label={isPinned ? "Pinned" : "Pin App"}
              title={
                isPinned
                  ? "Pinned to Desktop Cache (0 LLM calls)"
                  : "Pin App Snapshot"
              }
              data-testid={`window-pin-${win.windowId}`}
              onClick={(e) => {
                e.stopPropagation();
                onPin();
              }}
              style={{
                width: 21,
                height: 21,
                borderRadius: 3,
                border: "1px solid #ffffff",
                background: isPinned
                  ? "linear-gradient(180deg, #22c55e 0%, #15803d 100%)"
                  : "linear-gradient(180deg, #60a5fa 0%, #2563eb 100%)",
                color: "#ffffff",
                fontWeight: 700,
                fontSize: 11,
                lineHeight: "17px",
                cursor: "pointer",
                padding: 0,
              }}
            >
              {isPinned ? "📌" : "📍"}
            </button>
          )}
          <button
            type="button"
            aria-label="Minimize"
            title="Minimize"
            data-testid={`window-minimize-${win.windowId}`}
            onClick={(e) => {
              e.stopPropagation();
              onMinimize();
            }}
            style={{
              width: 21,
              height: 21,
              borderRadius: 3,
              border: "1px solid #ffffff",
              background: "linear-gradient(180deg, #3b82f6 0%, #1d4ed8 100%)",
              color: "#ffffff",
              fontWeight: 900,
              fontSize: 12,
              lineHeight: "16px",
              cursor: "pointer",
              padding: 0,
            }}
          >
            _
          </button>
          <button
            type="button"
            aria-label="Close"
            title="Close"
            data-testid={`window-close-${win.windowId}`}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            style={{
              width: 21,
              height: 21,
              borderRadius: 3,
              border: "1px solid #ffffff",
              background: "linear-gradient(180deg, #f87171 0%, #dc2626 55%, #b91c1c 100%)",
              color: "#ffffff",
              fontWeight: 900,
              fontSize: 13,
              lineHeight: "18px",
              cursor: "pointer",
              padding: 0,
            }}
          >
            ×
          </button>
        </div>
      </div>

      {/* Optional Error Banner */}
      {win.error && (
        <div
          data-testid={`window-error-${win.windowId}`}
          role="alert"
          style={{
            padding: "6px 10px",
            background: "#fef2f2",
            borderBottom: "1px solid #fecaca",
            color: "#991b1b",
            fontSize: 12,
          }}
        >
          {win.error}
        </div>
      )}

      {/* Window Content Area */}
      <div
        style={{
          flex: 1,
          position: "relative",
          overflow: "hidden",
          background: "#ffffff",
        }}
      >
        {typeof children === "function" ? children({ isDragging }) : children}
      </div>

      {/* Bottom-right Resize Handle */}
      <div
        data-testid={`window-resize-${win.windowId}`}
        onPointerDown={handleResizePointerDown}
        title="Resize window"
        style={{
          position: "absolute",
          right: 0,
          bottom: 0,
          width: 14,
          height: 14,
          cursor: "nwse-resize",
          background:
            "linear-gradient(135deg, transparent 50%, rgba(0, 61, 220, 0.35) 50%, rgba(0, 61, 220, 0.65) 100%)",
        }}
      />
    </div>
  );
}
