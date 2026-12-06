import {
  PinnedAppTemplateSchema,
  type DiffOp,
  type PinBinding,
  type PinnedAppTemplate,
  type UiEvent,
} from "@self-evolving/vibe-os-shared";
import { applyDiffOps, escapeSelectorId } from "./apply-diff-ops.js";

export const DEFAULT_PIN_DB_NAME = "vibe-os-pins";
export const DEFAULT_PIN_STORE_NAME = "templates";
export const DEFAULT_PIN_STORAGE_KEY = "vibe-os:pins:v1";

export interface TemplatePinStoreOptions {
  sanitize: (html: string) => string;
  indexedDB?: IDBFactory | null;
  dbName?: string;
  storeName?: string;
  fallbackStorage?: Storage | null;
  storageKey?: string;
}

export interface PinAppInput {
  appName: string;
  icon?: string;
  htmlSnapshot: string;
  bindings: PinBinding[];
  pinnedAt?: string;
}

export type PinToolExecutor = (
  tool: string,
  args: Record<string, unknown>
) => Promise<unknown> | unknown;

export interface ExecutePinnedEventOptions {
  template: PinnedAppTemplate;
  event: UiEvent;
  root?: Element | null;
  executeTool: PinToolExecutor;
}

export type PinnedEventResult =
  | {
      matched: true;
      binding: PinBinding;
      outputText: string;
      ops: DiffOp[];
      elapsedMs: number;
    }
  | { matched: false };

function resolveDefaultIndexedDb(): IDBFactory | null {
  try {
    if (typeof globalThis !== "undefined" && "indexedDB" in globalThis) {
      return globalThis.indexedDB ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return globalThis.localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

function cloneBinding(binding: PinBinding): PinBinding {
  return {
    event: binding.event,
    selector: binding.selector,
    tool: binding.tool,
    argSelectors: { ...binding.argSelectors },
    targetSelector: binding.targetSelector,
  };
}

function cloneTemplate(tpl: PinnedAppTemplate, htmlSnapshot = tpl.htmlSnapshot): PinnedAppTemplate {
  return {
    appName: tpl.appName,
    ...(tpl.icon !== undefined ? { icon: tpl.icon } : {}),
    htmlSnapshot,
    bindings: tpl.bindings.map(cloneBinding),
    pinnedAt: tpl.pinnedAt,
  };
}

/**
 * Browser-persistent store for pinned VibeOS app templates (HTML snapshots + declarative PinBindings).
 * Always sanitizes htmlSnapshot on save (pinApp) AND re-sanitizes on every load (getPinnedApp / listPinnedApps).
 */
export class TemplatePinStore {
  private readonly sanitize: (html: string) => string;
  private readonly idbFactory: IDBFactory | null;
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly fallbackStorage: Storage | null;
  private readonly storageKey: string;
  private readonly memoryFallback = new Map<string, PinnedAppTemplate>();

  private dbInstance: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private openEpoch = 0;

  constructor(options: TemplatePinStoreOptions) {
    if (typeof options?.sanitize !== "function") {
      throw new TypeError("TemplatePinStore requires a sanitize function.");
    }
    this.sanitize = options.sanitize;
    this.idbFactory =
      options.indexedDB === undefined ? resolveDefaultIndexedDb() : options.indexedDB;
    this.dbName = options.dbName ?? DEFAULT_PIN_DB_NAME;
    this.storeName = options.storeName ?? DEFAULT_PIN_STORE_NAME;
    this.fallbackStorage =
      options.fallbackStorage === undefined
        ? resolveDefaultStorage()
        : options.fallbackStorage;
    this.storageKey = options.storageKey ?? DEFAULT_PIN_STORAGE_KEY;
  }

  private sanitizeTemplate(tpl: PinnedAppTemplate): PinnedAppTemplate {
    return cloneTemplate(tpl, this.sanitize(tpl.htmlSnapshot));
  }

  private openDatabase(): Promise<IDBDatabase> {
    if (this.dbInstance) {
      return Promise.resolve(this.dbInstance);
    }
    if (this.dbPromise) {
      return this.dbPromise;
    }
    if (!this.idbFactory) {
      return Promise.reject(new Error("IndexedDB is unavailable."));
    }

    const idb = this.idbFactory;
    const epoch = this.openEpoch;

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = idb.open(this.dbName, 1);
      } catch (err) {
        this.dbPromise = null;
        reject(err);
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: "appName" });
        }
      };

      req.onerror = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(req.error ?? new Error(`Failed to open IndexedDB "${this.dbName}".`));
      };

      req.onblocked = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(new Error(`Opening IndexedDB "${this.dbName}" was blocked.`));
      };

      req.onsuccess = () => {
        const db = req.result;
        if (epoch !== this.openEpoch) {
          db.close();
          if (this.dbPromise === promise) {
            this.dbPromise = null;
          }
          reject(new Error("TemplatePinStore was closed while opening."));
          return;
        }
        db.onversionchange = () => {
          db.close();
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        db.onclose = () => {
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        this.dbInstance = db;
        resolve(db);
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  private loadFallbackMap(): Map<string, unknown> {
    if (this.fallbackStorage === null) {
      return new Map(this.memoryFallback);
    }

    let raw: string | null = null;
    try {
      raw = this.fallbackStorage.getItem(this.storageKey);
    } catch {
      return new Map(this.memoryFallback);
    }

    if (!raw) {
      return new Map();
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return new Map();
      }
      return new Map(Object.entries(parsed as Record<string, unknown>));
    } catch {
      return new Map();
    }
  }

  private saveFallbackMap(entries: Map<string, unknown>): void {
    if (this.fallbackStorage === null) {
      this.memoryFallback.clear();
      for (const [key, value] of entries) {
        const parsed = PinnedAppTemplateSchema.safeParse(value);
        if (parsed.success) {
          this.memoryFallback.set(key, parsed.data);
        }
      }
      return;
    }

    const record: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      record[key] = value;
    }
    this.fallbackStorage.setItem(this.storageKey, JSON.stringify(record));
  }

  async pinApp(input: PinAppInput): Promise<PinnedAppTemplate> {
    const sanitizedHtml = this.sanitize(input.htmlSnapshot);
    const validated = PinnedAppTemplateSchema.parse({
      appName: input.appName,
      ...(input.icon !== undefined ? { icon: input.icon } : {}),
      htmlSnapshot: sanitizedHtml,
      bindings: input.bindings,
      pinnedAt: input.pinnedAt ?? new Date().toISOString(),
    });

    if (this.idbFactory === null) {
      const entries = this.loadFallbackMap();
      entries.set(validated.appName, validated);
      this.saveFallbackMap(entries);
    } else {
      const db = await this.openDatabase();
      const tx = db.transaction(this.storeName, "readwrite");
      const done = txComplete(tx);
      tx.objectStore(this.storeName).put(validated);
      await done;
    }

    return cloneTemplate(validated);
  }

  async getPinnedApp(appName: string): Promise<PinnedAppTemplate | null> {
    if (!appName) {
      return null;
    }

    let raw: unknown;
    if (this.idbFactory === null) {
      raw = this.loadFallbackMap().get(appName);
    } else {
      const db = await this.openDatabase();
      const tx = db.transaction(this.storeName, "readonly");
      raw = await requestToPromise<unknown>(tx.objectStore(this.storeName).get(appName));
    }

    if (raw === undefined || raw === null) {
      return null;
    }

    const parsed = PinnedAppTemplateSchema.safeParse(raw);
    if (!parsed.success) {
      return null;
    }

    return this.sanitizeTemplate(parsed.data);
  }

  async listPinnedApps(): Promise<PinnedAppTemplate[]> {
    let rawItems: unknown[];
    if (this.idbFactory === null) {
      rawItems = Array.from(this.loadFallbackMap().values());
    } else {
      const db = await this.openDatabase();
      const tx = db.transaction(this.storeName, "readonly");
      rawItems = await requestToPromise<unknown[]>(tx.objectStore(this.storeName).getAll());
    }

    const validTemplates: PinnedAppTemplate[] = [];
    for (const item of rawItems) {
      const parsed = PinnedAppTemplateSchema.safeParse(item);
      if (parsed.success) {
        validTemplates.push(this.sanitizeTemplate(parsed.data));
      }
    }

    return validTemplates.sort((a, b) => a.appName.localeCompare(b.appName));
  }

  async unpinApp(appName: string): Promise<void> {
    if (!appName) {
      return;
    }

    if (this.idbFactory === null) {
      const entries = this.loadFallbackMap();
      if (entries.delete(appName)) {
        this.saveFallbackMap(entries);
      }
      return;
    }

    const db = await this.openDatabase();
    const tx = db.transaction(this.storeName, "readwrite");
    const done = txComplete(tx);
    tx.objectStore(this.storeName).delete(appName);
    await done;
  }

  close(): void {
    this.openEpoch += 1;
    if (this.dbInstance) {
      this.dbInstance.close();
      this.dbInstance = null;
    }
    this.dbPromise = null;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeQuerySelector(root: Element, selector: string): Element | null {
  try {
    return root.querySelector(selector);
  } catch {
    const trimmed = selector.trim();
    if (trimmed.startsWith("#") && trimmed.length > 1) {
      try {
        return root.querySelector(`#${escapeSelectorId(trimmed.slice(1))}`);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function matchesSelector(
  event: UiEvent,
  selector: string,
  root?: Element | null
): boolean {
  const trimmed = selector.trim();
  if (
    trimmed === `#${event.targetId}` ||
    trimmed === `#${escapeSelectorId(event.targetId)}`
  ) {
    return true;
  }

  if (!root) {
    return false;
  }

  const targetEl = safeQuerySelector(root, `#${escapeSelectorId(event.targetId)}`);
  if (!targetEl) {
    return false;
  }

  try {
    if (targetEl.matches(trimmed)) {
      return true;
    }
    const closest = targetEl.closest(trimmed);
    return closest !== null && root.contains(closest);
  } catch {
    return false;
  }
}

function readElementValue(el: Element): string | boolean {
  if (el instanceof HTMLInputElement) {
    const inputType = (el.type || "text").toLowerCase();
    if (inputType === "checkbox" || inputType === "radio") {
      return el.checked;
    }
    return el.value;
  }
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    return el.value;
  }
  return el.textContent ?? "";
}

function resolveBindingArgs(
  binding: PinBinding,
  event: UiEvent,
  root?: Element | null
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [argName, selector] of Object.entries(binding.argSelectors)) {
    if (root) {
      const el = safeQuerySelector(root, selector);
      if (el) {
        args[argName] = readElementValue(el);
        continue;
      }
    }

    const trimmed = selector.trim();
    const id = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
    if (Object.prototype.hasOwnProperty.call(event.formState, id)) {
      args[argName] = event.formState[id];
    } else if (id === event.targetId && event.value !== undefined) {
      args[argName] = event.value;
    } else if (id === event.targetId && event.checked !== undefined) {
      args[argName] = event.checked;
    }
  }
  return args;
}

function formatToolOutput(raw: unknown): string {
  if (raw === null || raw === undefined) {
    return "";
  }

  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        candidate = JSON.parse(trimmed);
      } catch {
        return raw;
      }
    } else {
      return raw;
    }
  }

  if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>;
    if (record.ok === false && typeof record.error === "string") {
      return `Error: ${record.error}`;
    }
    for (const key of ["value", "result", "formatted"] as const) {
      if (key in record && record[key] !== undefined && record[key] !== null) {
        return String(record[key]);
      }
    }
  }

  return typeof raw === "string" ? raw : String(raw);
}

function isFormValueControl(el: Element | null): boolean {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  );
}

function resolveTargetId(targetSelector: string, targetEl: Element | null): string {
  if (targetEl?.id) {
    return targetEl.id;
  }
  const trimmed = targetSelector.trim();
  if (trimmed.startsWith("#")) {
    return trimmed.slice(1);
  }
  return !/[\s.#\[\]:>,+~()]/.test(trimmed) ? trimmed : "";
}

/**
 * Executes a declarative PinBinding for a pinned app event without invoking the LLM.
 * Returns `{ matched: false }` when no binding matches so the caller can fall back to the LLM session.
 */
export async function executePinnedEvent(
  options: ExecutePinnedEventOptions
): Promise<PinnedEventResult> {
  const { template, event, root, executeTool } = options;

  const binding = template.bindings.find(
    (candidate) =>
      candidate.event === event.eventType &&
      matchesSelector(event, candidate.selector, root)
  );

  if (!binding) {
    return { matched: false };
  }

  const resolvedArgs = resolveBindingArgs(binding, event, root);
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const rawResult = await executeTool(binding.tool, resolvedArgs);
  const finishedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsedMs = Math.max(0, finishedAt - startedAt);

  const outputText = formatToolOutput(rawResult);
  const targetEl = root ? safeQuerySelector(root, binding.targetSelector) : null;
  const targetId = resolveTargetId(binding.targetSelector, targetEl);

  const ops: DiffOp[] = [];
  if (targetId.length > 0) {
    if (isFormValueControl(targetEl)) {
      ops.push({
        op: "setAttr",
        targetId,
        name: "value",
        value: outputText,
      });
    } else {
      ops.push({
        op: "replace",
        targetId,
        html: escapeHtml(outputText),
      });
    }
  }

  if (root && ops.length > 0) {
    applyDiffOps(root, ops, {
      sanitizeHtml: undefined,
      enforceSafeAttrs: true,
    });
  }

  return {
    matched: true,
    binding: cloneBinding(binding),
    outputText,
    ops,
    elapsedMs,
  };
}
