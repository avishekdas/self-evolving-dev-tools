import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  calculateDate,
  evaluateMathExpression,
  queryRecords,
  type CatalogApp,
  type DateCalcArgs,
  type FilePickerRpcRequest,
  type FilePickerRpcResponse,
  type PinBinding,
  type PinnedAppTemplate,
  type QueryRecordsArgs,
  type UiEvent,
  type VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { DirectSurface } from "./DirectSurface.js";
import { SandboxSurface } from "./SandboxSurface.js";
import { sanitizeHtml as defaultSanitizeHtml } from "./sanitizer.js";
import {
  TemplatePinStore,
  executePinnedEvent,
  type PinToolExecutor,
} from "./TemplatePinStore.js";
import { WindowFrame, clampWindowPosition } from "./WindowFrame.js";
import type {
  AppSurfaceProps,
  DefaultDesktopApp,
  DesktopTransport,
  FilePickerModalSlotProps,
  VibeWindowState,
} from "./types.js";

export const DEFAULT_DESKTOP_APPS: readonly DefaultDesktopApp[] = [
  {
    id: "calculator",
    name: "Calculator",
    icon: "🧮",
    description: "Classic Windows XP desktop calculator with arithmetic and memory keys",
    category: "Accessories",
  },
  {
    id: "notepad",
    name: "Notepad",
    icon: "📝",
    description: "Plain text editor with OS Open/Save file picker support",
    category: "Accessories",
  },
  {
    id: "todo-pro",
    name: "To-Do Pro",
    icon: "✅",
    description: "Task manager with priorities, completion checkboxes, and filters",
    category: "Productivity",
  },
  {
    id: "app-catalog",
    name: "App Catalog",
    icon: "✨",
    description: "Search and launch infinite AI-generated desktop applications",
    category: "System",
  },
];

export type DesktopSurfaceMode = "sandbox" | "direct";

export interface DesktopHandle {
  handleServerMessage: (message: VibeServerMessage) => void;
  openApp: (
    app: Pick<CatalogApp, "name" | "icon"> & { description?: string; initialPrompt?: string }
  ) => string;
  pinWindow: (windowId: string, bindings?: PinBinding[]) => Promise<void>;
}

export interface DesktopProps {
  transport: DesktopTransport;
  defaultApps?: readonly DefaultDesktopApp[];
  initialWindows?: readonly VibeWindowState[];
  /** Surface rendering mode. Defaults to Phase B strict "sandbox" mode. */
  surfaceMode?: DesktopSurfaceMode;
  /** Explicit Phase A demo gate required alongside surfaceMode="direct". */
  allowDirectDemoSurface?: boolean;
  sanitizeHtml?: (html: string) => string;
  templatePinStore?: TemplatePinStore;
  executePinnedTool?: PinToolExecutor;
  resolvePinBindings?: (win: VibeWindowState) => PinBinding[];
  subscribeServerMessages?: (handler: (message: VibeServerMessage) => void) => () => void;
  renderFilePickerModal?: (props: FilePickerModalSlotProps) => ReactNode;
  renderAppSurface?: (props: AppSurfaceProps) => ReactNode;
}

const DEFAULT_WIN_WIDTH = 480;
const DEFAULT_WIN_HEIGHT = 400;

function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * Default deterministic host tool executor for pinned apps (0 LLM calls, <5ms).
 */
export function executeDefaultPinnedTool(
  tool: string,
  args: Record<string, unknown>
): unknown {
  switch (tool) {
    case "math_eval": {
      const expr = typeof args.expression === "string" ? args.expression : "";
      const value = evaluateMathExpression(expr);
      return { ok: true, expression: expr, value };
    }
    case "date_calc": {
      return calculateDate(args as unknown as DateCalcArgs);
    }
    case "query_records": {
      return {
        ok: true,
        ...queryRecords(args as unknown as QueryRecordsArgs),
      };
    }
    default:
      throw new Error(`Unsupported deterministic pinned tool "${tool}"`);
  }
}

function inferPinBindingsFromHtml(html: string): PinBinding[] {
  if (!html || typeof DOMParser !== "function") {
    return [];
  }

  const doc = new DOMParser().parseFromString(html, "text/html");
  const inferred: PinBinding[] = [];

  // 1. Declarative data-pin-* attributes
  const tagged = doc.querySelectorAll("[data-pin-tool][id]");
  for (const el of tagged) {
    const tool = el.getAttribute("data-pin-tool")?.trim();
    const targetSelector = el.getAttribute("data-pin-target")?.trim();
    if (!tool || !targetSelector || !el.id) {
      continue;
    }
    const rawEvent = el.getAttribute("data-pin-event")?.trim();
    const event: PinBinding["event"] =
      rawEvent === "submit" || rawEvent === "change" ? rawEvent : "click";

    let argSelectors: Record<string, string> = {};
    const rawArgs = el.getAttribute("data-pin-args");
    if (rawArgs) {
      try {
        const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v.trim().length > 0) {
            argSelectors[k] = v.trim();
          }
        }
      } catch {
        argSelectors = {};
      }
    }

    inferred.push({
      event,
      selector: `#${el.id}`,
      tool,
      argSelectors,
      targetSelector,
    });
  }

  if (inferred.length > 0) {
    return inferred;
  }

  // 2. Classic Calculator pattern (#btn-eq + input + display)
  const eqBtn = doc.querySelector("#btn-eq");
  const inputEl = doc.querySelector("#calc-input, #expression");
  const displayEl = doc.querySelector("#calc-display, #display");
  if (eqBtn?.id && inputEl?.id && displayEl?.id) {
    inferred.push({
      event: "click",
      selector: `#${eqBtn.id}`,
      tool: "math_eval",
      argSelectors: { expression: `#${inputEl.id}` },
      targetSelector: `#${displayEl.id}`,
    });
  }

  return inferred;
}

export const Desktop = forwardRef<DesktopHandle, DesktopProps>(function Desktop(
  {
    transport,
    defaultApps = DEFAULT_DESKTOP_APPS,
    initialWindows = [],
    surfaceMode = "sandbox",
    allowDirectDemoSurface = true,
    sanitizeHtml = defaultSanitizeHtml,
    templatePinStore,
    executePinnedTool = executeDefaultPinnedTool,
    resolvePinBindings,
    subscribeServerMessages,
    renderFilePickerModal,
    renderAppSurface,
  },
  ref
) {
  const [windows, setWindows] = useState<VibeWindowState[]>(() => [...initialWindows]);
  const [startMenuOpen, setStartMenuOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogSearching, setCatalogSearching] = useState(false);
  const [catalogResults, setCatalogResults] = useState<CatalogApp[]>([]);
  const [activeFilePicker, setActiveFilePicker] = useState<FilePickerRpcRequest | null>(null);
  const [clockText, setClockText] = useState(() => formatClock(new Date()));
  const [pinnedAppNames, setPinnedAppNames] = useState<Set<string>>(() => new Set());

  const windowsRef = useRef<VibeWindowState[]>(windows);
  windowsRef.current = windows;

  const pinnedAppNamesRef = useRef<Set<string>>(pinnedAppNames);
  pinnedAppNamesRef.current = pinnedAppNames;

  const pinnedCacheRef = useRef<Map<string, PinnedAppTemplate>>(new Map());
  const nextWindowSeqRef = useRef(1);
  const nextCatalogReqSeqRef = useRef(1);
  const zIndexCounterRef = useRef(
    initialWindows.reduce((max, w) => Math.max(max, w.zIndex), 10)
  );
  const catalogInputRef = useRef<HTMLInputElement | null>(null);

  const ownedPinStore = useMemo(() => {
    if (templatePinStore) {
      return null;
    }
    return new TemplatePinStore({ sanitize: sanitizeHtml });
  }, [templatePinStore, sanitizeHtml]);

  const pinStore = templatePinStore ?? ownedPinStore!;

  useEffect(() => {
    return () => {
      ownedPinStore?.close();
    };
  }, [ownedPinStore]);

  // Pre-warm pinned template cache from IndexedDB/fallback store (re-sanitized on load)
  useEffect(() => {
    let cancelled = false;
    void pinStore.listPinnedApps().then(
      (templates) => {
        if (cancelled) return;
        const nextMap = new Map<string, PinnedAppTemplate>();
        const nextNames = new Set<string>();
        for (const tpl of templates) {
          nextMap.set(tpl.appName, {
            ...tpl,
            htmlSnapshot: sanitizeHtml(tpl.htmlSnapshot),
          });
          nextNames.add(tpl.appName);
        }
        pinnedCacheRef.current = nextMap;
        const prevNames = pinnedAppNamesRef.current;
        if (
          prevNames.size === nextNames.size &&
          Array.from(nextNames).every((name) => prevNames.has(name))
        ) {
          return;
        }
        setPinnedAppNames(nextNames);
      },
      () => {
        // Ignore store warm-up errors in restricted contexts
      }
    );

    return () => {
      cancelled = true;
    };
  }, [pinStore, sanitizeHtml]);

  useEffect(() => {
    const timer = setInterval(() => {
      setClockText(formatClock(new Date()));
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  const topVisibleWindowId = useMemo(() => {
    let topId: string | null = null;
    let topZ = -1;
    for (const w of windows) {
      if (!w.minimized && w.zIndex > topZ) {
        topZ = w.zIndex;
        topId = w.windowId;
      }
    }
    return topId;
  }, [windows]);

  const openApp = useCallback(
    (
      app: Pick<CatalogApp, "name" | "icon"> & {
        description?: string;
        initialPrompt?: string;
      }
    ): string => {
      const seq = nextWindowSeqRef.current;
      nextWindowSeqRef.current += 1;
      const windowId = `win-${seq}`;
      zIndexCounterRef.current += 1;
      const zIndex = zIndexCounterRef.current;

      const vw = typeof globalThis.window !== "undefined" ? globalThis.window.innerWidth : 1280;
      const vh = typeof globalThis.window !== "undefined" ? globalThis.window.innerHeight : 800;
      const rawX = 110 + ((seq - 1) % 6) * 32;
      const rawY = 48 + ((seq - 1) % 6) * 28;
      const pos = clampWindowPosition(rawX, rawY, DEFAULT_WIN_WIDTH, DEFAULT_WIN_HEIGHT, vw, vh);

      const cachedPin = pinnedCacheRef.current.get(app.name);
      if (cachedPin) {
        const cleanSnapshot = sanitizeHtml(cachedPin.htmlSnapshot);
        const nextWindow: VibeWindowState = {
          windowId,
          appName: app.name,
          icon: cachedPin.icon ?? app.icon,
          html: cleanSnapshot,
          domVersion: 1,
          pendingOps: [],
          busy: false,
          minimized: false,
          zIndex,
          x: pos.x,
          y: pos.y,
          width: DEFAULT_WIN_WIDTH,
          height: DEFAULT_WIN_HEIGHT,
          pinned: true,
          pinBindings: cachedPin.bindings,
          serverBacked: false,
        };

        setWindows((prev) => [...prev, nextWindow]);
        setStartMenuOpen(false);

        // Refresh asynchronously from TemplatePinStore (re-sanitized on load) without calling LLM
        void pinStore.getPinnedApp(app.name).then(
          (fresh) => {
            if (!fresh) return;
            const resanitized = sanitizeHtml(fresh.htmlSnapshot);
            pinnedCacheRef.current.set(app.name, {
              ...fresh,
              htmlSnapshot: resanitized,
            });
            if (resanitized === cleanSnapshot) {
              return;
            }
            setWindows((prev) =>
              prev.map((w) =>
                w.windowId === windowId && w.pinned && !w.serverBacked && w.domVersion === 1
                  ? {
                      ...w,
                      html: resanitized,
                      pinBindings: fresh.bindings,
                    }
                  : w
              )
            );
          },
          () => {
            // Keep cached snapshot
          }
        );

        return windowId;
      }

      const nextWindow: VibeWindowState = {
        windowId,
        appName: app.name,
        icon: app.icon,
        html: "",
        domVersion: 0,
        pendingOps: [],
        busy: true,
        minimized: false,
        zIndex,
        x: pos.x,
        y: pos.y,
        width: DEFAULT_WIN_WIDTH,
        height: DEFAULT_WIN_HEIGHT,
        pinned: false,
        serverBacked: true,
      };

      setWindows((prev) => [...prev, nextWindow]);
      setStartMenuOpen(false);

      transport.openWindow({
        windowId,
        appName: app.name,
        ...(app.description ? { appDescription: app.description } : {}),
        ...(app.initialPrompt ? { initialPrompt: app.initialPrompt } : {}),
      });

      return windowId;
    },
    [pinStore, sanitizeHtml, transport]
  );

  const pinWindow = useCallback(
    async (windowId: string, explicitBindings?: PinBinding[]): Promise<void> => {
      const targetWin = windowsRef.current.find((w) => w.windowId === windowId);
      if (!targetWin) {
        return;
      }

      const bindings =
        explicitBindings ??
        (targetWin.pinBindings && targetWin.pinBindings.length > 0
          ? targetWin.pinBindings
          : resolvePinBindings?.(targetWin) ?? inferPinBindingsFromHtml(targetWin.html));

      const cleanSnapshot = sanitizeHtml(targetWin.html);
      const saved = await pinStore.pinApp({
        appName: targetWin.appName,
        icon: targetWin.icon,
        htmlSnapshot: cleanSnapshot,
        bindings,
      });

      pinnedCacheRef.current.set(saved.appName, saved);
      setPinnedAppNames((prev) => {
        const next = new Set(prev);
        next.add(saved.appName);
        return next;
      });

      setWindows((prev) =>
        prev.map((w) =>
          w.windowId === windowId
            ? {
                ...w,
                pinned: true,
                pinBindings: saved.bindings,
              }
            : w
        )
      );
    },
    [pinStore, resolvePinBindings, sanitizeHtml]
  );

  const launchDesktopApp = useCallback(
    (app: DefaultDesktopApp) => {
      if (app.id === "app-catalog") {
        setCatalogOpen(true);
        setStartMenuOpen(false);
        setTimeout(() => catalogInputRef.current?.focus(), 0);
        return;
      }
      openApp(app);
    },
    [openApp]
  );

  const focusWindow = useCallback((windowId: string) => {
    zIndexCounterRef.current += 1;
    const nextZ = zIndexCounterRef.current;
    setWindows((prev) =>
      prev.map((w) =>
        w.windowId === windowId ? { ...w, minimized: false, zIndex: nextZ } : w
      )
    );
  }, []);

  const minimizeWindow = useCallback((windowId: string) => {
    setWindows((prev) =>
      prev.map((w) => (w.windowId === windowId ? { ...w, minimized: true } : w))
    );
  }, []);

  const toggleTaskbarWindow = useCallback(
    (windowId: string) => {
      setWindows((prev) => {
        const target = prev.find((w) => w.windowId === windowId);
        if (!target) return prev;

        const isCurrentlyTop = !target.minimized && windowId === topVisibleWindowId;
        if (isCurrentlyTop) {
          return prev.map((w) =>
            w.windowId === windowId ? { ...w, minimized: true } : w
          );
        }

        zIndexCounterRef.current += 1;
        const nextZ = zIndexCounterRef.current;
        return prev.map((w) =>
          w.windowId === windowId ? { ...w, minimized: false, zIndex: nextZ } : w
        );
      });
    },
    [topVisibleWindowId]
  );

  const closeWindow = useCallback(
    (windowId: string) => {
      const closingWin = windowsRef.current.find((w) => w.windowId === windowId);
      setWindows((prev) => prev.filter((w) => w.windowId !== windowId));
      if (!closingWin || closingWin.serverBacked !== false) {
        transport.closeWindow(windowId);
      }
    },
    [transport]
  );

  const moveWindow = useCallback((windowId: string, x: number, y: number) => {
    setWindows((prev) =>
      prev.map((w) => (w.windowId === windowId ? { ...w, x, y } : w))
    );
  }, []);

  const resizeWindow = useCallback((windowId: string, width: number, height: number) => {
    setWindows((prev) =>
      prev.map((w) => (w.windowId === windowId ? { ...w, width, height } : w))
    );
  }, []);

  const handleAppliedOps = useCallback((windowId: string, upToDomVersion: number) => {
    setWindows((prev) =>
      prev.map((w) => {
        if (w.windowId !== windowId) return w;
        return {
          ...w,
          domVersion: Math.max(w.domVersion, upToDomVersion),
          pendingOps: w.pendingOps.filter((b) => b.targetDomVersion > upToDomVersion),
        };
      })
    );
  }, []);

  const handleUiEvent = useCallback(
    (event: UiEvent) => {
      const targetWin = windowsRef.current.find((w) => w.windowId === event.windowId);
      if (targetWin?.pinned) {
        const cached = pinnedCacheRef.current.get(targetWin.appName);
        const template: PinnedAppTemplate = cached ?? {
          appName: targetWin.appName,
          icon: targetWin.icon,
          htmlSnapshot: targetWin.html,
          bindings: targetWin.pinBindings ?? [],
          pinnedAt: new Date().toISOString(),
        };

        void executePinnedEvent({
          template,
          event,
          executeTool: executePinnedTool,
        }).then(
          (result) => {
            if (result.matched) {
              setWindows((prev) =>
                prev.map((w) => {
                  if (w.windowId !== event.windowId) return w;
                  const maxQueued = w.pendingOps.reduce(
                    (max, batch) => Math.max(max, batch.targetDomVersion),
                    w.domVersion
                  );
                  const nextVersion = maxQueued + 1;
                  return {
                    ...w,
                    pendingOps: [
                      ...w.pendingOps,
                      { targetDomVersion: nextVersion, ops: result.ops },
                    ],
                  };
                })
              );
              return;
            }

            // Unmatched event on pinned window falls back gracefully to the LLM session
            if (!targetWin.serverBacked) {
              setWindows((prev) =>
                prev.map((w) =>
                  w.windowId === targetWin.windowId ? { ...w, serverBacked: true } : w
                )
              );
              transport.openWindow({
                windowId: targetWin.windowId,
                appName: targetWin.appName,
                initialPrompt: `Resume interactive session for pinned app "${targetWin.appName}" with current HTML:\n${targetWin.html}`,
              });
            }
            transport.sendUiEvent(event);
          },
          () => {
            // Tool execution error falls back to LLM session
            transport.sendUiEvent(event);
          }
        );
        return;
      }

      transport.sendUiEvent(event);
    },
    [executePinnedTool, transport]
  );

  const handleServerMessage = useCallback((message: VibeServerMessage) => {
    switch (message.type) {
      case "window_init": {
        setWindows((prev) => {
          const exists = prev.some((w) => w.windowId === message.windowId);
          if (exists) {
            return prev.map((w) =>
              w.windowId === message.windowId
                ? {
                    ...w,
                    appName: message.appName,
                    html: message.html,
                    domVersion: message.domVersion,
                    pendingOps: [],
                    busy: false,
                    error: undefined,
                    serverBacked: true,
                  }
                : w
            );
          }
          zIndexCounterRef.current += 1;
          return [
            ...prev,
            {
              windowId: message.windowId,
              appName: message.appName,
              icon: "🪟",
              html: message.html,
              domVersion: message.domVersion,
              pendingOps: [],
              busy: false,
              minimized: false,
              zIndex: zIndexCounterRef.current,
              x: 120,
              y: 56,
              width: DEFAULT_WIN_WIDTH,
              height: DEFAULT_WIN_HEIGHT,
              serverBacked: true,
            },
          ];
        });
        break;
      }
      case "window_diff": {
        setWindows((prev) =>
          prev.map((w) =>
            w.windowId === message.windowId
              ? {
                  ...w,
                  pendingOps: [
                    ...w.pendingOps,
                    { targetDomVersion: message.targetDomVersion, ops: message.ops },
                  ],
                }
              : w
          )
        );
        break;
      }
      case "window_busy": {
        setWindows((prev) =>
          prev.map((w) =>
            w.windowId === message.windowId ? { ...w, busy: message.busy } : w
          )
        );
        break;
      }
      case "window_error": {
        setWindows((prev) =>
          prev.map((w) =>
            w.windowId === message.windowId
              ? { ...w, busy: false, error: message.message }
              : w
          )
        );
        break;
      }
      case "file_picker_request": {
        setActiveFilePicker(message.rpc);
        break;
      }
      case "catalog_results": {
        setCatalogResults(message.apps);
        setCatalogSearching(false);
        setCatalogOpen(true);
        break;
      }
      case "pong": {
        break;
      }
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      handleServerMessage,
      openApp,
      pinWindow,
    }),
    [handleServerMessage, openApp, pinWindow]
  );

  useEffect(() => {
    if (!subscribeServerMessages) {
      return;
    }
    return subscribeServerMessages(handleServerMessage);
  }, [subscribeServerMessages, handleServerMessage]);

  const handleCatalogSearchSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = catalogQuery.trim();
    if (!trimmed) return;
    const reqSeq = nextCatalogReqSeqRef.current;
    nextCatalogReqSeqRef.current += 1;
    const requestId = `cat-${reqSeq}`;
    setCatalogSearching(true);
    setCatalogOpen(true);
    transport.searchCatalog(requestId, trimmed);
  };

  const handleFilePickerRespond = useCallback(
    (response: FilePickerRpcResponse) => {
      transport.sendFilePickerResponse(response);
      setActiveFilePicker(null);
    },
    [transport]
  );

  return (
    <div
      data-testid="vibe-os-desktop"
      onPointerDown={(e) => {
        if (
          startMenuOpen &&
          e.target instanceof Element &&
          !e.target.closest('[data-testid="start-menu"]') &&
          !e.target.closest('[data-testid="start-button"]')
        ) {
          setStartMenuOpen(false);
        }
      }}
      style={{
        position: "relative",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
        // Windows XP Bliss-inspired sky-to-meadow backdrop
        background:
          "radial-gradient(ellipse 140% 55% at 50% 105%, #3d8b22 0%, #58aa2c 42%, transparent 43%), linear-gradient(180deg, #1b6bd6 0%, #4b9cf5 42%, #9ad0ff 68%, #5aa72e 69%, #2f7518 100%)",
        fontFamily: '"Tahoma", "Segoe UI", system-ui, sans-serif',
        userSelect: "none",
      }}
    >
      {/* Desktop Icons Column */}
      <div
        data-testid="desktop-icons"
        style={{
          position: "absolute",
          top: 16,
          left: 16,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          zIndex: 1,
        }}
      >
        {defaultApps.map((app) => {
          const isPinnedApp = pinnedAppNames.has(app.name);
          return (
            <button
              key={app.id}
              type="button"
              data-testid={`desktop-icon-${app.id}`}
              data-pinned={isPinnedApp ? "true" : "false"}
              title={
                isPinnedApp
                  ? `${app.description} (Pinned for instant 0-LLM open)`
                  : app.description
              }
              onClick={() => launchDesktopApp(app)}
              style={{
                width: 82,
                padding: "6px 4px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 4,
                background: "transparent",
                border: "1px solid transparent",
                borderRadius: 4,
                color: "#ffffff",
                cursor: "pointer",
                textShadow: "1px 1px 2px rgba(0, 0, 0, 0.85)",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              <span aria-hidden="true" style={{ fontSize: 30, lineHeight: 1 }}>
                {app.icon}
              </span>
              <span>
                {app.name}
                {isPinnedApp ? " 📌" : ""}
              </span>
            </button>
          );
        })}
      </div>

      {/* Infinite App Catalog Search Widget (Top-Right) */}
      <div
        data-testid="catalog-panel"
        style={{
          position: "absolute",
          top: 14,
          right: 16,
          width: 310,
          zIndex: 5,
          background: "rgba(236, 233, 216, 0.96)",
          border: "2px solid #0054e3",
          borderRadius: 6,
          boxShadow: "0 6px 20px rgba(0, 20, 70, 0.35)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "5px 10px",
            background: "linear-gradient(180deg, #0997ff 0%, #0053ee 100%)",
            color: "#ffffff",
            fontSize: 12,
            fontWeight: 700,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>✨ Infinite App Catalog</span>
          {catalogResults.length > 0 && (
            <button
              type="button"
              onClick={() => setCatalogOpen((prev) => !prev)}
              style={{
                background: "transparent",
                border: "none",
                color: "#ffffff",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {catalogOpen ? "Hide" : `Show (${catalogResults.length})`}
            </button>
          )}
        </div>
        <form
          data-testid="catalog-search-form"
          onSubmit={handleCatalogSearchSubmit}
          style={{ display: "flex", gap: 6, padding: 8 }}
        >
          <input
            ref={catalogInputRef}
            data-testid="catalog-search-input"
            type="text"
            value={catalogQuery}
            onChange={(e) => setCatalogQuery(e.target.value)}
            placeholder="Search or invent any app..."
            style={{
              flex: 1,
              padding: "5px 8px",
              borderRadius: 3,
              border: "1px solid #7f9db9",
              fontSize: 12,
              background: "#ffffff",
              color: "#111111",
            }}
          />
          <button
            type="submit"
            data-testid="catalog-search-submit"
            style={{
              padding: "5px 10px",
              borderRadius: 3,
              border: "1px solid #003c74",
              background: "linear-gradient(180deg, #f3f7ff 0%, #c8dcf8 100%)",
              color: "#003c74",
              fontWeight: 700,
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            Go
          </button>
        </form>

        {catalogOpen && (catalogSearching || catalogResults.length > 0) && (
          <div
            data-testid="catalog-results"
            style={{
              borderTop: "1px solid #aca899",
              maxHeight: 240,
              overflowY: "auto",
              padding: 6,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {catalogSearching && (
              <div style={{ fontSize: 12, color: "#333", padding: 6 }}>
                ⏳ Searching Infinite App Catalog...
              </div>
            )}
            {catalogResults.map((app) => (
              <button
                key={app.id}
                type="button"
                data-testid={`catalog-app-${app.id}`}
                onClick={() => openApp(app)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  textAlign: "left",
                  padding: "6px 8px",
                  borderRadius: 4,
                  border: "1px solid #c5c2b2",
                  background: "#ffffff",
                  cursor: "pointer",
                }}
              >
                <span aria-hidden="true" style={{ fontSize: 20 }}>
                  {app.icon}
                </span>
                <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "#0b2e75" }}>
                    {app.name}
                  </span>
                  <span style={{ fontSize: 11, color: "#555" }}>{app.description}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Open Windows */}
      {windows.map((win) => (
        <WindowFrame
          key={win.windowId}
          window={win}
          active={!win.minimized && win.windowId === topVisibleWindowId}
          pinned={Boolean(win.pinned)}
          onFocus={() => focusWindow(win.windowId)}
          onMinimize={() => minimizeWindow(win.windowId)}
          onClose={() => closeWindow(win.windowId)}
          onPin={() => {
            void pinWindow(win.windowId);
          }}
          onMove={(x, y) => moveWindow(win.windowId, x, y)}
          onResize={(width, height) => resizeWindow(win.windowId, width, height)}
        >
          {({ isDragging }) => {
            const surfaceProps: AppSurfaceProps = {
              windowId: win.windowId,
              html: win.html,
              domVersion: win.domVersion,
              pendingOps: win.pendingOps,
              onAppliedOps: (upToVersion) => handleAppliedOps(win.windowId, upToVersion),
              onUiEvent: handleUiEvent,
              onFocus: () => focusWindow(win.windowId),
              isDragging,
            };

            if (renderAppSurface) {
              return renderAppSurface(surfaceProps);
            }

            if (surfaceMode === "direct" && allowDirectDemoSurface) {
              return (
                <DirectSurface
                  {...surfaceProps}
                  allowDirectDemoSurface={allowDirectDemoSurface}
                  sanitizeHtml={sanitizeHtml}
                />
              );
            }

            return <SandboxSurface {...surfaceProps} />;
          }}
        </WindowFrame>
      ))}

      {/* Start Menu */}
      {startMenuOpen && (
        <div
          data-testid="start-menu"
          style={{
            position: "absolute",
            left: 0,
            bottom: 40,
            width: 260,
            zIndex: 9999,
            borderRadius: "8px 8px 0 0",
            border: "2px solid #0054e3",
            background: "#ffffff",
            boxShadow: "4px -4px 18px rgba(0, 0, 0, 0.35)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "10px 12px",
              background: "linear-gradient(180deg, #1b65d9 0%, #3d8ef5 100%)",
              color: "#ffffff",
              fontWeight: 700,
              fontSize: 14,
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span aria-hidden="true">🖥️</span>
            <span>VibeOS XP</span>
          </div>
          <div style={{ padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
            {defaultApps.map((app) => (
              <button
                key={app.id}
                type="button"
                data-testid={`start-menu-app-${app.id}`}
                onClick={() => launchDesktopApp(app)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "7px 10px",
                  border: "none",
                  borderRadius: 4,
                  background: "transparent",
                  cursor: "pointer",
                  textAlign: "left",
                  fontSize: 13,
                  fontWeight: 600,
                  color: "#111827",
                }}
              >
                <span aria-hidden="true" style={{ fontSize: 18 }}>
                  {app.icon}
                </span>
                <span>{app.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* OS File Picker Modal Slot */}
      {activeFilePicker && renderFilePickerModal && (
        <div
          data-testid="file-picker-modal-slot"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10_000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(0, 0, 0, 0.35)",
          }}
        >
          {renderFilePickerModal({
            request: activeFilePicker,
            onRespond: handleFilePickerRespond,
          })}
        </div>
      )}

      {/* Bottom Windows XP Luna Taskbar */}
      <div
        data-testid="xp-taskbar"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 40,
          zIndex: 9998,
          background:
            "linear-gradient(180deg, #245edb 0%, #3f8cf3 9%, #245edb 18%, #1941a5 92%, #1941a5 100%)",
          borderTop: "1px solid #5aa0ff",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingRight: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, height: "100%", flex: 1, overflow: "hidden" }}>
          <button
            type="button"
            data-testid="start-button"
            onClick={() => setStartMenuOpen((prev) => !prev)}
            style={{
              height: "100%",
              padding: "0 18px 0 14px",
              borderRadius: "0 12px 12px 0",
              border: "none",
              background:
                "linear-gradient(180deg, #3c9d3c 0%, #2d8a2d 45%, #1e6e1e 100%)",
              color: "#ffffff",
              fontWeight: 700,
              fontStyle: "italic",
              fontSize: 15,
              letterSpacing: "0.02em",
              textShadow: "1px 1px 2px rgba(0, 0, 0, 0.55)",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: 6,
              boxShadow: "inset 0 1px 0 rgba(255,255,255,0.45)",
            }}
          >
            <span aria-hidden="true">🪟</span>
            <span>start</span>
          </button>

          <div
            data-testid="taskbar-windows"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              overflowX: "auto",
              padding: "0 4px",
            }}
          >
            {windows.map((win) => {
              const isActive = !win.minimized && win.windowId === topVisibleWindowId;
              return (
                <button
                  key={win.windowId}
                  type="button"
                  data-testid={`taskbar-window-${win.windowId}`}
                  onClick={() => toggleTaskbarWindow(win.windowId)}
                  style={{
                    height: 28,
                    maxWidth: 170,
                    padding: "0 10px",
                    borderRadius: 3,
                    border: isActive ? "1px solid #0b2468" : "1px solid #2b66d4",
                    background: isActive
                      ? "linear-gradient(180deg, #1b4bb8 0%, #153c96 100%)"
                      : "linear-gradient(180deg, #4a89f3 0%, #2a65d4 100%)",
                    color: "#ffffff",
                    fontSize: 12,
                    fontWeight: isActive ? 700 : 500,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  <span aria-hidden="true">{win.icon}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {win.appName}
                  </span>
                  {win.busy && <span aria-label="Working">⏳</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* System Tray Clock */}
        <div
          data-testid="taskbar-clock"
          style={{
            height: "100%",
            padding: "0 12px",
            display: "flex",
            alignItems: "center",
            background: "linear-gradient(180deg, #1290e8 0%, #0d72c8 100%)",
            borderLeft: "1px solid #59b4ff",
            color: "#ffffff",
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {clockText}
        </div>
      </div>
    </div>
  );
});
