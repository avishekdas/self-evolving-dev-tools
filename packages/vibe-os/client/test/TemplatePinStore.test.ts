import DOMPurify from "dompurify";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import type {
  PinBinding,
  PinnedAppTemplate,
  UiEvent,
} from "@self-evolving/vibe-os-shared";
import {
  DEFAULT_PIN_DB_NAME,
  DEFAULT_PIN_STORE_NAME,
  executePinnedEvent,
  TemplatePinStore,
} from "../src/TemplatePinStore.js";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function putRawIdbRecord(
  idb: IDBFactory,
  dbName: string,
  storeName: string,
  record: unknown
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IDB"));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(storeName, "readwrite");
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error("Failed to write raw record"));
      };
      tx.objectStore(storeName).put(record);
    };
  });
}

function readRawIdbRecord(
  idb: IDBFactory,
  dbName: string,
  storeName: string,
  key: string
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IDB"));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(storeName, "readonly");
      const getReq = tx.objectStore(storeName).get(key);
      getReq.onsuccess = () => {
        const res = getReq.result;
        db.close();
        resolve(res);
      };
      getReq.onerror = () => {
        db.close();
        reject(getReq.error ?? new Error("Failed to read raw record"));
      };
    };
  });
}

const CALC_BINDINGS: PinBinding[] = [
  {
    event: "click",
    selector: "#btn-eq",
    tool: "math_eval",
    argSelectors: { expression: "#calc-input" },
    targetSelector: "#calc-display",
  },
];

describe("TemplatePinStore", () => {
  it("sanitizes htmlSnapshot on pinApp AND re-sanitizes on getPinnedApp / listPinnedApps even if raw IDB was tampered with", async () => {
    const idb = new IDBFactory();
    const sanitize = vi.fn((html: string) => DOMPurify.sanitize(html));
    const store = new TemplatePinStore({ sanitize, indexedDB: idb });

    const dirtyHtml =
      '<div id="calc-display">0</div><script>window.__pwned = true;</script><img src="x" onerror="alert(1)">';

    const saved = await store.pinApp({
      appName: "Calculator",
      icon: "🧮",
      htmlSnapshot: dirtyHtml,
      bindings: CALC_BINDINGS,
      pinnedAt: "2026-12-06T00:00:00.000Z",
    });

    expect(sanitize).toHaveBeenCalledTimes(1);
    expect(sanitize).toHaveBeenCalledWith(dirtyHtml);
    expect(saved.htmlSnapshot).not.toContain("<script>");
    expect(saved.htmlSnapshot).not.toContain("onerror");
    expect(saved.htmlSnapshot).toContain('id="calc-display"');

    // Verify sanitized HTML was stored in IndexedDB (not raw XSS payload)
    const rawSaved = (await readRawIdbRecord(
      idb,
      DEFAULT_PIN_DB_NAME,
      DEFAULT_PIN_STORE_NAME,
      "Calculator"
    )) as PinnedAppTemplate;
    expect(rawSaved.htmlSnapshot).not.toContain("<script>");
    expect(rawSaved.htmlSnapshot).not.toContain("onerror");

    // Simulate tampering directly with the underlying IndexedDB record
    const tamperedPayload: PinnedAppTemplate = {
      appName: "Calculator",
      icon: "🧮",
      htmlSnapshot:
        '<div id="calc-display">999</div><script>alert("xss")</script><svg onload="evil()"></svg>',
      bindings: CALC_BINDINGS,
      pinnedAt: "2026-12-06T00:00:00.000Z",
    };
    await putRawIdbRecord(
      idb,
      DEFAULT_PIN_DB_NAME,
      DEFAULT_PIN_STORE_NAME,
      tamperedPayload
    );

    sanitize.mockClear();

    const loaded = await store.getPinnedApp("Calculator");
    expect(loaded).not.toBeNull();
    expect(sanitize).toHaveBeenCalledTimes(1);
    expect(loaded?.htmlSnapshot).not.toContain("<script>");
    expect(loaded?.htmlSnapshot).not.toContain("onload");
    expect(loaded?.htmlSnapshot).toContain("999");

    const listed = await store.listPinnedApps();
    expect(listed).toHaveLength(1);
    expect(sanitize).toHaveBeenCalledTimes(2);
    expect(listed[0]?.htmlSnapshot).not.toContain("<script>");
    expect(listed[0]?.htmlSnapshot).not.toContain("onload");

    store.close();
  });

  it("persists pinned apps across store instances for instant 0-LLM-call open and supports unpinApp", async () => {
    const idb = new IDBFactory();
    const sanitize = (html: string) => DOMPurify.sanitize(html);
    const store1 = new TemplatePinStore({ sanitize, indexedDB: idb });

    await store1.pinApp({
      appName: "Timer",
      htmlSnapshot: '<div id="timer">00:00</div>',
      bindings: [],
    });
    await store1.pinApp({
      appName: "Calculator",
      icon: "🧮",
      htmlSnapshot: '<input id="calc-input" /><button id="btn-eq">=</button><div id="calc-display">0</div>',
      bindings: CALC_BINDINGS,
    });
    await store1.pinApp({
      appName: "Notes",
      htmlSnapshot: '<textarea id="editor"></textarea>',
      bindings: [],
    });

    store1.close();

    // Open in a brand-new instance sharing the same IDBFactory
    const store2 = new TemplatePinStore({ sanitize, indexedDB: idb });
    const list = await store2.listPinnedApps();
    expect(list.map((t) => t.appName)).toEqual(["Calculator", "Notes", "Timer"]);

    const calc = await store2.getPinnedApp("Calculator");
    expect(calc?.appName).toBe("Calculator");
    expect(calc?.icon).toBe("🧮");
    expect(calc?.bindings).toEqual(CALC_BINDINGS);
    expect(await store2.getPinnedApp("MissingApp")).toBeNull();

    await store2.unpinApp("Notes");
    expect(await store2.getPinnedApp("Notes")).toBeNull();
    expect((await store2.listPinnedApps()).map((t) => t.appName)).toEqual([
      "Calculator",
      "Timer",
    ]);

    store2.close();
  });

  it("validates templates with PinnedAppTemplateSchema and skips corrupted records", async () => {
    const idb = new IDBFactory();
    const store = new TemplatePinStore({
      sanitize: (html) => DOMPurify.sanitize(html),
      indexedDB: idb,
    });

    await expect(
      store.pinApp({
        appName: "",
        htmlSnapshot: "<div>bad</div>",
        bindings: [],
      })
    ).rejects.toThrow();

    await store.pinApp({
      appName: "ValidApp",
      htmlSnapshot: "<div id='ok'>ok</div>",
      bindings: [],
    });

    // Inject corrupted record missing required fields
    await putRawIdbRecord(idb, DEFAULT_PIN_DB_NAME, DEFAULT_PIN_STORE_NAME, {
      appName: "CorruptedApp",
      htmlSnapshot: 12345,
      bindings: "not-an-array",
    });

    expect(await store.getPinnedApp("CorruptedApp")).toBeNull();
    const listed = await store.listPinnedApps();
    expect(listed.map((t) => t.appName)).toEqual(["ValidApp"]);

    store.close();
  });

  it("falls back cleanly to fallbackStorage or memory when indexedDB is null and re-sanitizes on load", async () => {
    const storage = createMemoryStorage();
    const sanitize = vi.fn((html: string) => DOMPurify.sanitize(html));

    const store1 = new TemplatePinStore({
      sanitize,
      indexedDB: null,
      fallbackStorage: storage,
      storageKey: "custom:pins:v1",
    });

    await store1.pinApp({
      appName: "Calc",
      htmlSnapshot: '<div id="out">0</div><script>bad()</script>',
      bindings: CALC_BINDINGS,
    });

    const rawJson = storage.getItem("custom:pins:v1");
    expect(rawJson).not.toBeNull();

    // Tamper directly in fallbackStorage
    const parsed = JSON.parse(rawJson!) as Record<string, PinnedAppTemplate>;
    parsed["Calc"]!.htmlSnapshot = '<div id="out">1</div><img src=x onerror=alert(1)>';
    storage.setItem("custom:pins:v1", JSON.stringify(parsed));

    const store2 = new TemplatePinStore({
      sanitize,
      indexedDB: null,
      fallbackStorage: storage,
      storageKey: "custom:pins:v1",
    });
    const loaded = await store2.getPinnedApp("Calc");
    expect(loaded?.htmlSnapshot).not.toContain("onerror");
    expect(loaded?.htmlSnapshot).toContain('id="out"');

    await store2.unpinApp("Calc");
    expect(await store2.listPinnedApps()).toEqual([]);

    // Memory-only fallback when fallbackStorage is also null
    const memStore = new TemplatePinStore({
      sanitize,
      indexedDB: null,
      fallbackStorage: null,
    });
    await memStore.pinApp({
      appName: "MemApp",
      htmlSnapshot: "<p>hello</p>",
      bindings: [],
    });
    expect((await memStore.getPinnedApp("MemApp"))?.appName).toBe("MemApp");
  });
});

describe("executePinnedEvent", () => {
  it("matches declarative PinBinding, executes deterministic tool in < 5ms, updates DOM root, and emits DiffOp[]", async () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <input id="calc-input" type="text" value="2 + 3 * 4" />
      <button id="btn-eq">=</button>
      <div id="calc-display">0</div>
    `;

    const template: PinnedAppTemplate = {
      appName: "Calculator",
      htmlSnapshot: root.innerHTML,
      bindings: CALC_BINDINGS,
      pinnedAt: "2026-12-06T00:00:00.000Z",
    };

    const event: UiEvent = {
      windowId: "win-calc",
      eventType: "click",
      targetId: "btn-eq",
      baseDomVersion: 1,
      formState: {},
    };

    const executeTool = vi.fn((tool: string, args: Record<string, unknown>) => {
      expect(tool).toBe("math_eval");
      expect(args).toEqual({ expression: "2 + 3 * 4" });
      return { value: 14 };
    });

    const res = await executePinnedEvent({
      template,
      event,
      root,
      executeTool,
    });

    expect(res.matched).toBe(true);
    if (!res.matched) return;

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(res.binding).toEqual(CALC_BINDINGS[0]);
    expect(res.outputText).toBe("14");
    expect(res.elapsedMs).toBeLessThan(5);
    expect(res.ops).toEqual([
      { op: "replace", targetId: "calc-display", html: "14" },
    ]);
    expect(root.querySelector("#calc-display")?.textContent).toBe("14");
  });

  it("supports host-only formState mode without root, event.value fallback, and unwrapping JSON/object scalar outputs", async () => {
    const template: PinnedAppTemplate = {
      appName: "Converter",
      htmlSnapshot: "",
      bindings: [
        {
          event: "change",
          selector: "#amount",
          tool: "convert_usd",
          argSelectors: { amount: "#amount", currency: "#currency" },
          targetSelector: "#converted-out",
        },
        {
          event: "click",
          selector: "#format-btn",
          tool: "format_summary",
          argSelectors: { raw: "#raw-input" },
          targetSelector: "#summary-out",
        },
      ],
      pinnedAt: "2026-12-06T00:00:00.000Z",
    };

    // Uses event.value for #amount (targetId) and formState for #currency
    const changeEvent: UiEvent = {
      windowId: "win-conv",
      eventType: "change",
      targetId: "amount",
      value: "100",
      baseDomVersion: 2,
      formState: { currency: "EUR" },
    };

    const res1 = await executePinnedEvent({
      template,
      event: changeEvent,
      executeTool: async (_tool, args) => {
        expect(args).toEqual({ amount: "100", currency: "EUR" });
        return JSON.stringify({ formatted: "€92.50" });
      },
    });

    expect(res1.matched).toBe(true);
    if (res1.matched) {
      expect(res1.outputText).toBe("€92.50");
      expect(res1.ops).toEqual([
        { op: "replace", targetId: "converted-out", html: "€92.50" },
      ]);
    }

    // Unwraps { result: 0 } falsy-safe and plain primitive
    const res2 = await executePinnedEvent({
      template,
      event: {
        windowId: "win-conv",
        eventType: "click",
        targetId: "format-btn",
        baseDomVersion: 2,
        formState: { "raw-input": "zero" },
      },
      executeTool: () => ({ result: 0 }),
    });

    expect(res2.matched).toBe(true);
    if (res2.matched) {
      expect(res2.outputText).toBe("0");
      expect(res2.ops).toEqual([
        { op: "replace", targetId: "summary-out", html: "0" },
      ]);
    }
  });

  it("matches selectors via .matches() and root-scoped .closest(), resolves checkbox/select/textarea/textContent args, emits setAttr for input targets, and HTML-escapes replace output", async () => {
    const outerWrapper = document.createElement("div");
    outerWrapper.className = "outside-action";
    const root = document.createElement("div");
    root.innerHTML = `
      <input id="flag-box" type="checkbox" checked />
      <select id="mode-sel">
        <option value="fast">Fast</option>
        <option value="accurate" selected>Accurate</option>
      </select>
      <textarea id="note-area">Line 1</textarea>
      <span id="badge-label">Beta</span>
      <button id="run-btn" data-action="run"><span id="run-icon">Go</span></button>
      <input id="input-out" type="text" value="" />
      <div id="html-out"></div>
    `;
    outerWrapper.appendChild(root);

    const template: PinnedAppTemplate = {
      appName: "Inspector",
      htmlSnapshot: root.innerHTML,
      bindings: [
        {
          // Should NOT match .outside-action above root!
          event: "click",
          selector: ".outside-action",
          tool: "should_not_run",
          argSelectors: {},
          targetSelector: "#html-out",
        },
        {
          event: "click",
          selector: '[data-action="run"]',
          tool: "run_inspection",
          argSelectors: {
            flag: "#flag-box",
            mode: "#mode-sel",
            note: "#note-area",
            badge: "#badge-label",
          },
          targetSelector: "#input-out",
        },
        {
          event: "submit",
          selector: "#run-btn",
          tool: "render_raw",
          argSelectors: {},
          targetSelector: "#html-out",
        },
      ],
      pinnedAt: "2026-12-06T00:00:00.000Z",
    };

    const res = await executePinnedEvent({
      template,
      root,
      event: {
        windowId: "win-1",
        eventType: "click",
        targetId: "run-icon",
        baseDomVersion: 1,
        formState: {},
      },
      executeTool: (tool, args) => {
        expect(tool).toBe("run_inspection");
        expect(args).toEqual({
          flag: true,
          mode: "accurate",
          note: "Line 1",
          badge: "Beta",
        });
        return '<safe> & "quoted"';
      },
    });

    expect(res.matched).toBe(true);
    if (res.matched) {
      expect(res.ops).toEqual([
        {
          op: "setAttr",
          targetId: "input-out",
          name: "value",
          value: '<safe> & "quoted"',
        },
      ]);
      expect((root.querySelector("#input-out") as HTMLInputElement).value).toBe(
        '<safe> & "quoted"'
      );
    }

    // Verify HTML-escaping for non-input replace target
    const resHtml = await executePinnedEvent({
      template,
      root,
      event: {
        windowId: "win-1",
        eventType: "submit",
        targetId: "run-btn",
        baseDomVersion: 1,
        formState: {},
      },
      executeTool: () => "<script>alert(1)</script> & 'ok'",
    });

    expect(resHtml.matched).toBe(true);
    if (resHtml.matched) {
      expect(resHtml.ops).toEqual([
        {
          op: "replace",
          targetId: "html-out",
          html: "&lt;script&gt;alert(1)&lt;/script&gt; &amp; &#39;ok&#39;",
        },
      ]);
      const htmlOut = root.querySelector("#html-out")!;
      expect(htmlOut.querySelector("script")).toBeNull();
      expect(htmlOut.textContent).toBe("<script>alert(1)</script> & 'ok'");
    }
  });

  it("returns { matched: false } without invoking executeTool when no PinBinding matches", async () => {
    const template: PinnedAppTemplate = {
      appName: "Calculator",
      htmlSnapshot: '<button id="btn-eq">=</button><button id="btn-llm">Ask AI</button>',
      bindings: CALC_BINDINGS,
      pinnedAt: "2026-12-06T00:00:00.000Z",
    };

    const executeTool = vi.fn();

    const unmatchedTarget = await executePinnedEvent({
      template,
      event: {
        windowId: "win-calc",
        eventType: "click",
        targetId: "btn-llm",
        baseDomVersion: 1,
        formState: {},
      },
      executeTool,
    });
    expect(unmatchedTarget).toEqual({ matched: false });

    const unmatchedEventType = await executePinnedEvent({
      template,
      event: {
        windowId: "win-calc",
        eventType: "input",
        targetId: "btn-eq",
        baseDomVersion: 1,
        formState: {},
      },
      executeTool,
    });
    expect(unmatchedEventType).toEqual({ matched: false });
    expect(executeTool).not.toHaveBeenCalled();
  });
});
