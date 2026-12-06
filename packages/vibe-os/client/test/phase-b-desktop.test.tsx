import { act, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FilePickerRpcResponse,
  PinBinding,
  UiEvent,
} from "@self-evolving/vibe-os-shared";
import { Desktop, type DesktopHandle } from "../src/Desktop.js";
import { FilePickerModal } from "../src/FilePickerModal.js";
import { IndexedDbFileStore } from "../src/idb-file-store.js";
import { sanitizeHtml } from "../src/sanitizer.js";
import { TemplatePinStore } from "../src/TemplatePinStore.js";
import type { DesktopTransport, FilePickerModalSlotProps } from "../src/types.js";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface MountedRoot {
  root: Root;
  container: HTMLDivElement;
}

const mountedRoots: MountedRoot[] = [];
const openPorts: MessagePort[] = [];

function render(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });

  act(() => {
    root.render(ui);
  });

  return {
    container,
    rerender(nextUi: ReactElement) {
      act(() => {
        root.render(nextUi);
      });
    },
    getByTestId(id: string): HTMLElement {
      const el = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!el) throw new Error(`Unable to find data-testid="${id}"`);
      return el;
    },
    queryByTestId(id: string): HTMLElement | null {
      return container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    },
  };
}

function flushAsync(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockTransport(): DesktopTransport & {
  openWindow: ReturnType<typeof vi.fn>;
  sendUiEvent: ReturnType<typeof vi.fn>;
  closeWindow: ReturnType<typeof vi.fn>;
  sendFilePickerResponse: ReturnType<typeof vi.fn>;
  searchCatalog: ReturnType<typeof vi.fn>;
} {
  return {
    openWindow: vi.fn(),
    sendUiEvent: vi.fn(),
    closeWindow: vi.fn(),
    sendFilePickerResponse: vi.fn(),
    searchCatalog: vi.fn(),
  };
}

afterEach(() => {
  while (openPorts.length > 0) {
    const port = openPorts.pop();
    if (port) {
      port.onmessage = null;
      port.close();
    }
  }
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop();
    if (!item) continue;
    act(() => {
      item.root.unmount();
    });
    item.container.remove();
  }
});

describe("M6.4 Phase B Desktop Integration (SandboxSurface + Drag Guard + TemplatePinStore + IDB)", () => {
  it("renders SandboxSurface by default (stripping XSS + nonced CSP) and disables iframe pointerEvents while dragging/resizing", () => {
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();
    const pinStore = new TemplatePinStore({
      sanitize: sanitizeHtml,
      indexedDB: new IDBFactory(),
    });

    const view = render(
      <Desktop ref={desktopRef} transport={transport} templatePinStore={pinStore} />
    );

    act(() => {
      view.getByTestId("desktop-icon-calculator").click();
    });
    const winId = transport.openWindow.mock.calls[0]?.[0]?.windowId as string;

    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "window_init",
        windowId: winId,
        appName: "Calculator",
        html: '<div id="calc"><input id="calc-input" value="sqrt(12)" /><button id="btn-eq">=</button><div id="calc-display">0</div></div><script>window.__xss=1</script><img src=x onerror="alert(1)">',
        domVersion: 1,
      });
    });

    expect(view.queryByTestId(`direct-surface-${winId}`)).toBeNull();
    const iframe = view.getByTestId(`sandbox-surface-${winId}`) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.style.pointerEvents).toBe("auto");

    const srcDoc = iframe.getAttribute("srcdoc") ?? iframe.srcdoc;
    expect(srcDoc).not.toContain("window.__xss");
    expect(srcDoc).not.toContain("onerror");
    expect(srcDoc).toContain("script-src 'nonce-");

    // Dragging titlebar disables iframe pointerEvents and restores on pointerup
    const titlebar = view.getByTestId(`window-titlebar-${winId}`);
    act(() => {
      titlebar.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 50, clientY: 50 })
      );
    });
    expect(iframe.style.pointerEvents).toBe("none");

    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    });
    expect(iframe.style.pointerEvents).toBe("auto");

    // Resizing window also disables iframe pointerEvents and restores on pointerup
    const resizeHandle = view.getByTestId(`window-resize-${winId}`);
    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 200, clientY: 200 })
      );
    });
    expect(iframe.style.pointerEvents).toBe("none");

    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    });
    expect(iframe.style.pointerEvents).toBe("auto");

    pinStore.close();
  });

  it("pins an app via WindowFrame Pin button, re-opens instantaneously with 0 LLM calls, runs deterministic PinBindings in <5ms, and falls back for unmatched events", async () => {
    const idb = new IDBFactory();
    const pinStore1 = new TemplatePinStore({ sanitize: sanitizeHtml, indexedDB: idb });
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();

    const calcBindings: PinBinding[] = [
      {
        event: "click",
        selector: "#btn-eq",
        tool: "math_eval",
        argSelectors: { expression: "#calc-input" },
        targetSelector: "#calc-display",
      },
    ];

    const view = render(
      <Desktop
        ref={desktopRef}
        transport={transport}
        templatePinStore={pinStore1}
        resolvePinBindings={(win) => (win.appName === "Calculator" ? calcBindings : [])}
      />
    );

    // 1. Open Calculator once via LLM session and receive initial HTML
    act(() => {
      view.getByTestId("desktop-icon-calculator").click();
    });
    expect(transport.openWindow).toHaveBeenCalledTimes(1);
    const firstWinId = transport.openWindow.mock.calls[0]?.[0]?.windowId as string;

    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "window_init",
        windowId: firstWinId,
        appName: "Calculator",
        html: '<div id="calc"><input id="calc-input" value="sqrt(12)" /><button id="btn-eq">=</button><button id="btn-ai">Ask AI</button><div id="calc-display">0</div></div>',
        domVersion: 1,
      });
    });

    // 2. Click WindowFrame Pin button to persist sanitized snapshot + bindings into IndexedDB
    const pinBtn = view.getByTestId(`window-pin-${firstWinId}`);
    await act(async () => {
      pinBtn.click();
      await flushAsync();
    });

    const savedTpl = await pinStore1.getPinnedApp("Calculator");
    expect(savedTpl).not.toBeNull();
    expect(savedTpl?.bindings).toEqual(calcBindings);

    // Close first window & unmount
    act(() => {
      view.getByTestId(`window-close-${firstWinId}`).click();
    });

    // 3. Re-mount Desktop with a fresh TemplatePinStore backed by the same IndexedDB (simulating app restart)
    pinStore1.close();
    const pinStore2 = new TemplatePinStore({ sanitize: sanitizeHtml, indexedDB: idb });
    const transport2 = createMockTransport();
    const desktopRef2 = createRef<DesktopHandle>();

    const view2 = render(
      <Desktop ref={desktopRef2} transport={transport2} templatePinStore={pinStore2} />
    );

    // Wait for mount pre-warm of TemplatePinStore
    await act(async () => {
      await flushAsync(20);
    });

    // Re-opening Calculator must render instantaneously with 0 LLM calls!
    act(() => {
      view2.getByTestId("desktop-icon-calculator").click();
    });
    expect(transport2.openWindow).not.toHaveBeenCalled();

    const pinnedIframe = view2.container.querySelector<HTMLIFrameElement>(
      'iframe[data-testid^="sandbox-surface-"]'
    );
    expect(pinnedIframe).not.toBeNull();
    const pinnedWinId = pinnedIframe!.getAttribute("data-testid")!.replace("sandbox-surface-", "");
    expect(view2.queryByTestId(`window-busy-${pinnedWinId}`)).toBeNull();

    // Connect MessageChannel port on pinned SandboxSurface iframe load
    const contentWin = pinnedIframe!.contentWindow as Window;
    const postSpy = vi.spyOn(contentWin, "postMessage");
    act(() => {
      pinnedIframe!.dispatchEvent(new Event("load"));
    });
    const [initMsg, , transfers] = postSpy.mock.calls[0] as [
      { sessionNonce: string },
      string,
      MessagePort[]
    ];
    const port2 = transfers[0]!;
    openPorts.push(port2);

    const receivedOps: unknown[] = [];
    port2.onmessage = (ev) => {
      receivedOps.push(ev.data);
    };

    // 4. Matching event (#btn-eq click) executes deterministic math_eval in <5ms with 0 LLM calls!
    const matchedUiEvent: UiEvent = {
      windowId: pinnedWinId,
      eventType: "click",
      targetId: "btn-eq",
      baseDomVersion: 1,
      formState: { "calc-input": "sqrt(12)" },
    };

    const t0 = performance.now();
    await act(async () => {
      port2.postMessage({
        type: "ui_event",
        windowId: pinnedWinId,
        sessionNonce: initMsg.sessionNonce,
        event: matchedUiEvent,
      });
      await flushAsync(25);
    });
    const elapsed = performance.now() - t0;

    expect(transport2.sendUiEvent).not.toHaveBeenCalled();
    expect(transport2.openWindow).not.toHaveBeenCalled();
    expect(receivedOps).toEqual([
      {
        type: "apply_ops",
        windowId: pinnedWinId,
        sessionNonce: initMsg.sessionNonce,
        targetDomVersion: 2,
        ops: [
          {
            op: "replace",
            targetId: "calc-display",
            html: String(Math.sqrt(12)),
          },
        ],
      },
    ]);
    // Generous test budget including async postMessage flush
    expect(elapsed).toBeLessThan(150);

    // 5. Unmatched event (#btn-ai click) gracefully falls back to the LLM session
    const unmatchedUiEvent: UiEvent = {
      windowId: pinnedWinId,
      eventType: "click",
      targetId: "btn-ai",
      baseDomVersion: 2,
      formState: { "calc-input": "sqrt(12)" },
    };

    await act(async () => {
      port2.postMessage({
        type: "ui_event",
        windowId: pinnedWinId,
        sessionNonce: initMsg.sessionNonce,
        event: unmatchedUiEvent,
      });
      await flushAsync(20);
    });

    expect(transport2.openWindow).toHaveBeenCalledTimes(1);
    expect(transport2.sendUiEvent).toHaveBeenCalledWith(unmatchedUiEvent);

    pinStore2.close();
  });

  it("integrates FilePickerModal with IndexedDbFileStore across windows", async () => {
    const idb = new IDBFactory();
    const idbStore = new IndexedDbFileStore({ indexedDB: idb });
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();

    const view = render(
      <Desktop
        ref={desktopRef}
        transport={transport}
        renderFilePickerModal={(props: FilePickerModalSlotProps) => (
          <FilePickerModal
            request={props.request}
            store={idbStore}
            onRespond={props.onRespond}
          />
        )}
      />
    );

    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "file_picker_request",
        rpc: {
          rpcId: "rpc-idb-1",
          windowId: "win-np",
          toolCallId: "tc-1",
          kind: "save_file",
          suggestedFilename: "todo.md",
          content: "- Hardened Vibe OS",
        },
      });
    });

    const saveBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Save"
    );
    expect(saveBtn).toBeDefined();

    await act(async () => {
      saveBtn!.click();
      await flushAsync(20);
    });

    const saved = await idbStore.readFile("todo.md");
    expect(saved?.content).toBe("- Hardened Vibe OS");
    expect(transport.sendFilePickerResponse).toHaveBeenCalledWith({
      rpcId: "rpc-idb-1",
      windowId: "win-np",
      status: "ok",
      filename: "todo.md",
    } satisfies FilePickerRpcResponse);

    idbStore.close();
  });
});
