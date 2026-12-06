import { useCallback, useEffect, useMemo, useRef } from "react";
import { UiEventSchema, type DiffOp, type UiEvent } from "@self-evolving/vibe-os-shared";
import { buildIframeSrcDoc, type HostToIframeMessage } from "./iframe-runtime.js";
import { generateNonce, sanitizeDiffOps, sanitizeHtml } from "./sanitizer.js";
import type { AppSurfaceProps } from "./types.js";

export type SandboxSurfaceProps = AppSurfaceProps;

/**
 * Phase B AppSurface rendering untrusted app HTML inside an opaque-origin sandboxed `<iframe>`
 * with strict nonced CSP and authenticated MessageChannel / `postMessage` bridging.
 */
export function SandboxSurface({
  windowId,
  html,
  domVersion,
  pendingOps,
  onAppliedOps,
  onUiEvent,
  onFocus,
  isDragging = false,
}: SandboxSurfaceProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const loadedRef = useRef<boolean>(false);

  const latestDomVersionRef = useRef<number>(domVersion);
  latestDomVersionRef.current = domVersion;

  const latestPendingOpsRef = useRef<Array<{ targetDomVersion: number; ops: DiffOp[] }>>(pendingOps);
  latestPendingOpsRef.current = pendingOps;

  const appliedDomVersionRef = useRef<number>(domVersion);
  const sentDomVersionRef = useRef<number>(domVersion);

  const onUiEventRef = useRef<((event: UiEvent) => void)>(onUiEvent);
  onUiEventRef.current = onUiEvent;

  const onFocusRef = useRef<(() => void) | undefined>(onFocus);
  onFocusRef.current = onFocus;

  const onAppliedOpsRef = useRef<((upToDomVersion: number) => void) | undefined>(onAppliedOps);
  onAppliedOpsRef.current = onAppliedOps;

  const sanitizedHtml = useMemo(() => sanitizeHtml(html), [html]);

  // Regenerate srcDoc and cryptographic nonces only when windowId or sanitizedHtml changes,
  // never when domVersion advances from incremental DiffOp application.
  const snapshot = useMemo(() => {
    const initialDomVersion = latestDomVersionRef.current;
    const cspNonce = generateNonce();
    const sessionNonce = generateNonce();
    const srcDoc = buildIframeSrcDoc({
      windowId,
      sessionNonce,
      cspNonce,
      sanitizedHtml,
      initialDomVersion,
    });
    return {
      sessionNonce,
      srcDoc,
      initialDomVersion,
    };
  }, [windowId, sanitizedHtml]);

  const closePort = useCallback(() => {
    const port = portRef.current;
    if (!port) {
      return;
    }
    port.onmessage = null;
    port.close?.();
    portRef.current = null;
  }, []);

  const postToIframe = useCallback((message: HostToIframeMessage) => {
    const port = portRef.current;
    if (port) {
      port.postMessage(message);
      return;
    }
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  const flushPendingOps = useCallback(
    (batches: ReadonlyArray<{ targetDomVersion: number; ops: DiffOp[] }>) => {
      if (!loadedRef.current || batches.length === 0) {
        return;
      }
      const floorVersion = Math.max(appliedDomVersionRef.current, sentDomVersionRef.current);
      const freshBatches = batches
        .filter((batch) => batch.targetDomVersion > floorVersion)
        .sort((a, b) => a.targetDomVersion - b.targetDomVersion);

      if (freshBatches.length === 0) {
        return;
      }

      for (const batch of freshBatches) {
        postToIframe({
          type: "apply_ops",
          windowId,
          sessionNonce: snapshot.sessionNonce,
          targetDomVersion: batch.targetDomVersion,
          ops: sanitizeDiffOps(batch.ops),
        });
        if (batch.targetDomVersion > sentDomVersionRef.current) {
          sentDomVersionRef.current = batch.targetDomVersion;
        }
      }
    },
    [postToIframe, snapshot.sessionNonce, windowId]
  );

  const handleVerifiedPayload = useCallback(
    (data: unknown) => {
      if (typeof data !== "object" || data === null) {
        return;
      }
      const msg = data as Record<string, unknown>;
      if (msg.windowId !== windowId || msg.sessionNonce !== snapshot.sessionNonce) {
        return;
      }

      switch (msg.type) {
        case "bridge_ready": {
          flushPendingOps(latestPendingOpsRef.current);
          break;
        }
        case "focus": {
          onFocusRef.current?.();
          break;
        }
        case "ui_event": {
          const parsed = UiEventSchema.safeParse(msg.event);
          if (!parsed.success || parsed.data.windowId !== windowId) {
            return;
          }
          onUiEventRef.current(parsed.data);
          break;
        }
        case "ops_applied": {
          const upTo = msg.upToDomVersion;
          if (
            typeof upTo === "number" &&
            Number.isInteger(upTo) &&
            upTo > appliedDomVersionRef.current
          ) {
            appliedDomVersionRef.current = upTo;
            if (upTo > sentDomVersionRef.current) {
              sentDomVersionRef.current = upTo;
            }
            onAppliedOpsRef.current?.(upTo);
          }
          break;
        }
      }
    },
    [flushPendingOps, snapshot.sessionNonce, windowId]
  );

  // Reset version tracking and port lifecycle only when the srcDoc snapshot changes
  useEffect(() => {
    loadedRef.current = false;
    appliedDomVersionRef.current = snapshot.initialDomVersion;
    sentDomVersionRef.current = snapshot.initialDomVersion;

    return () => {
      closePort();
    };
  }, [closePort, snapshot]);

  // Bind verified window message listener
  useEffect(() => {
    const handleWindowMessage = (event: MessageEvent): void => {
      const contentWin = iframeRef.current?.contentWindow;
      if (!contentWin || event.source !== contentWin) {
        return;
      }
      handleVerifiedPayload(event.data);
    };

    window.addEventListener("message", handleWindowMessage);
    return () => {
      window.removeEventListener("message", handleWindowMessage);
    };
  }, [handleVerifiedPayload]);

  // Flush newly arriving DiffOps once iframe has loaded
  useEffect(() => {
    flushPendingOps(pendingOps);
  }, [flushPendingOps, pendingOps]);

  const handleLoad = useCallback(() => {
    if (loadedRef.current) {
      return;
    }
    const contentWin = iframeRef.current?.contentWindow;
    if (!contentWin) {
      return;
    }

    loadedRef.current = true;
    closePort();

    const initMessage: HostToIframeMessage = {
      type: "bridge_init",
      windowId,
      sessionNonce: snapshot.sessionNonce,
    };

    if (typeof globalThis.MessageChannel === "function") {
      const channel = new globalThis.MessageChannel();
      const port1 = channel.port1;
      portRef.current = port1;
      port1.onmessage = (event: MessageEvent) => {
        if (portRef.current !== port1) {
          return;
        }
        if (event.source != null && event.source !== iframeRef.current?.contentWindow) {
          return;
        }
        handleVerifiedPayload(event.data);
      };
      port1.start?.();
      contentWin.postMessage(initMessage, "*", [channel.port2]);
    } else {
      contentWin.postMessage(initMessage, "*");
    }

    flushPendingOps(latestPendingOpsRef.current);
  }, [closePort, flushPendingOps, handleVerifiedPayload, snapshot.sessionNonce, windowId]);

  return (
    <iframe
      ref={iframeRef}
      data-testid={`sandbox-surface-${windowId}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow=""
      srcDoc={snapshot.srcDoc}
      onLoad={handleLoad}
      style={{
        width: "100%",
        height: "100%",
        border: "none",
        display: "block",
        background: "#ffffff",
        pointerEvents: isDragging ? "none" : "auto",
      }}
    />
  );
}
