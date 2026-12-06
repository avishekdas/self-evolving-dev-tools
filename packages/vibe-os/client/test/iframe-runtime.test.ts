import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiffOp } from "@self-evolving/vibe-os-shared";
import {
  buildIframeBridgeScript,
  buildIframeSrcDoc,
  mountIframeRuntime,
  type IframeToHostMessage,
} from "../src/iframe-runtime.js";

const disposers: Array<() => void> = [];

function registerCleanup(fn: () => void): void {
  disposers.push(fn);
}

function flushPorts(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 15);
  });
}

afterEach(() => {
  while (disposers.length > 0) {
    const fn = disposers.pop();
    fn?.();
  }
  document.body.innerHTML = "";
});

describe("mountIframeRuntime", () => {
  it("emits focus on pointerdown, bridges click/submit/change with formState, and ignores text input clicks", async () => {
    const root = document.createElement("div");
    root.id = "vibe-app-root";
    root.innerHTML = `
      <form id="note-form">
        <input id="title-input" type="text" value="Hello" />
        <input id="search-input" type="search" value="q" />
        <input id="email-input" type="email" value="a@b.com" />
        <input id="num-input" type="number" value="7" />
        <textarea id="body-area">Initial</textarea>
        <input id="pin-check" type="checkbox" />
        <select id="priority">
          <option value="low" selected>Low</option>
          <option value="high">High</option>
        </select>
        <button id="save-btn" type="button">Save</button>
        <a id="help-link" href="https://example.com">Help</a>
      </form>
    `;
    document.body.appendChild(root);

    const channel = new globalThis.MessageChannel();
    const received: IframeToHostMessage[] = [];
    channel.port1.onmessage = (event: MessageEvent<IframeToHostMessage>) => {
      received.push(event.data);
    };
    registerCleanup(() => {
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
    });

    const runtime = mountIframeRuntime({
      root,
      windowId: "win-notes",
      sessionNonce: "nonce-abc",
      initialDomVersion: 3,
    });
    registerCleanup(() => runtime.dispose());

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "bridge_init", windowId: "win-notes", sessionNonce: "nonce-abc" },
        ports: [channel.port2],
      })
    );
    await flushPorts();

    expect(received.some((m) => m.type === "bridge_ready")).toBe(true);
    received.length = 0;

    // pointerdown -> focus
    root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flushPorts();
    expect(received).toContainEqual({
      type: "focus",
      windowId: "win-notes",
      sessionNonce: "nonce-abc",
    });
    received.length = 0;

    // Clicks on text/search/email/number inputs and textarea must be ignored
    for (const id of ["title-input", "search-input", "email-input", "num-input", "body-area"]) {
      const el = root.querySelector(`#${id}`) as HTMLElement;
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    await flushPorts();
    expect(received).toHaveLength(0);

    // Mutate form controls live
    const bodyArea = root.querySelector("#body-area") as HTMLTextAreaElement;
    const pinCheck = root.querySelector("#pin-check") as HTMLInputElement;
    const priority = root.querySelector("#priority") as HTMLSelectElement;
    bodyArea.value = "Draft text";
    pinCheck.checked = true;
    priority.value = "high";

    // Change event emits ui_event with live formState
    priority.dispatchEvent(new Event("change", { bubbles: true }));
    await flushPorts();
    expect(received[0]).toEqual({
      type: "ui_event",
      windowId: "win-notes",
      sessionNonce: "nonce-abc",
      event: {
        windowId: "win-notes",
        eventType: "change",
        targetId: "priority",
        targetTag: "select",
        value: "high",
        baseDomVersion: 3,
        formState: {
          "title-input": "Hello",
          "search-input": "q",
          "email-input": "a@b.com",
          "num-input": "7",
          "body-area": "Draft text",
          "pin-check": true,
          priority: "high",
        },
      },
    });
    received.length = 0;

    // Click on <a href> calls preventDefault() and emits ui_event
    const link = root.querySelector("#help-link") as HTMLAnchorElement;
    const linkEv = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(linkEv);
    await flushPorts();
    expect(linkEv.defaultPrevented).toBe(true);
    expect(received[0]).toMatchObject({
      type: "ui_event",
      event: {
        eventType: "click",
        targetId: "help-link",
        baseDomVersion: 3,
      },
    });
    received.length = 0;

    // Submit calls preventDefault() and emits submit ui_event with formState
    const form = root.querySelector("#note-form") as HTMLFormElement;
    const submitEv = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEv);
    await flushPorts();
    expect(submitEv.defaultPrevented).toBe(true);
    expect(received[0]).toMatchObject({
      type: "ui_event",
      event: {
        eventType: "submit",
        targetId: "note-form",
        baseDomVersion: 3,
        formState: expect.objectContaining({
          "body-area": "Draft text",
          "pin-check": true,
        }),
      },
    });
  });

  it("verifies windowId, sessionNonce, and targetDomVersion > currentDomVersion on apply_ops", async () => {
    const root = document.createElement("div");
    root.id = "vibe-app-root";
    root.innerHTML = '<div id="counter">0</div><input id="name" type="text" value="A" />';
    document.body.appendChild(root);

    const channel = new globalThis.MessageChannel();
    const received: IframeToHostMessage[] = [];
    channel.port1.onmessage = (event: MessageEvent<IframeToHostMessage>) => {
      received.push(event.data);
    };
    registerCleanup(() => {
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
    });

    const runtime = mountIframeRuntime({
      root,
      windowId: "win-1",
      sessionNonce: "secret-nonce",
      initialDomVersion: 2,
    });
    registerCleanup(() => runtime.dispose());

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "bridge_init", windowId: "win-1", sessionNonce: "secret-nonce" },
        ports: [channel.port2],
      })
    );
    await flushPorts();
    received.length = 0;

    // Wrong sessionNonce -> dropped
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-1",
      sessionNonce: "wrong-nonce",
      targetDomVersion: 3,
      ops: [{ op: "replace", targetId: "counter", html: "HACKED" }],
    });

    // Wrong windowId -> dropped
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-other",
      sessionNonce: "secret-nonce",
      targetDomVersion: 3,
      ops: [{ op: "replace", targetId: "counter", html: "HACKED" }],
    });

    // Stale targetDomVersion <= currentDomVersion (2) -> dropped
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-1",
      sessionNonce: "secret-nonce",
      targetDomVersion: 2,
      ops: [{ op: "replace", targetId: "counter", html: "STALE" }],
    });

    await flushPorts();
    expect(root.querySelector("#counter")?.textContent).toBe("0");
    expect(received).toHaveLength(0);

    // Valid targetDomVersion > currentDomVersion -> applied and ops_applied posted
    const validOps: DiffOp[] = [
      { op: "replace", targetId: "counter", html: "<span>5</span><script>evil()</script>" },
      { op: "setAttr", targetId: "name", name: "value", value: "Updated" },
      { op: "setAttr", targetId: "name", name: "onclick", value: "evil()" },
    ];
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-1",
      sessionNonce: "secret-nonce",
      targetDomVersion: 3,
      ops: validOps,
    });

    await flushPorts();
    expect(runtime.getDomVersion()).toBe(3);
    expect(root.querySelector("#counter")?.innerHTML).toBe("<span>5</span>");
    expect((root.querySelector("#name") as HTMLInputElement).value).toBe("Updated");
    expect(root.querySelector("#name")?.getAttribute("onclick")).toBeNull();
    expect(received).toEqual([
      {
        type: "ops_applied",
        windowId: "win-1",
        sessionNonce: "secret-nonce",
        upToDomVersion: 3,
      },
    ]);

    // Stale replace_html (domVersion < 3) or wrong nonce must be dropped; newer domVersion applies sanitized HTML
    channel.port1.postMessage({
      type: "replace_html",
      windowId: "win-1",
      sessionNonce: "wrong-nonce",
      domVersion: 4,
      html: '<div id="counter">HACK</div>',
    });
    channel.port1.postMessage({
      type: "replace_html",
      windowId: "win-1",
      sessionNonce: "secret-nonce",
      domVersion: 2,
      html: '<div id="counter">STALE</div>',
    });
    await flushPorts();
    expect(root.querySelector("#counter")?.textContent).toBe("5");

    channel.port1.postMessage({
      type: "replace_html",
      windowId: "win-1",
      sessionNonce: "secret-nonce",
      domVersion: 4,
      html: '<div id="counter">Reset</div><script>evil()</script>',
    });
    await flushPorts();
    expect(runtime.getDomVersion()).toBe(4);
    expect(root.querySelector("#counter")?.textContent).toBe("Reset");
    expect(root.querySelector("script")).toBeNull();
  });
});

describe("buildIframeSrcDoc & generated buildIframeBridgeScript execution", () => {
  it("builds a complete <!doctype html> srcDoc with CSP meta, root container, and nonced bridge script", () => {
    const srcDoc = buildIframeSrcDoc({
      windowId: 'win-"1"</script>',
      sessionNonce: "session_nonce_123",
      cspNonce: "csp_nonce_456",
      sanitizedHtml: '<div id="out">Ready</div>',
      initialDomVersion: 1,
    });

    expect(srcDoc.toLowerCase()).toMatch(/^<!doctype html>/);
    expect(srcDoc).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(srcDoc).toContain("script-src 'nonce-csp_nonce_456'");
    expect(srcDoc).toContain('<div id="vibe-app-root"><div id="out">Ready</div></div>');
    expect(srcDoc).toContain('<script nonce="csp_nonce_456">');
    // Embedded windowId with </script> must be escaped inside JS string literal
    expect(srcDoc).not.toContain('win-"1"</script>');
  });

  it("executes generated buildIframeBridgeScript in jsdom: handles bridge_init port, apply_ops, setAttr allowlist, DOM sync, and events", async () => {
    const root = document.createElement("div");
    root.id = "vibe-app-root";
    root.innerHTML = `
      <form id="app-form">
        <div id="status">Idle</div>
        <input id="title" type="text" value="Start" />
        <input id="search" type="search" value="" />
        <input id="email" type="email" value="" />
        <input id="count" type="number" value="1" />
        <textarea id="notes">Body</textarea>
        <input id="agree" type="checkbox" />
        <button id="go-btn" type="button">Go</button>
        <a id="ext-link" href="https://example.com">Link</a>
      </form>
    `;
    document.body.appendChild(root);

    // Track window event listeners added by the self-contained script for clean teardown
    const addedWindowListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
    const origAdd = window.addEventListener.bind(window);
    const addSpy = vi.spyOn(window, "addEventListener").mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        addedWindowListeners.push({ type, listener });
        return origAdd(type, listener, options);
      }
    );
    const parentPostSpy = vi.spyOn(window.parent, "postMessage");

    registerCleanup(() => {
      addSpy.mockRestore();
      parentPostSpy.mockRestore();
      for (const entry of addedWindowListeners) {
        window.removeEventListener(entry.type, entry.listener);
      }
    });

    const script = buildIframeBridgeScript({
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
      initialDomVersion: 1,
    });

    // Must not depend on ESM imports or external helpers
    expect(script).not.toMatch(/\bimport\s+/);
    expect(script).not.toMatch(/\brequire\s*\(/);

    // Execute generated inline script in jsdom
    new Function(script)();

    // Emits initial bridge_ready via window.parent.postMessage before port handshake
    expect(parentPostSpy).toHaveBeenCalledWith(
      {
        type: "bridge_ready",
        windowId: "win-exec",
        sessionNonce: "exec-nonce-1",
      },
      "*"
    );

    // Complete MessageChannel bridge_init handshake
    const channel = new globalThis.MessageChannel();
    const portMessages: IframeToHostMessage[] = [];
    channel.port1.onmessage = (event: MessageEvent<IframeToHostMessage>) => {
      portMessages.push(event.data);
    };
    registerCleanup(() => {
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
    });

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "bridge_init", windowId: "win-exec", sessionNonce: "exec-nonce-1" },
        ports: [channel.port2],
      })
    );
    await flushPorts();
    expect(portMessages).toContainEqual({
      type: "bridge_ready",
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
    });
    portMessages.length = 0;

    // 1. apply_ops over MessageChannel port (rejects wrong nonce / stale version, enforces allowlist & live props)
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-exec",
      sessionNonce: "bad-nonce",
      targetDomVersion: 2,
      ops: [{ op: "replace", targetId: "status", html: "PWNED" }],
    });
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
      targetDomVersion: 1,
      ops: [{ op: "replace", targetId: "status", html: "STALE" }],
    });
    await flushPorts();
    expect(root.querySelector("#status")?.textContent).toBe("Idle");
    expect(portMessages).toHaveLength(0);

    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
      targetDomVersion: 2,
      ops: [
        { op: "replace", targetId: "status", html: "<b>Active</b><script>alert(1)</script>" },
        { op: "setAttr", targetId: "title", name: "value", value: "Updated Title" },
        { op: "setAttr", targetId: "agree", name: "checked", value: true },
        { op: "setAttr", targetId: "go-btn", name: "disabled", value: true },
        { op: "setAttr", targetId: "go-btn", name: "onclick", value: "alert(1)" },
        { op: "setAttr", targetId: "go-btn", name: "data-ready", value: "yes" },
      ],
    });
    await flushPorts();

    expect(root.querySelector("#status")?.innerHTML).toBe("<b>Active</b>");
    expect((root.querySelector("#title") as HTMLInputElement).value).toBe("Updated Title");
    expect((root.querySelector("#agree") as HTMLInputElement).checked).toBe(true);
    expect((root.querySelector("#go-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(root.querySelector("#go-btn")?.getAttribute("onclick")).toBeNull();
    expect(root.querySelector("#go-btn")?.getAttribute("data-ready")).toBe("yes");
    expect(portMessages).toEqual([
      {
        type: "ops_applied",
        windowId: "win-exec",
        sessionNonce: "exec-nonce-1",
        upToDomVersion: 2,
      },
    ]);
    portMessages.length = 0;

    // Re-enable button via setAttr disabled=false and test DOM events over port
    channel.port1.postMessage({
      type: "apply_ops",
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
      targetDomVersion: 3,
      ops: [{ op: "setAttr", targetId: "go-btn", name: "disabled", value: false }],
    });
    await flushPorts();
    expect((root.querySelector("#go-btn") as HTMLButtonElement).disabled).toBe(false);
    portMessages.length = 0;

    // pointerdown -> focus
    root.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await flushPorts();
    expect(portMessages).toEqual([
      { type: "focus", windowId: "win-exec", sessionNonce: "exec-nonce-1" },
    ]);
    portMessages.length = 0;

    // Ignored text/search/email/number/textarea clicks
    for (const id of ["title", "search", "email", "count", "notes"]) {
      root.querySelector(`#${id}`)?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    await flushPorts();
    expect(portMessages).toHaveLength(0);

    // Click on <a href> prevents default and sends ui_event with baseDomVersion 3 & formState
    const link = root.querySelector("#ext-link") as HTMLAnchorElement;
    const linkEv = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(linkEv);
    await flushPorts();
    expect(linkEv.defaultPrevented).toBe(true);
    expect(portMessages[0]).toMatchObject({
      type: "ui_event",
      windowId: "win-exec",
      sessionNonce: "exec-nonce-1",
      event: {
        windowId: "win-exec",
        eventType: "click",
        targetId: "ext-link",
        baseDomVersion: 3,
        formState: expect.objectContaining({
          title: "Updated Title",
          agree: true,
        }),
      },
    });
    portMessages.length = 0;

    // Change & submit events
    const notes = root.querySelector("#notes") as HTMLTextAreaElement;
    notes.value = "Edited notes";
    notes.dispatchEvent(new Event("change", { bubbles: true }));
    const form = root.querySelector("#app-form") as HTMLFormElement;
    const submitEv = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEv);
    await flushPorts();

    expect(submitEv.defaultPrevented).toBe(true);
    expect(portMessages).toHaveLength(2);
    expect(portMessages[0]).toMatchObject({
      type: "ui_event",
      event: { eventType: "change", targetId: "notes", baseDomVersion: 3 },
    });
    expect(portMessages[1]).toMatchObject({
      type: "ui_event",
      event: {
        eventType: "submit",
        targetId: "app-form",
        baseDomVersion: 3,
        formState: expect.objectContaining({ notes: "Edited notes" }),
      },
    });
  });
});
