import {
  isSafeSetAttrName,
  type DiffOp,
  type FormState,
} from "@self-evolving/vibe-os-shared";

export interface ApplyDiffOpsOptions {
  sanitizeHtml?: (html: string) => string;
  enforceSafeAttrs?: boolean;
}

export interface ApplyDiffOpsResult {
  applied: number;
  skipped: number;
}

/**
 * Escapes an element ID for use inside a `#<id>` CSS selector.
 * Uses native `CSS.escape` when available and falls back to a safe
 * CSS identifier escaper for environments like jsdom where `CSS.escape` may be absent.
 */
export function escapeSelectorId(id: string): string {
  if (typeof globalThis.CSS !== "undefined" && typeof globalThis.CSS.escape === "function") {
    return globalThis.CSS.escape(id);
  }
  let result = "";
  for (let i = 0; i < id.length; i += 1) {
    const ch = id[i];
    if (ch === undefined) continue;
    const code = id.charCodeAt(i);
    if (code === 0x0000) {
      result += "\uFFFD";
    } else if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      (i === 0 && code >= 0x0030 && code <= 0x0039) ||
      (i === 1 && code >= 0x0030 && code <= 0x0039 && id.charCodeAt(0) === 0x002d)
    ) {
      result += `\\${code.toString(16)} `;
    } else if (
      (code >= 0x0030 && code <= 0x0039) ||
      (code >= 0x0041 && code <= 0x005a) ||
      (code >= 0x0061 && code <= 0x007a) ||
      code === 0x002d ||
      code === 0x005f ||
      code >= 0x0080
    ) {
      result += ch;
    } else {
      result += `\\${ch}`;
    }
  }
  return result;
}

function toBooleanAttrValue(value: string | boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "";
}

function applySetAttr(el: Element, name: string, value: string | boolean): void {
  const lower = name.trim().toLowerCase();

  if (lower === "value") {
    const strVal = String(value);
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      el.value = strVal;
    }
    el.setAttribute("value", strVal);
    return;
  }

  if (lower === "checked") {
    const boolVal = toBooleanAttrValue(value);
    if (el instanceof HTMLInputElement) {
      el.checked = boolVal;
    }
    if (boolVal) {
      el.setAttribute("checked", "");
    } else {
      el.removeAttribute("checked");
    }
    return;
  }

  if (lower === "disabled") {
    const boolVal = toBooleanAttrValue(value);
    if (
      el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLFieldSetElement ||
      el instanceof HTMLOptionElement ||
      el instanceof HTMLOptGroupElement
    ) {
      el.disabled = boolVal;
    }
    if (boolVal) {
      el.setAttribute("disabled", "");
    } else {
      el.removeAttribute("disabled");
    }
    return;
  }

  if (typeof value === "boolean") {
    if (value) {
      el.setAttribute(name, "");
    } else {
      el.removeAttribute(name);
    }
    return;
  }

  el.setAttribute(name, value);
}

/**
 * Pure shared DOM diff applier for VibeOS app surfaces (Phase A DirectSurface & Phase B SandboxFrame).
 */
export function applyDiffOps(
  root: Element,
  ops: readonly DiffOp[],
  options: ApplyDiffOpsOptions = {}
): ApplyDiffOpsResult {
  const sanitize = options.sanitizeHtml ?? ((html: string) => html);
  const enforceSafeAttrs = options.enforceSafeAttrs !== false;

  let applied = 0;
  let skipped = 0;

  for (const op of ops) {
    let target: Element | null = null;
    try {
      target = root.querySelector(`#${escapeSelectorId(op.targetId)}`);
    } catch {
      target = null;
    }

    if (!target) {
      skipped += 1;
      continue;
    }

    switch (op.op) {
      case "replace": {
        target.innerHTML = sanitize(op.html);
        applied += 1;
        break;
      }
      case "append": {
        target.insertAdjacentHTML("beforeend", sanitize(op.html));
        applied += 1;
        break;
      }
      case "remove": {
        target.remove();
        applied += 1;
        break;
      }
      case "setAttr": {
        if (enforceSafeAttrs && !isSafeSetAttrName(op.name)) {
          skipped += 1;
          break;
        }
        applySetAttr(target, op.name, op.value);
        applied += 1;
        break;
      }
    }
  }

  return { applied, skipped };
}

/**
 * Scans all `input[id], textarea[id], select[id]` inside `root` and returns a live FormState snapshot
 * (FE-2: ensures live form values are attached to every UI event so text edits are never lost).
 */
export function collectFormState(root: Element): FormState {
  const state: FormState = {};
  const controls = root.querySelectorAll("input[id], textarea[id], select[id]");

  for (const el of controls) {
    const id = el.id;
    if (!id) continue;

    if (el instanceof HTMLInputElement) {
      const inputType = el.type.toLowerCase();
      if (inputType === "checkbox" || inputType === "radio") {
        state[id] = el.checked;
      } else {
        state[id] = el.value;
      }
    } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      state[id] = el.value;
    }
  }

  return state;
}
