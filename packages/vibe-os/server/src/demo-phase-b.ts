import * as assert from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { IDBFactory } from "fake-indexeddb";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import {
  evaluateMathExpression,
  type PinBinding,
  type VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { VibeOsServer } from "./index.js";

function waitForServerMsg(
  messages: VibeServerMessage[],
  ws: WebSocket,
  predicate: (m: VibeServerMessage) => boolean,
  timeoutMs = 3000
): Promise<VibeServerMessage> {
  const existing = messages.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for VibeServerMessage"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(String(raw)) as VibeServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(parsed);
      }
    };
    ws.on("message", onMsg);
  });
}

interface MinimalDomInstance {
  window: {
    document: {
      createElement: (tag: string) => {
        innerHTML: string;
        querySelector: (sel: string) => { value: string } | null;
      };
    };
    Element: unknown;
    HTMLElement: unknown;
    HTMLInputElement: unknown;
    HTMLTextAreaElement: unknown;
    HTMLSelectElement: unknown;
    HTMLButtonElement: unknown;
    DOMParser: unknown;
    close: () => void;
  };
}

async function setupDomGlobals(): Promise<MinimalDomInstance> {
  const jsdomModuleId = "jsdom";
  const jsdomMod = (await import(jsdomModuleId)) as {
    JSDOM: new (html: string, opts?: { url?: string }) => MinimalDomInstance;
  };
  const dom = new jsdomMod.JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://127.0.0.1:5174/",
  });
  const g = globalThis as Record<string, unknown>;
  g.window = dom.window;
  g.document = dom.window.document;
  g.Element = dom.window.Element;
  g.HTMLElement = dom.window.HTMLElement;
  g.HTMLInputElement = dom.window.HTMLInputElement;
  g.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  g.HTMLSelectElement = dom.window.HTMLSelectElement;
  g.HTMLButtonElement = dom.window.HTMLButtonElement;
  g.DOMParser = dom.window.DOMParser;
  return dom;
}

export async function runVibeOsPhaseBDemo(): Promise<void> {
  console.log("\n=== M6 Project 3 Phase B: Production-Hardened Vibe OS Demo ===\n");

  const dom = await setupDomGlobals();
  const clientSrcDir = path.resolve(import.meta.dirname, "../../client/src");
  const sanitizerMod = (await import(
    pathToFileURL(path.join(clientSrcDir, "sanitizer.ts")).href
  )) as {
    sanitizeHtml: (html: string) => string;
    sanitizeDiffOps: (ops: unknown[]) => unknown[];
    generateNonce: () => string;
    buildSandboxCsp: (nonce: string) => string;
  };
  const iframeRuntimeMod = (await import(
    pathToFileURL(path.join(clientSrcDir, "iframe-runtime.ts")).href
  )) as {
    buildIframeSrcDoc: (opts: {
      windowId: string;
      sessionNonce: string;
      cspNonce: string;
      sanitizedHtml: string;
      initialDomVersion?: number;
    }) => string;
  };
  const pinStoreMod = (await import(
    pathToFileURL(path.join(clientSrcDir, "TemplatePinStore.ts")).href
  )) as {
    TemplatePinStore: new (opts: {
      sanitize: (html: string) => string;
      indexedDB?: InstanceType<typeof IDBFactory> | null;
    }) => {
      pinApp: (input: {
        appName: string;
        icon?: string;
        htmlSnapshot: string;
        bindings: PinBinding[];
      }) => Promise<{ appName: string; htmlSnapshot: string; bindings: PinBinding[] }>;
      getPinnedApp: (appName: string) => Promise<{
        appName: string;
        htmlSnapshot: string;
        bindings: PinBinding[];
        pinnedAt: string;
      } | null>;
      close: () => void;
    };
    executePinnedEvent: (opts: {
      template: {
        appName: string;
        htmlSnapshot: string;
        bindings: PinBinding[];
        pinnedAt: string;
      };
      event: {
        windowId: string;
        eventType: "click" | "submit" | "change" | "input" | "keydown";
        targetId: string;
        baseDomVersion: number;
        formState: Record<string, string | boolean>;
      };
      root?: unknown;
      executeTool: (tool: string, args: Record<string, unknown>) => unknown;
    }) => Promise<
      | { matched: true; outputText: string; elapsedMs: number; ops: unknown[] }
      | { matched: false }
    >;
  };

  const mock = new MockModelProvider();
  const initialCalcHtml =
    '<div id="calc"><input id="calc-input" value="sqrt(12)" /><button id="btn-eq">=</button><div id="calc-display">0</div></div>';

  mock.route(
    ({ messages }) =>
      messages.some((m) => m.content.includes("Calculator")) && messages.length <= 2,
    {
      content: `${initialCalcHtml}<script>window.__xss=1;</script><img id="bad-img" src="x" onerror="alert(1)" />`,
    }
  );
  mock.route(
    ({ messages }) =>
      messages.some((m) => m.content.includes("btn-eq")) &&
      !messages.some((m) => m.role === "tool"),
    {
      toolCalls: [
        {
          id: "tc-sqrt-12",
          name: "math_eval",
          arguments: { expression: "sqrt(12)" },
        },
      ],
    }
  );
  // First reply intentionally emits malformed JSON to demonstrate automatic Zod retry feedback
  mock.route(
    ({ messages }) =>
      messages.some((m) => m.role === "tool") &&
      !messages.some((m) => m.content.includes("Your previous JSON diff response was invalid")),
    {
      content: "{broken json",
    }
  );
  mock.route(
    ({ messages }) =>
      messages.some((m) => m.content.includes("Your previous JSON diff response was invalid")),
    ({ messages }) => {
      const toolMsg = messages.find((m) => m.role === "tool");
      const parsed = JSON.parse(toolMsg?.content ?? "{}") as { value?: number };
      return {
        content: JSON.stringify([
          { op: "replace", targetId: "calc-display", html: String(parsed.value) },
        ]),
      };
    }
  );

  const server = new VibeOsServer({ provider: mock, hardened: true });
  try {
    const { host, port, wsUrl } = await server.listen(0, "127.0.0.1");
    console.log(`1) Hardened Vibe OS server listening on http://${host}:${port} (${wsUrl})`);

    const ws = new WebSocket(wsUrl);
    const msgs: VibeServerMessage[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as VibeServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Demo 1: Calculator exact Math.sqrt(12) via math_eval + Zod JSON Diff retry
    ws.send(JSON.stringify({ type: "open_window", windowId: "win-calc", appName: "Calculator" }));
    const calcInit = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "window_init" && m.windowId === "win-calc"
    );
    assert.equal(calcInit.type, "window_init");

    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-calc",
          eventType: "click",
          targetId: "btn-eq",
          baseDomVersion: 1,
          formState: { "calc-input": "sqrt(12)" },
        },
      })
    );
    const calcDiff = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-calc"
    );
    assert.equal(calcDiff.type, "window_diff");
    assert.equal(calcDiff.ops[0]?.op, "replace");
    if (calcDiff.ops[0]?.op === "replace") {
      assert.equal(calcDiff.ops[0].html, String(Math.sqrt(12)));
    }
    console.log(
      `2) Calculator math_eval("sqrt(12)") -> exact ${Math.sqrt(12)} (via Zod JSON Diff + malformed-JSON retry)`
    );

    // Demo 2: Injected XSS payload stripped by DOMPurify + strict nonced CSP inside sandboxed srcDoc
    const rawHtmlWithXss =
      calcInit.type === "window_init"
        ? `${calcInit.html}<svg><use xlink:href="javascript:alert(2)"></use></svg><form action="https://evil.test"></form>`
        : initialCalcHtml;
    const sanitizedHtml = sanitizerMod.sanitizeHtml(rawHtmlWithXss);
    assert.equal(sanitizedHtml.includes("<script"), false);
    assert.equal(sanitizedHtml.includes("onerror"), false);
    assert.equal(sanitizedHtml.includes("<svg"), false);
    assert.equal(sanitizedHtml.includes("<form"), false);

    const safeOps = sanitizerMod.sanitizeDiffOps([
      { op: "setAttr", targetId: "calc-display", name: "onclick", value: "alert(1)" },
      ...calcDiff.ops,
    ]);
    assert.equal(safeOps.length, 1);

    const cspNonce = sanitizerMod.generateNonce();
    const sessionNonce = sanitizerMod.generateNonce();
    const srcDoc = iframeRuntimeMod.buildIframeSrcDoc({
      windowId: "win-calc",
      sessionNonce,
      cspNonce,
      sanitizedHtml,
      initialDomVersion: 1,
    });
    assert.equal(srcDoc.includes(`script-src 'nonce-${cspNonce}'`), true);
    assert.equal(srcDoc.includes("script-src 'unsafe-inline'"), false);
    console.log(
      `3) XSS stripped by DOMPurify + strict CSP nonce (${cspNonce.slice(0, 10)}...) without 'unsafe-inline' in script-src`
    );

    // Demo 3: Pinning & Instant Re-open with 0 LLM calls + <5ms deterministic PinBinding execution
    const idb = new IDBFactory();
    const pinStore1 = new pinStoreMod.TemplatePinStore({
      sanitize: sanitizerMod.sanitizeHtml,
      indexedDB: idb,
    });
    const calcBindings: PinBinding[] = [
      {
        event: "click",
        selector: "#btn-eq",
        tool: "math_eval",
        argSelectors: { expression: "#calc-input" },
        targetSelector: "#calc-display",
      },
    ];
    await pinStore1.pinApp({
      appName: "Calculator",
      icon: "🧮",
      htmlSnapshot: rawHtmlWithXss,
      bindings: calcBindings,
    });
    pinStore1.close();

    // Re-open in a fresh store instance and count LLM calls
    const llmCallsBeforePinOpen = mock.calls.length;
    const pinStore2 = new pinStoreMod.TemplatePinStore({
      sanitize: sanitizerMod.sanitizeHtml,
      indexedDB: idb,
    });
    const reopenedTpl = await pinStore2.getPinnedApp("Calculator");
    assert.ok(reopenedTpl);
    assert.equal(reopenedTpl.htmlSnapshot.includes("<script"), false);

    const root = dom.window.document.createElement("div");
    root.innerHTML = reopenedTpl.htmlSnapshot;
    const calcInput = root.querySelector("#calc-input")!;
    calcInput.value = "sqrt(12) + 2 ^ 3";

    const pinnedResult = await pinStoreMod.executePinnedEvent({
      template: reopenedTpl,
      root,
      event: {
        windowId: "win-calc-pinned",
        eventType: "click",
        targetId: "btn-eq",
        baseDomVersion: 1,
        formState: { "calc-input": calcInput.value },
      },
      executeTool: (tool, args) => {
        if (tool === "math_eval") {
          return { value: evaluateMathExpression(String(args.expression ?? "")) };
        }
        throw new Error(`Unsupported tool ${tool}`);
      },
    });

    assert.equal(pinnedResult.matched, true);
    if (pinnedResult.matched) {
      assert.equal(pinnedResult.outputText, String(Math.sqrt(12) + 8));
      assert.equal(mock.calls.length, llmCallsBeforePinOpen);
      console.log(
        `4) Pinned Calculator re-opened instantaneously (0 LLM calls) -> "sqrt(12) + 2 ^ 3" = ${pinnedResult.outputText} in ${pinnedResult.elapsedMs.toFixed(2)}ms`
      );
    }

    pinStore2.close();
    ws.close();
    mock.assertAllConsumed();
    console.log("\n=== Vibe OS Phase B Demo Completed Successfully ===\n");
  } finally {
    dom.window.close();
    await server.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runVibeOsPhaseBDemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
