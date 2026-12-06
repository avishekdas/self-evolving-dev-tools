import { act, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DiffOp,
  FilePickerRpcRequest,
  FilePickerRpcResponse,
  UiEvent,
  VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { DirectSurface } from "../src/DirectSurface.js";
import { WindowFrame, clampWindowPosition } from "../src/WindowFrame.js";
import { Desktop, DEFAULT_DESKTOP_APPS, type DesktopHandle } from "../src/Desktop.js";
import type { DesktopTransport, VibeWindowState } from "../src/types.js";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface MountedRoot {
  root: Root;
  container: HTMLDivElement;
}

const mountedRoots: MountedRoot[] = [];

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

function cleanup(): void {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop();
    if (!item) continue;
    act(() => {
      item.root.unmount();
    });
    item.container.remove();
  }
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

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  act(() => {
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  cleanup();
});

describe("DirectSurface", () => {
  it("renders initial html, applies newer pendingOps, and drops stale targetDomVersion diffs (FE-2)", () => {
    const onUiEvent = vi.fn();
    const onAppliedOps = vi.fn();

    const opsV1Stale: DiffOp[] = [{ op: "replace", targetId: "display", html: "STALE" }];
    const opsV2: DiffOp[] = [{ op: "replace", targetId: "display", html: "42" }];

    const view = render(
      <DirectSurface
        windowId="win-1"
        html='<div id="display">0</div>'
        domVersion={1}
        pendingOps={[
          { targetDomVersion: 1, ops: opsV1Stale },
          { targetDomVersion: 2, ops: opsV2 },
        ]}
        onAppliedOps={onAppliedOps}
        onUiEvent={onUiEvent}
      />
    );

    const display = view.container.querySelector("#display");
    expect(display?.textContent).toBe("42");
    expect(onAppliedOps).toHaveBeenCalledWith(2);

    // Sending another stale diff with targetDomVersion <= 2 must be dropped
    onAppliedOps.mockClear();
    view.rerender(
      <DirectSurface
        windowId="win-1"
        html='<div id="display">0</div>'
        domVersion={1}
        pendingOps={[{ targetDomVersion: 2, ops: [{ op: "replace", targetId: "display", html: "REVERTED" }] }]}
        onAppliedOps={onAppliedOps}
        onUiEvent={onUiEvent}
      />
    );

    expect(view.container.querySelector("#display")?.textContent).toBe("42");
    expect(onAppliedOps).not.toHaveBeenCalled();
  });

  it("implements Smart Event Bridge: prevents submit/link navigation, ignores text-input clicks, attaches live formState, and fires onFocus", () => {
    const events: UiEvent[] = [];
    const onFocus = vi.fn();

    const view = render(
      <DirectSurface
        windowId="win-notes"
        html={`
          <form id="note-form">
            <input id="title-input" type="text" value="Hello" />
            <input id="search-input" type="search" value="" />
            <input id="email-input" type="email" value="" />
            <input id="num-input" type="number" value="1" />
            <textarea id="body-area">Initial</textarea>
            <input id="pin-check" type="checkbox" />
            <button id="save-btn" type="button">Save</button>
            <a id="help-link" href="https://example.com">Help</a>
          </form>
        `}
        domVersion={3}
        pendingOps={[]}
        onUiEvent={(ev) => events.push(ev)}
        onFocus={onFocus}
      />
    );

    const surface = view.getByTestId("direct-surface-win-notes");
    act(() => {
      surface.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(onFocus).toHaveBeenCalledTimes(1);

    // Clicking text inputs & textarea must be ignored (no LLM turn spam)
    const textIds = ["title-input", "search-input", "email-input", "num-input", "body-area"];
    for (const id of textIds) {
      const el = view.container.querySelector(`#${id}`) as HTMLElement;
      act(() => {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
    }
    expect(events).toHaveLength(0);

    // Edit textarea & checkbox live without sending click
    const bodyArea = view.container.querySelector("#body-area") as HTMLTextAreaElement;
    const pinCheck = view.container.querySelector("#pin-check") as HTMLInputElement;
    bodyArea.value = "My unsaved draft";
    pinCheck.checked = true;

    // Clicking Save attaches live formState and baseDomVersion
    const saveBtn = view.container.querySelector("#save-btn") as HTMLButtonElement;
    act(() => {
      saveBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      windowId: "win-notes",
      eventType: "click",
      targetId: "save-btn",
      baseDomVersion: 3,
      formState: {
        "title-input": "Hello",
        "body-area": "My unsaved draft",
        "pin-check": true,
      },
    });

    // Clicking <a href> calls preventDefault() and emits click event
    const link = view.container.querySelector("#help-link") as HTMLAnchorElement;
    const linkEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(linkEvent);
    });
    expect(linkEvent.defaultPrevented).toBe(true);
    expect(events[1]?.targetId).toBe("help-link");

    // Submitting form calls preventDefault() and emits submit event with live formState
    const form = view.container.querySelector("#note-form") as HTMLFormElement;
    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    act(() => {
      form.dispatchEvent(submitEvent);
    });
    expect(submitEvent.defaultPrevented).toBe(true);
    expect(events[2]).toMatchObject({
      eventType: "submit",
      targetId: "note-form",
      baseDomVersion: 3,
      formState: expect.objectContaining({ "body-area": "My unsaved draft" }),
    });
  });

  it("gates direct HTML injection when allowDirectDemoSurface is false", () => {
    const view = render(
      <DirectSurface
        windowId="win-gated"
        html='<div id="secret">Injected</div>'
        domVersion={1}
        pendingOps={[]}
        allowDirectDemoSurface={false}
        onUiEvent={vi.fn()}
      />
    );

    expect(view.queryByTestId("direct-surface-disabled")).not.toBeNull();
    expect(view.container.querySelector("#secret")).toBeNull();
  });
});

describe("WindowFrame", () => {
  const baseWindow: VibeWindowState = {
    windowId: "win-calc",
    appName: "Calculator",
    icon: "🧮",
    html: "",
    domVersion: 1,
    pendingOps: [],
    busy: true,
    minimized: false,
    zIndex: 10,
    x: 50,
    y: 40,
    width: 360,
    height: 420,
  };

  it("renders XP chrome, busy 'Working...' badge, and wires focus/minimize/close callbacks", () => {
    const onFocus = vi.fn();
    const onMinimize = vi.fn();
    const onClose = vi.fn();
    const onMove = vi.fn();
    const onResize = vi.fn();

    const view = render(
      <WindowFrame
        window={baseWindow}
        active={true}
        onFocus={onFocus}
        onMinimize={onMinimize}
        onClose={onClose}
        onMove={onMove}
        onResize={onResize}
      >
        {() => <div data-testid="inner">Content</div>}
      </WindowFrame>
    );

    expect(view.getByTestId("window-busy-win-calc").textContent).toContain("Working...");
    expect(view.getByTestId("inner").textContent).toBe("Content");

    act(() => {
      view.getByTestId("window-frame-win-calc").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(onFocus).toHaveBeenCalled();

    act(() => {
      view.getByTestId("window-minimize-win-calc").click();
    });
    expect(onMinimize).toHaveBeenCalledTimes(1);

    act(() => {
      view.getByTestId("window-close-win-calc").click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clamps dragged titlebar coordinates to x >= 0, y >= 0 within viewport bounds", () => {
    expect(clampWindowPosition(-120, -40, 360, 420, 1280, 800)).toEqual({ x: 0, y: 0 });
    expect(clampWindowPosition(2000, 1500, 360, 420, 1280, 800)).toEqual({ x: 920, y: 728 });

    const onMove = vi.fn();
    const view = render(
      <WindowFrame
        window={baseWindow}
        viewportWidth={1000}
        viewportHeight={700}
        onFocus={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onMove={onMove}
        onResize={vi.fn()}
      >
        {({ isDragging }) => <div data-testid="drag-state">{isDragging ? "dragging" : "idle"}</div>}
      </WindowFrame>
    );

    const titlebar = view.getByTestId("window-titlebar-win-calc");
    expect(view.getByTestId("drag-state").textContent).toBe("idle");

    act(() => {
      titlebar.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 100 }));
    });
    expect(view.getByTestId("drag-state").textContent).toBe("dragging");

    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: -200, clientY: -200 }));
    });
    expect(onMove).toHaveBeenLastCalledWith(0, 0);

    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    });
    expect(view.getByTestId("drag-state").textContent).toBe("idle");
  });
});

describe("Desktop", () => {
  it("renders default XP desktop icons, Start Menu, window lifecycle, z-index stacking, and taskbar minimize/restore", () => {
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();

    const view = render(
      <Desktop
        ref={desktopRef}
        transport={transport}
        surfaceMode="direct"
        allowDirectDemoSurface={true}
      />
    );

    // Default icons present
    for (const app of DEFAULT_DESKTOP_APPS) {
      expect(view.getByTestId(`desktop-icon-${app.id}`)).toBeTruthy();
    }

    // Launch Calculator via desktop icon
    act(() => {
      view.getByTestId("desktop-icon-calculator").click();
    });
    expect(transport.openWindow).toHaveBeenCalledTimes(1);
    const calcWinId = transport.openWindow.mock.calls[0]?.[0]?.windowId as string;
    expect(calcWinId).toBeTruthy();

    // Open Start Menu and launch Notepad
    act(() => {
      view.getByTestId("start-button").click();
    });
    expect(view.getByTestId("start-menu")).toBeTruthy();

    act(() => {
      view.getByTestId("start-menu-app-notepad").click();
    });
    expect(transport.openWindow).toHaveBeenCalledTimes(2);
    expect(view.queryByTestId("start-menu")).toBeNull();
    const noteWinId = transport.openWindow.mock.calls[1]?.[0]?.windowId as string;

    // Server sends window_init and window_diff for Calculator
    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "window_init",
        windowId: calcWinId,
        appName: "Calculator",
        html: '<div id="calc-out">0</div><button id="btn-7">7</button>',
        domVersion: 1,
      });
    });
    expect(view.container.querySelector("#calc-out")?.textContent).toBe("0");

    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "window_diff",
        windowId: calcWinId,
        targetDomVersion: 2,
        ops: [{ op: "replace", targetId: "calc-out", html: "7" }],
      });
    });
    expect(view.container.querySelector("#calc-out")?.textContent).toBe("7");

    // Notepad is currently on top; focusing Calculator brings Calculator's zIndex above Notepad
    const calcFrame = view.getByTestId(`window-frame-${calcWinId}`);
    const noteFrame = view.getByTestId(`window-frame-${noteWinId}`);
    expect(Number(noteFrame.style.zIndex)).toBeGreaterThan(Number(calcFrame.style.zIndex));

    act(() => {
      calcFrame.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(Number(calcFrame.style.zIndex)).toBeGreaterThan(Number(noteFrame.style.zIndex));

    // Minimize Calculator and restore it via taskbar button
    act(() => {
      view.getByTestId(`window-minimize-${calcWinId}`).click();
    });
    expect(calcFrame.getAttribute("data-minimized")).toBe("true");

    act(() => {
      view.getByTestId(`taskbar-window-${calcWinId}`).click();
    });
    expect(calcFrame.getAttribute("data-minimized")).toBe("false");

    // Close Notepad
    act(() => {
      view.getByTestId(`window-close-${noteWinId}`).click();
    });
    expect(transport.closeWindow).toHaveBeenCalledWith(noteWinId);
    expect(view.queryByTestId(`window-frame-${noteWinId}`)).toBeNull();
  });

  it("dispatches Infinite App Catalog search and launches returned CatalogApps", () => {
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();

    const view = render(
      <Desktop
        ref={desktopRef}
        transport={transport}
        surfaceMode="direct"
        allowDirectDemoSurface={true}
      />
    );

    const searchInput = view.getByTestId("catalog-search-input") as HTMLInputElement;
    setInputValue(searchInput, "pomodoro");

    const form = view.getByTestId("catalog-search-form") as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(transport.searchCatalog).toHaveBeenCalledTimes(1);
    const [requestId, query] = transport.searchCatalog.mock.calls[0] as [string, string];
    expect(query).toBe("pomodoro");

    const msg: VibeServerMessage = {
      type: "catalog_results",
      requestId,
      query,
      apps: [
        {
          id: "pomodoro-xp",
          name: "Pomodoro XP",
          icon: "🍅",
          description: "25/5 focus timer",
          initialPrompt: "Build a Pomodoro timer",
        },
      ],
    };

    act(() => {
      desktopRef.current?.handleServerMessage(msg);
    });

    const appButton = view.getByTestId("catalog-app-pomodoro-xp");
    act(() => {
      appButton.click();
    });

    expect(transport.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        appName: "Pomodoro XP",
        appDescription: "25/5 focus timer",
        initialPrompt: "Build a Pomodoro timer",
      })
    );
  });

  it("wires renderFilePickerModal slot on file_picker_request and sends response via transport", () => {
    const transport = createMockTransport();
    const desktopRef = createRef<DesktopHandle>();

    const view = render(
      <Desktop
        ref={desktopRef}
        transport={transport}
        renderFilePickerModal={({ request, onRespond }) => (
          <div data-testid="custom-file-picker">
            <span>{request.suggestedFilename}</span>
            <button
              data-testid="confirm-file-picker"
              onClick={() =>
                onRespond({
                  rpcId: request.rpcId,
                  windowId: request.windowId,
                  status: "ok",
                  filename: "saved.txt",
                } satisfies FilePickerRpcResponse)
              }
            >
              Confirm
            </button>
          </div>
        )}
      />
    );

    const rpc: FilePickerRpcRequest = {
      rpcId: "rpc-1",
      windowId: "win-1",
      toolCallId: "tc-1",
      kind: "save_file",
      suggestedFilename: "notes.txt",
      content: "Hello",
    };

    act(() => {
      desktopRef.current?.handleServerMessage({
        type: "file_picker_request",
        rpc,
      });
    });

    expect(view.getByTestId("custom-file-picker").textContent).toContain("notes.txt");

    act(() => {
      view.getByTestId("confirm-file-picker").click();
    });

    expect(transport.sendFilePickerResponse).toHaveBeenCalledWith({
      rpcId: "rpc-1",
      windowId: "win-1",
      status: "ok",
      filename: "saved.txt",
    });
    expect(view.queryByTestId("custom-file-picker")).toBeNull();
  });
});
