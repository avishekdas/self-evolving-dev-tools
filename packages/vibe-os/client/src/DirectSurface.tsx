import { useEffect, useRef } from "react";
import type { UiEvent } from "@self-evolving/vibe-os-shared";
import { applyDiffOps, collectFormState } from "./apply-diff-ops.js";
import type { AppSurfaceProps } from "./types.js";

export interface DirectSurfaceProps extends AppSurfaceProps {
  /** Phase A demo gate. Defaults to true in Phase A; set false to block direct innerHTML rendering. */
  allowDirectDemoSurface?: boolean;
  /** Optional HTML sanitizer invoked before innerHTML / diff insertion. */
  sanitizeHtml?: (html: string) => string;
}

const IGNORED_CLICK_INPUT_TYPES = new Set(["text", "search", "email", "number"]);

function isIgnoredClickTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target instanceof HTMLTextAreaElement) {
    return true;
  }
  if (target instanceof HTMLInputElement) {
    const inputType = (target.type || "text").toLowerCase();
    return IGNORED_CLICK_INPUT_TYPES.has(inputType);
  }
  return false;
}

function findNearestElementWithId(
  target: EventTarget | null,
  boundary: HTMLElement
): HTMLElement | null {
  let node: Element | null = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.id) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function extractControlValue(el: HTMLElement): { value?: string; checked?: boolean } {
  if (el instanceof HTMLInputElement) {
    const type = el.type.toLowerCase();
    if (type === "checkbox" || type === "radio") {
      return { value: el.value, checked: el.checked };
    }
    return { value: el.value };
  }
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    return { value: el.value };
  }
  return {};
}

/**
 * Phase A AppSurface that renders server-generated HTML directly inside a container div,
 * applies incremental DiffOps while dropping stale targetDomVersion batches (FE-2),
 * and bridges DOM interactions back to the server with live formState snapshots.
 */
export function DirectSurface({
  windowId,
  html,
  domVersion,
  pendingOps,
  onAppliedOps,
  onUiEvent,
  onFocus,
  isDragging = false,
  allowDirectDemoSurface = true,
  sanitizeHtml,
}: DirectSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const appliedDomVersionRef = useRef<number>(domVersion);
  const lastHtmlRef = useRef<string | null>(null);

  const onUiEventRef = useRef(onUiEvent);
  onUiEventRef.current = onUiEvent;

  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;

  const onAppliedOpsRef = useRef(onAppliedOps);
  onAppliedOpsRef.current = onAppliedOps;

  const sanitizeRef = useRef(sanitizeHtml);
  sanitizeRef.current = sanitizeHtml;

  // 1. Sync full HTML snapshot when `html` changes (or on mount)
  useEffect(() => {
    if (!allowDirectDemoSurface) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    if (lastHtmlRef.current !== html) {
      const sanitize = sanitizeRef.current;
      container.innerHTML = sanitize ? sanitize(html) : html;
      lastHtmlRef.current = html;
      appliedDomVersionRef.current = domVersion;
    }
  }, [allowDirectDemoSurface, html, domVersion]);

  // 2. Apply pending DiffOps with targetDomVersion > appliedDomVersionRef (drop stale diffs per FE-2)
  useEffect(() => {
    if (!allowDirectDemoSurface || pendingOps.length === 0) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const freshBatches = pendingOps
      .filter((batch) => batch.targetDomVersion > appliedDomVersionRef.current)
      .sort((a, b) => a.targetDomVersion - b.targetDomVersion);

    if (freshBatches.length === 0) {
      return;
    }

    let maxVersion = appliedDomVersionRef.current;
    for (const batch of freshBatches) {
      applyDiffOps(container, batch.ops, {
        sanitizeHtml: sanitizeRef.current,
        enforceSafeAttrs: true,
      });
      if (batch.targetDomVersion > maxVersion) {
        maxVersion = batch.targetDomVersion;
      }
    }

    appliedDomVersionRef.current = maxVersion;
    onAppliedOpsRef.current?.(maxVersion);
  }, [allowDirectDemoSurface, pendingOps, html]);

  // 3. Smart Event Bridge (FE-2)
  useEffect(() => {
    if (!allowDirectDemoSurface) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const emitEvent = (
      eventType: UiEvent["eventType"],
      target: EventTarget | null
    ): void => {
      const idEl = findNearestElementWithId(target, container);
      if (!idEl) {
        return;
      }
      const { value, checked } = extractControlValue(idEl);
      const event: UiEvent = {
        windowId,
        eventType,
        targetId: idEl.id,
        targetTag: idEl.tagName.toLowerCase(),
        ...(value !== undefined ? { value } : {}),
        ...(checked !== undefined ? { checked } : {}),
        baseDomVersion: appliedDomVersionRef.current,
        formState: collectFormState(container),
      };
      onUiEventRef.current(event);
    };

    const handleClick = (e: MouseEvent): void => {
      // Prevent <a href> navigation so links never wipe the desktop
      if (e.target instanceof Element && e.target.closest("a[href]")) {
        e.preventDefault();
      }
      // Ignore clicks on text/search/email/number inputs and textareas so focusing never spams LLM turns
      if (isIgnoredClickTarget(e.target)) {
        return;
      }
      emitEvent("click", e.target);
    };

    const handleSubmit = (e: Event): void => {
      e.preventDefault();
      emitEvent("submit", e.target);
    };

    const handleChange = (e: Event): void => {
      emitEvent("change", e.target);
    };

    container.addEventListener("click", handleClick);
    container.addEventListener("submit", handleSubmit);
    container.addEventListener("change", handleChange);

    return () => {
      container.removeEventListener("click", handleClick);
      container.removeEventListener("submit", handleSubmit);
      container.removeEventListener("change", handleChange);
    };
  }, [allowDirectDemoSurface, windowId]);

  if (!allowDirectDemoSurface) {
    return (
      <div
        data-testid="direct-surface-disabled"
        style={{
          padding: 16,
          fontSize: 13,
          color: "#444",
          background: "#f4f4f4",
          height: "100%",
        }}
      >
        DirectSurface is disabled (allowDirectDemoSurface=false). Use SandboxFrame in Phase B.
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-testid={`direct-surface-${windowId}`}
      onPointerDown={() => onFocusRef.current?.()}
      style={{
        width: "100%",
        height: "100%",
        overflow: "auto",
        background: "#ffffff",
        color: "#111111",
        boxSizing: "border-box",
        pointerEvents: isDragging ? "none" : "auto",
      }}
    />
  );
}
