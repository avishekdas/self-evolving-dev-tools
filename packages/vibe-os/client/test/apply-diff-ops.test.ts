import { describe, expect, it, vi } from "vitest";
import type { DiffOp } from "@self-evolving/vibe-os-shared";
import { applyDiffOps, collectFormState, escapeSelectorId } from "../src/apply-diff-ops.js";

function makeRoot(html: string): HTMLDivElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

describe("escapeSelectorId", () => {
  it("escapes special CSS selector characters even when CSS.escape is unavailable", () => {
    const originalCss = globalThis.CSS;
    try {
      // Simulate jsdom without CSS.escape
      Object.defineProperty(globalThis, "CSS", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      const root = makeRoot('<div id="item:1.foo[bar]">hello</div>');
      const escaped = escapeSelectorId("item:1.foo[bar]");
      const found = root.querySelector(`#${escaped}`);
      expect(found?.textContent).toBe("hello");
    } finally {
      Object.defineProperty(globalThis, "CSS", {
        value: originalCss,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("applyDiffOps", () => {
  it("applies replace, append, and remove operations and reports applied/skipped counts", () => {
    const root = makeRoot(`
      <div id="header">Old Header</div>
      <ul id="list"><li id="row-1">First</li></ul>
      <div id="obsolete">Remove me</div>
    `);

    const ops: DiffOp[] = [
      { op: "replace", targetId: "header", html: "<span>New Header</span>" },
      { op: "append", targetId: "list", html: '<li id="row-2">Second</li>' },
      { op: "remove", targetId: "obsolete" },
      { op: "replace", targetId: "missing-node", html: "<p>Nope</p>" },
    ];

    const result = applyDiffOps(root, ops);

    expect(result).toEqual({ applied: 3, skipped: 1 });
    expect(root.querySelector("#header")?.innerHTML).toBe("<span>New Header</span>");
    expect(root.querySelectorAll("#list li")).toHaveLength(2);
    expect(root.querySelector("#row-2")?.textContent).toBe("Second");
    expect(root.querySelector("#obsolete")).toBeNull();
  });

  it("uses custom sanitizeHtml option for replace and append", () => {
    const root = makeRoot('<div id="box"></div>');
    const sanitizeHtml = vi.fn((html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, ""));

    const result = applyDiffOps(
      root,
      [
        { op: "replace", targetId: "box", html: "<p>Safe</p><script>alert(1)</script>" },
        { op: "append", targetId: "box", html: "<span>More</span><script>evil()</script>" },
      ],
      { sanitizeHtml }
    );

    expect(result).toEqual({ applied: 2, skipped: 0 });
    expect(sanitizeHtml).toHaveBeenCalledTimes(2);
    expect(root.querySelector("#box")?.innerHTML).toBe("<p>Safe</p><span>More</span>");
  });

  it("enforces safe attribute allowlist on setAttr by default and allows opt-out", () => {
    const root = makeRoot('<button id="btn" class="old">Save</button>');

    const blocked = applyDiffOps(root, [
      { op: "setAttr", targetId: "btn", name: "onclick", value: "alert(1)" },
      { op: "setAttr", targetId: "btn", name: "style", value: "color:red" },
      { op: "setAttr", targetId: "btn", name: "class", value: "primary" },
      { op: "setAttr", targetId: "btn", name: "aria-label", value: "Save Note" },
      { op: "setAttr", targetId: "btn", name: "data-state", value: "ready" },
    ]);

    expect(blocked).toEqual({ applied: 3, skipped: 2 });
    const btn = root.querySelector("#btn") as HTMLButtonElement;
    expect(btn.getAttribute("onclick")).toBeNull();
    expect(btn.getAttribute("style")).toBeNull();
    expect(btn.getAttribute("class")).toBe("primary");
    expect(btn.getAttribute("aria-label")).toBe("Save Note");
    expect(btn.getAttribute("data-state")).toBe("ready");

    const allowed = applyDiffOps(
      root,
      [{ op: "setAttr", targetId: "btn", name: "title", value: "Click to save" }],
      { enforceSafeAttrs: false }
    );
    expect(allowed).toEqual({ applied: 1, skipped: 0 });
    expect(btn.getAttribute("title")).toBe("Click to save");
  });

  it("synchronizes live DOM properties (.value, .checked, .disabled) on form controls (FE-2)", () => {
    const root = makeRoot(`
      <input id="note-title" type="text" value="Initial" />
      <textarea id="note-body">Old body</textarea>
      <select id="priority">
        <option value="low" selected>Low</option>
        <option value="high">High</option>
      </select>
      <input id="done-flag" type="checkbox" />
      <button id="save-btn">Save</button>
    `);

    const titleInput = root.querySelector("#note-title") as HTMLInputElement;
    const bodyArea = root.querySelector("#note-body") as HTMLTextAreaElement;
    const select = root.querySelector("#priority") as HTMLSelectElement;
    const checkbox = root.querySelector("#done-flag") as HTMLInputElement;
    const saveBtn = root.querySelector("#save-btn") as HTMLButtonElement;

    // Simulate user typing into controlled/uncontrolled live inputs first
    titleInput.value = "User typed draft";
    bodyArea.value = "User typed body";

    const result = applyDiffOps(root, [
      { op: "setAttr", targetId: "note-title", name: "value", value: "Loaded.txt" },
      { op: "setAttr", targetId: "note-body", name: "value", value: "Loaded file contents" },
      { op: "setAttr", targetId: "priority", name: "value", value: "high" },
      { op: "setAttr", targetId: "done-flag", name: "checked", value: true },
      { op: "setAttr", targetId: "save-btn", name: "disabled", value: true },
    ]);

    expect(result).toEqual({ applied: 5, skipped: 0 });
    expect(titleInput.value).toBe("Loaded.txt");
    expect(titleInput.getAttribute("value")).toBe("Loaded.txt");
    expect(bodyArea.value).toBe("Loaded file contents");
    expect(select.value).toBe("high");
    expect(checkbox.checked).toBe(true);
    expect(checkbox.hasAttribute("checked")).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.hasAttribute("disabled")).toBe(true);

    // Turning boolean attributes back off clears live properties and removes attributes
    const reset = applyDiffOps(root, [
      { op: "setAttr", targetId: "done-flag", name: "checked", value: false },
      { op: "setAttr", targetId: "save-btn", name: "disabled", value: false },
    ]);

    expect(reset).toEqual({ applied: 2, skipped: 0 });
    expect(checkbox.checked).toBe(false);
    expect(checkbox.hasAttribute("checked")).toBe(false);
    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
  });
});

describe("collectFormState", () => {
  it("collects live values for input[id], textarea[id], and select[id] and booleans for checkbox/radio", () => {
    const root = makeRoot(`
      <input id="filename" type="text" value="draft.txt" />
      <input type="text" value="no-id-ignored" />
      <textarea id="editor">Initial</textarea>
      <select id="mode">
        <option value="plain">Plain</option>
        <option value="markdown">Markdown</option>
      </select>
      <input id="wrap" type="checkbox" />
      <input id="opt-a" type="radio" name="opt" checked />
      <input id="opt-b" type="radio" name="opt" />
    `);

    const editor = root.querySelector("#editor") as HTMLTextAreaElement;
    const mode = root.querySelector("#mode") as HTMLSelectElement;
    const wrap = root.querySelector("#wrap") as HTMLInputElement;

    editor.value = "Updated note text";
    mode.value = "markdown";
    wrap.checked = true;

    expect(collectFormState(root)).toEqual({
      filename: "draft.txt",
      editor: "Updated note text",
      mode: "markdown",
      wrap: true,
      "opt-a": true,
      "opt-b": false,
    });
  });
});
