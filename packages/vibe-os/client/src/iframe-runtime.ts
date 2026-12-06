import type { DiffOp, UiEvent } from "@self-evolving/vibe-os-shared";
import { applyDiffOps, collectFormState } from "./apply-diff-ops.js";
import { buildSandboxCsp, sanitizeDiffOps, sanitizeHtml } from "./sanitizer.js";

export type IframeToHostMessage =
  | {
      type: "bridge_ready";
      windowId: string;
      sessionNonce: string;
    }
  | {
      type: "focus";
      windowId: string;
      sessionNonce: string;
    }
  | {
      type: "ui_event";
      windowId: string;
      sessionNonce: string;
      event: UiEvent;
    }
  | {
      type: "ops_applied";
      windowId: string;
      sessionNonce: string;
      upToDomVersion: number;
    };

export type HostToIframeMessage =
  | {
      type: "bridge_init";
      windowId: string;
      sessionNonce: string;
    }
  | {
      type: "apply_ops";
      windowId: string;
      sessionNonce: string;
      targetDomVersion: number;
      ops: DiffOp[];
    }
  | {
      type: "replace_html";
      windowId: string;
      sessionNonce: string;
      domVersion: number;
      html: string;
    };

export interface MountIframeRuntimeOptions {
  root: Element;
  windowId: string;
  sessionNonce: string;
  initialDomVersion?: number;
  targetWindow?: Window;
  parentWindow?: Window;
  sanitize?: (html: string) => string;
}

export interface MountedIframeRuntime {
  getDomVersion: () => number;
  getPort: () => MessagePort | null;
  dispose: () => void;
}

export interface BuildIframeBridgeScriptOptions {
  windowId: string;
  sessionNonce: string;
  initialDomVersion?: number;
  rootId?: string;
}

export interface BuildIframeSrcDocOptions {
  windowId: string;
  sessionNonce: string;
  cspNonce: string;
  sanitizedHtml: string;
  initialDomVersion?: number;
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

function findNearestElementWithId(target: EventTarget | null, boundary: Element): Element | null {
  let node: Element | null = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node.id) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function extractControlValue(el: Element): { value?: string; checked?: boolean } {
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

function isVerifiedEnvelope(
  data: unknown,
  windowId: string,
  sessionNonce: string
): data is Record<string, unknown> {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const record = data as Record<string, unknown>;
  return record.windowId === windowId && record.sessionNonce === sessionNonce;
}

/**
 * Attaches the VibeOS iframe runtime directly to a DOM root element (reusing `applyDiffOps`
 * and `collectFormState`) and communicates with the host via MessageChannel / postMessage.
 */
export function mountIframeRuntime(options: MountIframeRuntimeOptions): MountedIframeRuntime {
  const {
    root,
    windowId,
    sessionNonce,
    initialDomVersion = 0,
    targetWindow = globalThis.window,
    sanitize = sanitizeHtml,
  } = options;
  const parentWindow = options.parentWindow ?? targetWindow.parent;

  let currentDomVersion = initialDomVersion;
  let activePort: MessagePort | null = null;
  let disposed = false;

  const closeActivePort = (): void => {
    if (!activePort) {
      return;
    }
    activePort.onmessage = null;
    activePort.close?.();
    activePort = null;
  };

  const postToHost = (message: IframeToHostMessage): void => {
    if (disposed) {
      return;
    }
    if (activePort) {
      activePort.postMessage(message);
      return;
    }
    parentWindow?.postMessage(message, "*");
  };

  const emitUiEvent = (eventType: UiEvent["eventType"], target: EventTarget | null): void => {
    const idEl = findNearestElementWithId(target, root);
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
      baseDomVersion: currentDomVersion,
      formState: collectFormState(root),
    };
    postToHost({
      type: "ui_event",
      windowId,
      sessionNonce,
      event,
    });
  };

  const handleIncomingMessage = (data: unknown, ports?: readonly MessagePort[]): void => {
    if (disposed || !isVerifiedEnvelope(data, windowId, sessionNonce)) {
      return;
    }

    const msgType = data.type;
    if (msgType === "bridge_init") {
      const transferredPort = ports?.[0];
      if (transferredPort) {
        closeActivePort();
        activePort = transferredPort;
        activePort.onmessage = (portEvent: MessageEvent) => {
          handleIncomingMessage(portEvent.data, portEvent.ports);
        };
        activePort.start?.();
      }
      postToHost({
        type: "bridge_ready",
        windowId,
        sessionNonce,
      });
      return;
    }

    if (msgType === "apply_ops") {
      const targetDomVersion = data.targetDomVersion;
      const rawOps = data.ops;
      if (
        typeof targetDomVersion !== "number" ||
        !Number.isInteger(targetDomVersion) ||
        targetDomVersion <= currentDomVersion ||
        !Array.isArray(rawOps)
      ) {
        return;
      }

      const safeOps = sanitizeDiffOps(rawOps as DiffOp[]);
      applyDiffOps(root, safeOps, {
        sanitizeHtml: sanitize,
        enforceSafeAttrs: true,
      });
      currentDomVersion = targetDomVersion;
      postToHost({
        type: "ops_applied",
        windowId,
        sessionNonce,
        upToDomVersion: currentDomVersion,
      });
      return;
    }

    if (msgType === "replace_html") {
      const nextDomVersion = data.domVersion;
      const html = data.html;
      if (
        typeof html !== "string" ||
        typeof nextDomVersion !== "number" ||
        !Number.isInteger(nextDomVersion) ||
        nextDomVersion < currentDomVersion
      ) {
        return;
      }
      root.innerHTML = sanitize(html);
      currentDomVersion = nextDomVersion;
    }
  };

  const handleWindowMessage = (event: MessageEvent): void => {
    handleIncomingMessage(event.data, event.ports);
  };

  const handlePointerDown = (): void => {
    postToHost({
      type: "focus",
      windowId,
      sessionNonce,
    });
  };

  const handleClick = (event: Event): void => {
    if (event.target instanceof Element && event.target.closest("a[href]")) {
      event.preventDefault();
    }
    if (isIgnoredClickTarget(event.target)) {
      return;
    }
    emitUiEvent("click", event.target);
  };

  const handleSubmit = (event: Event): void => {
    event.preventDefault();
    emitUiEvent("submit", event.target);
  };

  const handleChange = (event: Event): void => {
    emitUiEvent("change", event.target);
  };

  root.addEventListener("pointerdown", handlePointerDown);
  root.addEventListener("click", handleClick);
  root.addEventListener("submit", handleSubmit);
  root.addEventListener("change", handleChange);
  targetWindow.addEventListener("message", handleWindowMessage);

  postToHost({
    type: "bridge_ready",
    windowId,
    sessionNonce,
  });

  return {
    getDomVersion: () => currentDomVersion,
    getPort: () => activePort,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      root.removeEventListener("pointerdown", handlePointerDown);
      root.removeEventListener("click", handleClick);
      root.removeEventListener("submit", handleSubmit);
      root.removeEventListener("change", handleChange);
      targetWindow.removeEventListener("message", handleWindowMessage);
      closeActivePort();
    },
  };
}

function safeJsLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Generates a self-contained inline JavaScript bridge (zero imports, built as a clean string)
 * to execute inside a sandboxed `srcDoc` iframe under a strict CSP nonce.
 */
export function buildIframeBridgeScript(options: BuildIframeBridgeScriptOptions): string {
  const {
    windowId,
    sessionNonce,
    initialDomVersion = 0,
    rootId = "vibe-app-root",
  } = options;
  const safeInitialVersion =
    Number.isInteger(initialDomVersion) && initialDomVersion >= 0 ? initialDomVersion : 0;

  return [
    "(function() {",
    "  'use strict';",
    `  var WINDOW_ID = ${safeJsLiteral(windowId)};`,
    `  var SESSION_NONCE = ${safeJsLiteral(sessionNonce)};`,
    `  var ROOT_ID = ${safeJsLiteral(rootId)};`,
    `  var currentDomVersion = ${safeInitialVersion};`,
    "  var activePort = null;",
    "  var IGNORED_CLICK_TYPES = { text: true, search: true, email: true, number: true };",
    '  var SAFE_ATTR_EXACT = { "class": true, value: true, checked: true, disabled: true, placeholder: true, title: true };',
    "  var FORBID_TAGS = { form: true, base: true, meta: true, link: true, iframe: true, object: true, embed: true, script: true, template: true, svg: true, style: true };",
    '  var FORBID_ATTRS = { formaction: true, "xlink:href": true, srcdoc: true, action: true, method: true, poster: true, background: true, dynsrc: true, lowsrc: true };',
    "",
    "  function getRoot() {",
    "    return document.getElementById(ROOT_ID);",
    "  }",
    "",
    "  function postToHost(msg) {",
    "    if (activePort) {",
    "      activePort.postMessage(msg);",
    "      return;",
    "    }",
    "    if (window.parent) {",
    '      window.parent.postMessage(msg, "*");',
    "    }",
    "  }",
    "",
    "  function escapeSelectorId(id) {",
    '    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {',
    "      return CSS.escape(id);",
    "    }",
    '    var out = "";',
    "    for (var i = 0; i < id.length; i += 1) {",
    "      var ch = id.charAt(i);",
    "      var code = id.charCodeAt(i);",
    "      if (code === 0) {",
    '        out += "\\uFFFD";',
    "      } else if ((code >= 1 && code <= 31) || code === 127 || (i === 0 && code >= 48 && code <= 57) || (i === 1 && code >= 48 && code <= 57 && id.charCodeAt(0) === 45)) {",
    '        out += "\\\\" + code.toString(16) + " ";',
    "      } else if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95 || code >= 128) {",
    "        out += ch;",
    "      } else {",
    '        out += "\\\\" + ch;',
    "      }",
    "    }",
    "    return out;",
    "  }",
    "",
    "  function isSafeAttrName(name) {",
    '    if (typeof name !== "string") return false;',
    "    var lower = name.trim().toLowerCase();",
    "    if (!lower) return false;",
    "    if (SAFE_ATTR_EXACT[lower]) return true;",
    "    if (/^aria-[a-z0-9-]+$/.test(lower)) return true;",
    "    if (/^data-[a-z0-9-]+$/.test(lower)) return true;",
    "    return false;",
    "  }",
    "",
    "  function sanitizeFragment(html) {",
    '    if (typeof html !== "string" || typeof DOMParser !== "function") return "";',
    '    var doc = new DOMParser().parseFromString(html, "text/html");',
    "    if (!doc || !doc.body) return \"\";",
    '    var nodes = Array.prototype.slice.call(doc.body.querySelectorAll("*"));',
    "    for (var i = 0; i < nodes.length; i += 1) {",
    "      var el = nodes[i];",
    "      if (!el) continue;",
    "      var tag = el.tagName ? el.tagName.toLowerCase() : \"\";",
    "      if (FORBID_TAGS[tag]) {",
    "        el.remove();",
    "        continue;",
    "      }",
    "      var attrs = el.attributes;",
    "      for (var j = attrs.length - 1; j >= 0; j -= 1) {",
    "        var attr = attrs[j];",
    "        var attrLower = attr.name.toLowerCase();",
    '        if (attrLower.indexOf("on") === 0 || FORBID_ATTRS[attrLower]) {',
    "          el.removeAttribute(attr.name);",
    "          continue;",
    "        }",
    '        if (attrLower === "href" || attrLower === "src" || attrLower === "data") {',
    '          var cleaned = String(attr.value).replace(/[\\u0000-\\u0020]+/g, "").toLowerCase();',
    '          var isDangerousData = cleaned.indexOf("data:") === 0 && (attrLower !== "src" || /^data:(?:text\\/html|application\\/|image\\/svg)/i.test(cleaned));',
    '          if (cleaned.indexOf("javascript:") === 0 || cleaned.indexOf("vbscript:") === 0 || isDangerousData) {',
    "            el.removeAttribute(attr.name);",
    "          }",
    "        }",
    "      }",
    "    }",
    "    return doc.body.innerHTML;",
    "  }",
    "",
    "  function toBool(value) {",
    '    if (typeof value === "boolean") return value;',
    "    var norm = String(value).trim().toLowerCase();",
    '    return norm !== "false" && norm !== "0" && norm !== "";',
    "  }",
    "",
    "  function applySetAttr(el, name, value) {",
    "    var lower = name.trim().toLowerCase();",
    '    if (lower === "value") {',
    "      var strVal = String(value);",
    "      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {",
    "        el.value = strVal;",
    "      }",
    '      el.setAttribute("value", strVal);',
    "      return;",
    "    }",
    '    if (lower === "checked") {',
    "      var checkedVal = toBool(value);",
    "      if (el instanceof HTMLInputElement) {",
    "        el.checked = checkedVal;",
    "      }",
    "      if (checkedVal) {",
    '        el.setAttribute("checked", "");',
    "      } else {",
    '        el.removeAttribute("checked");',
    "      }",
    "      return;",
    "    }",
    '    if (lower === "disabled") {',
    "      var disabledVal = toBool(value);",
    "      if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el instanceof HTMLFieldSetElement || el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {",
    "        el.disabled = disabledVal;",
    "      }",
    "      if (disabledVal) {",
    '        el.setAttribute("disabled", "");',
    "      } else {",
    '        el.removeAttribute("disabled");',
    "      }",
    "      return;",
    "    }",
    '    if (typeof value === "boolean") {',
    "      if (value) {",
    '        el.setAttribute(name, "");',
    "      } else {",
    "        el.removeAttribute(name);",
    "      }",
    "      return;",
    "    }",
    "    el.setAttribute(name, String(value));",
    "  }",
    "",
    "  function applyOps(root, ops) {",
    "    for (var i = 0; i < ops.length; i += 1) {",
    "      var op = ops[i];",
    '      if (!op || typeof op.targetId !== "string") continue;',
    "      var target = null;",
    "      try {",
    '        target = root.querySelector("#" + escapeSelectorId(op.targetId));',
    "      } catch (_err) {",
    "        target = null;",
    "      }",
    "      if (!target) continue;",
    '      if (op.op === "replace" && typeof op.html === "string") {',
    "        target.innerHTML = sanitizeFragment(op.html);",
    '      } else if (op.op === "append" && typeof op.html === "string") {',
    '        target.insertAdjacentHTML("beforeend", sanitizeFragment(op.html));',
    '      } else if (op.op === "remove") {',
    "        target.remove();",
    '      } else if (op.op === "setAttr" && typeof op.name === "string" && isSafeAttrName(op.name)) {',
    "        applySetAttr(target, op.name, op.value);",
    "      }",
    "    }",
    "  }",
    "",
    "  function collectFormState(root) {",
    "    var state = {};",
    '    var controls = root.querySelectorAll("input[id], textarea[id], select[id]");',
    "    for (var i = 0; i < controls.length; i += 1) {",
    "      var el = controls[i];",
    "      var id = el.id;",
    "      if (!id) continue;",
    "      if (el instanceof HTMLInputElement) {",
    '        var inputType = (el.type || "text").toLowerCase();',
    '        if (inputType === "checkbox" || inputType === "radio") {',
    "          state[id] = el.checked;",
    "        } else {",
    "          state[id] = el.value;",
    "        }",
    "      } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {",
    "        state[id] = el.value;",
    "      }",
    "    }",
    "    return state;",
    "  }",
    "",
    "  function findNearestElementWithId(target, root) {",
    "    var node = target instanceof Element ? target : null;",
    "    while (node && node !== root) {",
    "      if (node.id) return node;",
    "      node = node.parentElement;",
    "    }",
    "    return null;",
    "  }",
    "",
    "  function isIgnoredClickTarget(target) {",
    "    if (!(target instanceof Element)) return false;",
    "    if (target instanceof HTMLTextAreaElement) return true;",
    "    if (target instanceof HTMLInputElement) {",
    '      return !!IGNORED_CLICK_TYPES[(target.type || "text").toLowerCase()];',
    "    }",
    "    return false;",
    "  }",
    "",
    "  function emitUiEvent(root, eventType, target) {",
    "    var idEl = findNearestElementWithId(target, root);",
    "    if (!idEl) return;",
    "    var payload = {",
    "      windowId: WINDOW_ID,",
    "      eventType: eventType,",
    "      targetId: idEl.id,",
    "      targetTag: idEl.tagName.toLowerCase(),",
    "      baseDomVersion: currentDomVersion,",
    "      formState: collectFormState(root)",
    "    };",
    "    if (idEl instanceof HTMLInputElement) {",
    '      var inputType = (idEl.type || "text").toLowerCase();',
    "      payload.value = idEl.value;",
    '      if (inputType === "checkbox" || inputType === "radio") {',
    "        payload.checked = idEl.checked;",
    "      }",
    "    } else if (idEl instanceof HTMLTextAreaElement || idEl instanceof HTMLSelectElement) {",
    "      payload.value = idEl.value;",
    "    }",
    "    postToHost({",
    '      type: "ui_event",',
    "      windowId: WINDOW_ID,",
    "      sessionNonce: SESSION_NONCE,",
    "      event: payload",
    "    });",
    "  }",
    "",
    "  function handleMessage(data, ports) {",
    '    if (!data || typeof data !== "object") return;',
    "    if (data.windowId !== WINDOW_ID || data.sessionNonce !== SESSION_NONCE) return;",
    '    if (data.type === "bridge_init") {',
    "      if (ports && ports[0]) {",
    "        if (activePort) {",
    "          activePort.onmessage = null;",
    '          if (typeof activePort.close === "function") activePort.close();',
    "        }",
    "        activePort = ports[0];",
    "        activePort.onmessage = function(ev) { handleMessage(ev.data, ev.ports); };",
    '        if (typeof activePort.start === "function") activePort.start();',
    "      }",
    '      postToHost({ type: "bridge_ready", windowId: WINDOW_ID, sessionNonce: SESSION_NONCE });',
    "      return;",
    "    }",
    "    var root = getRoot();",
    "    if (!root) return;",
    '    if (data.type === "apply_ops") {',
    '      if (typeof data.targetDomVersion !== "number" || Math.floor(data.targetDomVersion) !== data.targetDomVersion || data.targetDomVersion <= currentDomVersion || !Array.isArray(data.ops)) {',
    "        return;",
    "      }",
    "      applyOps(root, data.ops);",
    "      currentDomVersion = data.targetDomVersion;",
    '      postToHost({ type: "ops_applied", windowId: WINDOW_ID, sessionNonce: SESSION_NONCE, upToDomVersion: currentDomVersion });',
    "      return;",
    "    }",
    '    if (data.type === "replace_html") {',
    '      if (typeof data.html !== "string" || typeof data.domVersion !== "number" || Math.floor(data.domVersion) !== data.domVersion || data.domVersion < currentDomVersion) {',
    "        return;",
    "      }",
    "      root.innerHTML = sanitizeFragment(data.html);",
    "      currentDomVersion = data.domVersion;",
    "    }",
    "  }",
    "",
    "  function attachRoot(root) {",
    '    root.addEventListener("pointerdown", function() {',
    '      postToHost({ type: "focus", windowId: WINDOW_ID, sessionNonce: SESSION_NONCE });',
    "    });",
    '    root.addEventListener("click", function(e) {',
    '      if (e.target instanceof Element && e.target.closest("a[href]")) {',
    "        e.preventDefault();",
    "      }",
    "      if (isIgnoredClickTarget(e.target)) return;",
    '      emitUiEvent(root, "click", e.target);',
    "    });",
    '    root.addEventListener("submit", function(e) {',
    "      e.preventDefault();",
    '      emitUiEvent(root, "submit", e.target);',
    "    });",
    '    root.addEventListener("change", function(e) {',
    '      emitUiEvent(root, "change", e.target);',
    "    });",
    "  }",
    "",
    "  function init() {",
    '    window.addEventListener("message", function(e) {',
    "      handleMessage(e.data, e.ports);",
    "    });",
    "    var root = getRoot();",
    "    if (root) {",
    "      attachRoot(root);",
    '      postToHost({ type: "bridge_ready", windowId: WINDOW_ID, sessionNonce: SESSION_NONCE });',
    "    } else {",
    '      document.addEventListener("DOMContentLoaded", function() {',
    "        var loadedRoot = getRoot();",
    "        if (loadedRoot) attachRoot(loadedRoot);",
    '        postToHost({ type: "bridge_ready", windowId: WINDOW_ID, sessionNonce: SESSION_NONCE });',
    "      });",
    "    }",
    "  }",
    "",
    "  init();",
    "})();",
  ].join("\n");
}

/**
 * Generates the full sandboxed `srcDoc` HTML document with strict CSP and nonced inline bridge script.
 */
export function buildIframeSrcDoc(options: BuildIframeSrcDocOptions): string {
  const {
    windowId,
    sessionNonce,
    cspNonce,
    sanitizedHtml,
    initialDomVersion = 0,
  } = options;
  const csp = buildSandboxCsp(cspNonce);
  const bridgeScript = buildIframeBridgeScript({
    windowId,
    sessionNonce,
    initialDomVersion,
  });

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '  <meta charset="utf-8">',
    `  <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`,
    "  <style>html, body { margin: 0; padding: 0; height: 100%; background: #ffffff; color: #111111; font-family: system-ui, sans-serif; } #vibe-app-root { min-height: 100%; box-sizing: border-box; }</style>",
    "</head>",
    "<body>",
    `  <div id="vibe-app-root">${sanitizedHtml}</div>`,
    `  <script nonce="${escapeHtmlAttr(cspNonce)}">${bridgeScript}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
