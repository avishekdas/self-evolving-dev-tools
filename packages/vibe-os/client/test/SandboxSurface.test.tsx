import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiffOp, UiEvent } from "@self-evolving/vibe-os-shared";
import type { HostToIframeMessage } from "../src/iframe-runtime.js";
import { SandboxSurface } from "../src/SandboxSurface.js";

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
  };
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 15);
  });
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

describe("SandboxSurface", () => {
  it("renders a strictly sandboxed iframe with sanitized srcDoc, nonced CSP without unsafe-inline script-src, and drag pointer-events toggle", () => {
    const view = render(
      <SandboxSurface
        windowId="win-sec"
        html={`
          <div id="app">Hello</div>
          <script>window.__pwn = 1;</script>
          <img id="bad-img" src="x" onerror="alert(1)" />
          <iframe srcdoc="<script>alert(2)</script>"></iframe>
          <form action="https://evil.test"><button id="btn">Go</button></form>
          <svg><use xlink:href="#evil"></use></svg>
        `}
        domVersion={1}
        pendingOps={[]}
        onUiEvent={vi.fn()}
        isDragging={false}
      />
    );

    const iframe = view.getByTestId("sandbox-surface-win-sec") as HTMLIFrameElement;
    expect(iframe.tagName).toBe("IFRAME");

    // Sandbox flags: ONLY allow-scripts
    const sandboxTokens = (iframe.getAttribute("sandbox") ?? "").split(/\s+/).filter(Boolean);
    expect(sandboxTokens).toEqual(["allow-scripts"]);
    expect(sandboxTokens).not.toContain("allow-same-origin");
    expect(sandboxTokens).not.toContain("allow-forms");
    expect(sandboxTokens).not.toContain("allow-top-navigation");
    expect(sandboxTokens).not.toContain("allow-popups");

    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("allow")).toBe("");
    expect(iframe.style.pointerEvents).toBe("auto");

    // Inspect srcDoc CSP & sanitized body
    const srcDoc = iframe.getAttribute("srcdoc") ?? iframe.srcdoc;
    const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
    const cspMeta = parsed.querySelector('meta[http-equiv="Content-Security-Policy"]');
    const csp = cspMeta?.getAttribute("content") ?? "";

    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("connect-src 'none'");

    const scriptSrc = csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("script-src"));
    expect(scriptSrc).toMatch(/^script-src 'nonce-[A-Za-z0-9+/_=-]+'$/);
    expect(scriptSrc).not.toContain("'unsafe-inline'");

    const appRoot = parsed.querySelector("#vibe-app-root");
    expect(appRoot?.querySelector("#app")?.textContent).toBe("Hello");
    expect(appRoot?.querySelector("script")).toBeNull();
    expect(appRoot?.querySelector("#bad-img")?.getAttribute("onerror")).toBeNull();
    expect(appRoot?.querySelector("iframe")).toBeNull();
    expect(appRoot?.querySelector("form")).toBeNull();
    expect(appRoot?.querySelector("svg")).toBeNull();

    // Pointer events disabled while dragging so iframe doesn't steal pointermove
    view.rerender(
      <SandboxSurface
        windowId="win-sec"
        html={`
          <div id="app">Hello</div>
          <script>window.__pwn = 1;</script>
          <img id="bad-img" src="x" onerror="alert(1)" />
          <iframe srcdoc="<script>alert(2)</script>"></iframe>
          <form action="https://evil.test"><button id="btn">Go</button></form>
          <svg><use xlink:href="#evil"></use></svg>
        `}
        domVersion={1}
        pendingOps={[]}
        onUiEvent={vi.fn()}
        isDragging={true}
      />
    );
    expect(iframe.style.pointerEvents).toBe("none");
  });

  it("transfers MessageChannel port on load, sends sanitized pendingOps without reloading srcDoc, and drops stale diffs", async () => {
    const onUiEvent = vi.fn();
    const onAppliedOps = vi.fn();

    const staleOps: DiffOp[] = [{ op: "replace", targetId: "out", html: "STALE" }];
    const freshOps: DiffOp[] = [
      { op: "replace", targetId: "out", html: "<b>42</b><script>alert(1)</script>" },
      { op: "setAttr", targetId: "out", name: "onclick", value: "evil()" },
      { op: "setAttr", targetId: "out", name: "class", value: "updated" },
    ];

    const view = render(
      <SandboxSurface
        windowId="win-1"
        html='<div id="out">0</div>'
        domVersion={1}
        pendingOps={[
          { targetDomVersion: 1, ops: staleOps },
          { targetDomVersion: 2, ops: freshOps },
        ]}
        onAppliedOps={onAppliedOps}
        onUiEvent={onUiEvent}
      />
    );

    const iframe = view.getByTestId("sandbox-surface-win-1") as HTMLIFrameElement;
    const initialSrcDoc = iframe.getAttribute("srcdoc");
    const contentWin = iframe.contentWindow as Window;
    const postSpy = vi.spyOn(contentWin, "postMessage");

    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [initMsg, targetOrigin, transfers] = postSpy.mock.calls[0] as [
      { type: string; windowId: string; sessionNonce: string },
      string,
      MessagePort[]
    ];
    expect(initMsg.type).toBe("bridge_init");
    expect(initMsg.windowId).toBe("win-1");
    expect(initMsg.sessionNonce).toMatch(/^[A-Za-z0-9+/_=-]+$/);
    expect(targetOrigin).toBe("*");
    expect(transfers).toHaveLength(1);

    const port2 = transfers[0]!;
    openPorts.push(port2);

    const receivedOnIframePort: HostToIframeMessage[] = [];
    port2.onmessage = (ev: MessageEvent<HostToIframeMessage>) => {
      receivedOnIframePort.push(ev.data);
    };

    await act(async () => {
      await flushAsync();
    });

    expect(receivedOnIframePort).toEqual([
      {
        type: "apply_ops",
        windowId: "win-1",
        sessionNonce: initMsg.sessionNonce,
        targetDomVersion: 2,
        ops: [
          { op: "replace", targetId: "out", html: "<b>42</b>" },
          { op: "setAttr", targetId: "out", name: "class", value: "updated" },
        ],
      },
    ]);

    // Iframe confirms ops_applied over MessageChannel port2 -> host calls onAppliedOps(2)
    await act(async () => {
      port2.postMessage({
        type: "ops_applied",
        windowId: "win-1",
        sessionNonce: initMsg.sessionNonce,
        upToDomVersion: 2,
      });
      await flushAsync();
    });
    expect(onAppliedOps).toHaveBeenCalledWith(2);

    // Rerendering with updated domVersion=2 and stale pendingOps must NOT reload srcDoc or resend batch 2
    receivedOnIframePort.length = 0;
    onAppliedOps.mockClear();
    view.rerender(
      <SandboxSurface
        windowId="win-1"
        html='<div id="out">0</div>'
        domVersion={2}
        pendingOps={[{ targetDomVersion: 2, ops: [{ op: "replace", targetId: "out", html: "DUP" }] }]}
        onAppliedOps={onAppliedOps}
        onUiEvent={onUiEvent}
      />
    );
    await act(async () => {
      await flushAsync();
    });
    expect(iframe.getAttribute("srcdoc")).toBe(initialSrcDoc);
    expect(receivedOnIframePort).toHaveLength(0);
    expect(onAppliedOps).not.toHaveBeenCalled();

    // Sending a newer batch targetDomVersion=3 transmits over the existing port
    view.rerender(
      <SandboxSurface
        windowId="win-1"
        html='<div id="out">0</div>'
        domVersion={2}
        pendingOps={[{ targetDomVersion: 3, ops: [{ op: "replace", targetId: "out", html: "99" }] }]}
        onAppliedOps={onAppliedOps}
        onUiEvent={onUiEvent}
      />
    );
    await act(async () => {
      await flushAsync();
    });
    expect(receivedOnIframePort).toEqual([
      {
        type: "apply_ops",
        windowId: "win-1",
        sessionNonce: initMsg.sessionNonce,
        targetDomVersion: 3,
        ops: [{ op: "replace", targetId: "out", html: "99" }],
      },
    ]);
  });

  it("accepts verified window & port messages and strictly drops spoofed origin='null' messages with wrong source or sessionNonce", async () => {
    const onUiEvent = vi.fn();
    const onFocus = vi.fn();
    const onAppliedOps = vi.fn();

    const view = render(
      <SandboxSurface
        windowId="win-auth"
        html='<button id="save-btn">Save</button>'
        domVersion={1}
        pendingOps={[]}
        onUiEvent={onUiEvent}
        onFocus={onFocus}
        onAppliedOps={onAppliedOps}
      />
    );

    const iframe = view.getByTestId("sandbox-surface-win-auth") as HTMLIFrameElement;
    const contentWin = iframe.contentWindow as Window;
    const postSpy = vi.spyOn(contentWin, "postMessage");

    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });

    const [initMsg, , transfers] = postSpy.mock.calls[0] as [
      { sessionNonce: string },
      string,
      MessagePort[]
    ];
    const validNonce = initMsg.sessionNonce;
    const port2 = transfers[0]!;
    openPorts.push(port2);

    const otherIframe = document.createElement("iframe");
    document.body.appendChild(otherIframe);
    const rogueWin = otherIframe.contentWindow as Window;

    const validUiEvent: UiEvent = {
      windowId: "win-auth",
      eventType: "click",
      targetId: "save-btn",
      baseDomVersion: 1,
      formState: { title: "Hello" },
    };

    // 1. Spoofed origin="null" with WRONG source (rogueWin) even with valid nonce -> DROPPED
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: rogueWin,
          data: {
            type: "ui_event",
            windowId: "win-auth",
            sessionNonce: validNonce,
            event: validUiEvent,
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: null,
          data: {
            type: "focus",
            windowId: "win-auth",
            sessionNonce: validNonce,
          },
        })
      );
    });
    expect(onUiEvent).not.toHaveBeenCalled();
    expect(onFocus).not.toHaveBeenCalled();

    // 2. Spoofed origin="null" with RIGHT source (iframe.contentWindow) but WRONG sessionNonce -> DROPPED
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: contentWin,
          data: {
            type: "ui_event",
            windowId: "win-auth",
            sessionNonce: "forged-nonce",
            event: validUiEvent,
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: contentWin,
          data: {
            type: "ops_applied",
            windowId: "win-auth",
            sessionNonce: "forged-nonce",
            upToDomVersion: 9,
          },
        })
      );
    });
    expect(onUiEvent).not.toHaveBeenCalled();
    expect(onAppliedOps).not.toHaveBeenCalled();

    // 3. Spoofed windowId (envelope or nested event.windowId) -> DROPPED
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: contentWin,
          data: {
            type: "ui_event",
            windowId: "win-other",
            sessionNonce: validNonce,
            event: validUiEvent,
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: contentWin,
          data: {
            type: "ui_event",
            windowId: "win-auth",
            sessionNonce: validNonce,
            event: { ...validUiEvent, windowId: "win-other" },
          },
        })
      );
    });
    expect(onUiEvent).not.toHaveBeenCalled();

    // 4. Valid message from iframe.contentWindow with origin="null" and matching sessionNonce -> ACCEPTED
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: contentWin,
          data: {
            type: "ui_event",
            windowId: "win-auth",
            sessionNonce: validNonce,
            event: validUiEvent,
          },
        })
      );
    });
    expect(onUiEvent).toHaveBeenCalledTimes(1);
    expect(onUiEvent).toHaveBeenCalledWith(validUiEvent);

    // 5. Valid focus and ops_applied via MessageChannel port2 -> ACCEPTED (while wrong nonce on port2 is DROPPED)
    await act(async () => {
      port2.postMessage({
        type: "focus",
        windowId: "win-auth",
        sessionNonce: "wrong-nonce",
      });
      port2.postMessage({
        type: "focus",
        windowId: "win-auth",
        sessionNonce: validNonce,
      });
      port2.postMessage({
        type: "ops_applied",
        windowId: "win-auth",
        sessionNonce: validNonce,
        upToDomVersion: 2,
      });
      await flushAsync();
    });

    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(onAppliedOps).toHaveBeenCalledWith(2);

    // Full html snapshot replacement generates a fresh sessionNonce & srcDoc and rejects old nonce
    view.rerender(
      <SandboxSurface
        windowId="win-auth"
        html='<div id="reloaded">Fresh</div>'
        domVersion={4}
        pendingOps={[]}
        onUiEvent={onUiEvent}
        onFocus={onFocus}
        onAppliedOps={onAppliedOps}
      />
    );
    act(() => {
      iframe.dispatchEvent(new Event("load"));
    });
    const secondInitMsg = postSpy.mock.calls[1]?.[0] as { sessionNonce: string };
    const secondPort2 = (postSpy.mock.calls[1]?.[2] as MessagePort[])?.[0]!;
    openPorts.push(secondPort2);

    expect(secondInitMsg.sessionNonce).not.toBe(validNonce);
    onFocus.mockClear();
    await act(async () => {
      // Old sessionNonce must be rejected after snapshot reload
      secondPort2.postMessage({
        type: "focus",
        windowId: "win-auth",
        sessionNonce: validNonce,
      });
      // New sessionNonce is accepted
      secondPort2.postMessage({
        type: "focus",
        windowId: "win-auth",
        sessionNonce: secondInitMsg.sessionNonce,
      });
      await flushAsync();
    });
    expect(onFocus).toHaveBeenCalledTimes(1);

    otherIframe.remove();
  });
});
