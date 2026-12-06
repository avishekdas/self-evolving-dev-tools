import { describe, expect, it } from "vitest";
import { extractInitialHtml, parseDiffOps } from "../src/diff-parser.js";

describe("diff-parser", () => {
  describe("parseDiffOps", () => {
    it("parses <replace id=...> with multiline HTML", () => {
      const raw = `
<replace id="counter-display">
  <span class="count">42</span>
  <small>updated</small>
</replace>
      `;

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        {
          op: "replace",
          targetId: "counter-display",
          html: '<span class="count">42</span>\n  <small>updated</small>',
        },
      ]);
    });

    it("supports target= attribute as alias for id= on replace and append", () => {
      const raw = `
<replace target="header"><h1>Title</h1></replace>
<append target="todo-list"><li id="item-2">Buy milk</li></append>
      `;

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        { op: "replace", targetId: "header", html: "<h1>Title</h1>" },
        { op: "append", targetId: "todo-list", html: '<li id="item-2">Buy milk</li>' },
      ]);
    });

    it("parses self-closing and explicit <remove> tags", () => {
      const raw = `
<remove id="banner-1" />
<remove id="banner-2"></remove>
<remove target="banner-3"/>
      `;

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        { op: "remove", targetId: "banner-1" },
        { op: "remove", targetId: "banner-2" },
        { op: "remove", targetId: "banner-3" },
      ]);
    });

    it("parses <set-attr> tags with attributes in any order", () => {
      const raw = `
<set-attr id="input-name" name="value" value="Alice" />
<set-attr name="class" value="btn active" id="submit-btn"></set-attr>
<set-attr id="agree" name="checked" value="true" />
<set-attr id="input-clear" name="value" value="" />
      `;

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        { op: "setAttr", targetId: "input-name", name: "value", value: "Alice" },
        { op: "setAttr", targetId: "submit-btn", name: "class", value: "btn active" },
        { op: "setAttr", targetId: "agree", name: "checked", value: true },
        { op: "setAttr", targetId: "input-clear", name: "value", value: "" },
      ]);
    });

    it("filters out unsafe attribute names in <set-attr>", () => {
      const raw = `
<set-attr id="btn" name="onclick" value="alert(1)" />
<set-attr id="btn" name="aria-label" value="Submit" />
      `;

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        { op: "setAttr", targetId: "btn", name: "aria-label", value: "Submit" },
      ]);
    });

    it("preserves exact document order across mixed operations and strips markdown code fences", () => {
      const raw = [
        "```xml",
        '<append id="log"><div class="entry">Step 1</div></append>',
        '<set-attr id="status" name="data-state" value="ready" />',
        '<remove id="spinner" />',
        '<replace id="summary">',
        "  <p>Done!</p>",
        "</replace>",
        "```",
      ].join("\n");

      const ops = parseDiffOps(raw);
      expect(ops).toEqual([
        { op: "append", targetId: "log", html: '<div class="entry">Step 1</div>' },
        { op: "setAttr", targetId: "status", name: "data-state", value: "ready" },
        { op: "remove", targetId: "spinner" },
        { op: "replace", targetId: "summary", html: "<p>Done!</p>" },
      ]);
    });

    it("returns an empty array when no diff tags are present", () => {
      expect(parseDiffOps("No changes needed.")).toEqual([]);
      expect(parseDiffOps("")).toEqual([]);
    });
  });

  describe("extractInitialHtml", () => {
    it("extracts HTML from ```html code fences", () => {
      const raw = "Here is your app:\n```html\n<div id=\"app\">\n  <h1>Hello</h1>\n</div>\n```\nEnjoy!";
      expect(extractInitialHtml(raw)).toBe('<div id="app">\n  <h1>Hello</h1>\n</div>');
    });

    it("extracts HTML from generic ``` code fences", () => {
      const raw = "```\n<main id=\"root\">Ready</main>\n```";
      expect(extractInitialHtml(raw)).toBe('<main id="root">Ready</main>');
    });

    it("returns trimmed raw HTML when no code fences are present", () => {
      const raw = "  <section id=\"calc\"><button id=\"b1\">1</button></section>  ";
      expect(extractInitialHtml(raw)).toBe('<section id="calc"><button id="b1">1</button></section>');
    });
  });
});
