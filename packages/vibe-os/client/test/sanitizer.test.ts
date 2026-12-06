import { describe, expect, it } from "vitest";
import type { DiffOp } from "@self-evolving/vibe-os-shared";
import {
  VIBE_FORBID_ATTR,
  VIBE_FORBID_TAGS,
  buildSandboxCsp,
  generateNonce,
  sanitizeDiffOps,
  sanitizeHtml,
} from "../src/sanitizer.js";

describe("sanitizer constants", () => {
  it("defines the expected forbidden tags and attributes", () => {
    expect([...VIBE_FORBID_TAGS]).toEqual([
      "form",
      "base",
      "meta",
      "link",
      "iframe",
      "object",
      "embed",
      "script",
      "template",
    ]);
    expect([...VIBE_FORBID_ATTR]).toEqual([
      "formaction",
      "xlink:href",
      "srcdoc",
      "action",
      "method",
      "poster",
      "background",
      "dynsrc",
      "lowsrc",
    ]);
  });
});

describe("sanitizeHtml", () => {
  it("preserves safe interactive HTML controls and safe attributes", () => {
    const input =
      '<div id="panel" class="box" data-mode="edit" aria-label="Editor">' +
      '<input id="note-title" type="text" value="Notes" placeholder="Title" />' +
      '<textarea id="note-body">Hello</textarea>' +
      '<button id="save" type="button">Save</button>' +
      '<a id="docs" href="https://example.com/docs">Docs</a>' +
      "</div>";

    const clean = sanitizeHtml(input);
    const container = document.createElement("div");
    container.innerHTML = clean;

    expect(container.querySelector("#panel")?.getAttribute("data-mode")).toBe("edit");
    expect(container.querySelector("#panel")?.getAttribute("aria-label")).toBe("Editor");
    expect(container.querySelector("#note-title")?.getAttribute("value")).toBe("Notes");
    expect(container.querySelector("#note-body")?.textContent).toBe("Hello");
    expect(container.querySelector("#save")?.textContent).toBe("Save");
    expect(container.querySelector("#docs")?.getAttribute("href")).toBe("https://example.com/docs");
  });

  it("blocks scripts, inline event handlers, SVG xlink:href, and javascript: URIs", () => {
    const dirty = [
      '<div id="safe">Keep</div>',
      "<script>window.__xss = 1;</script>",
      '<img id="img-err" src="https://example.com/a.png" onerror="alert(1)" onload="alert(2)" />',
      '<button id="btn-click" onclick="alert(3)">Click</button>',
      '<svg><use xlink:href="https://evil.test/sprite.svg#x"></use></svg>',
      '<a id="js-link" href="javascript:alert(4)">Bad Link</a>',
      '<a id="js-mixed" href="  JaVaScRiPt:alert(5)">Mixed Link</a>',
      '<img id="js-img" src="javascript:alert(6)" />',
    ].join("");

    const clean = sanitizeHtml(dirty);
    const container = document.createElement("div");
    container.innerHTML = clean;

    expect(container.querySelector("#safe")?.textContent).toBe("Keep");
    expect(container.querySelector("script")).toBeNull();
    expect(clean.toLowerCase()).not.toContain("javascript:");
    expect(container.querySelector("#img-err")?.getAttribute("onerror")).toBeNull();
    expect(container.querySelector("#img-err")?.getAttribute("onload")).toBeNull();
    expect(container.querySelector("#btn-click")?.getAttribute("onclick")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("use")).toBeNull();
    expect(container.querySelector("#js-link")?.hasAttribute("href")).toBe(false);
    expect(container.querySelector("#js-mixed")?.hasAttribute("href")).toBe(false);
    expect(container.querySelector("#js-img")?.hasAttribute("src")).toBe(false);
  });

  it("blocks base, meta, form, iframe, object, embed, link, template, and forbidden attributes", () => {
    const dirty = [
      '<base href="https://evil.test/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.test/">',
      '<link rel="stylesheet" href="https://evil.test/steal.css">',
      '<form id="bad-form" action="https://evil.test/collect" method="POST">',
      '<button id="submit-btn" formaction="https://evil.test/hijack">Submit</button>',
      "</form>",
      '<iframe id="nested" srcdoc="<script>alert(1)</script>"></iframe>',
      '<object data="https://evil.test/app.swf"></object>',
      '<embed src="https://evil.test/app.swf">',
      "<template><script>alert(1)</script></template>",
      '<video id="vid" poster="https://evil.test/p.jpg"></video>',
      '<table id="tbl" background="https://evil.test/bg.png"></table>',
      '<img id="legacy" dynsrc="https://evil.test/a.avi" lowsrc="https://evil.test/b.gif" />',
    ].join("");

    const clean = sanitizeHtml(dirty);
    const container = document.createElement("div");
    container.innerHTML = clean;

    expect(container.querySelector("base")).toBeNull();
    expect(container.querySelector("meta")).toBeNull();
    expect(container.querySelector("link")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("object")).toBeNull();
    expect(container.querySelector("embed")).toBeNull();
    expect(container.querySelector("template")).toBeNull();
    expect(container.querySelector("#submit-btn")?.getAttribute("formaction")).toBeNull();
    expect(container.querySelector("#vid")?.getAttribute("poster")).toBeNull();
    expect(container.querySelector("#tbl")?.getAttribute("background")).toBeNull();
    expect(container.querySelector("#legacy")?.getAttribute("dynsrc")).toBeNull();
    expect(container.querySelector("#legacy")?.getAttribute("lowsrc")).toBeNull();
  });
});

describe("sanitizeDiffOps", () => {
  it("sanitizes replace/append html, keeps remove, and drops unsafe setAttr operations", () => {
    const ops: DiffOp[] = [
      {
        op: "replace",
        targetId: "status",
        html: '<span class="ok">Done</span><script>alert(1)</script>',
      },
      {
        op: "append",
        targetId: "list",
        html: '<li id="item-1" onclick="evil()">Item</li><iframe srcdoc="x"></iframe>',
      },
      { op: "remove", targetId: "obsolete" },
      { op: "setAttr", targetId: "btn", name: "class", value: "primary" },
      { op: "setAttr", targetId: "btn", name: "aria-label", value: "Save" },
      { op: "setAttr", targetId: "btn", name: "data-step", value: "2" },
      { op: "setAttr", targetId: "btn", name: "onclick", value: "alert(1)" },
      { op: "setAttr", targetId: "btn", name: "formaction", value: "https://evil.test" },
      { op: "setAttr", targetId: "btn", name: "style", value: "position:fixed" },
      { op: "setAttr", targetId: "link", name: "href", value: "javascript:alert(1)" },
    ];

    const sanitized = sanitizeDiffOps(ops);

    expect(sanitized).toEqual([
      { op: "replace", targetId: "status", html: '<span class="ok">Done</span>' },
      { op: "append", targetId: "list", html: '<li id="item-1">Item</li>' },
      { op: "remove", targetId: "obsolete" },
      { op: "setAttr", targetId: "btn", name: "class", value: "primary" },
      { op: "setAttr", targetId: "btn", name: "aria-label", value: "Save" },
      { op: "setAttr", targetId: "btn", name: "data-step", value: "2" },
    ]);
  });
});

describe("generateNonce & buildSandboxCsp", () => {
  it("generates unique cryptographic nonces accepted by buildSandboxCsp", () => {
    const a = generateNonce();
    const b = generateNonce(24);

    expect(a).toMatch(/^[A-Za-z0-9+/_=-]+$/);
    expect(b).toMatch(/^[A-Za-z0-9+/_=-]+$/);
    expect(a.length).toBeGreaterThanOrEqual(20);
    expect(b.length).toBeGreaterThan(a.length);
    expect(a).not.toBe(b);
  });

  it("rejects non-positive or non-integer nonce byteLength", () => {
    expect(() => generateNonce(0)).toThrow();
    expect(() => generateNonce(-8)).toThrow();
    expect(() => generateNonce(1.5)).toThrow();
  });

  it("builds exact strict CSP without unsafe-inline in script-src", () => {
    const nonce = generateNonce();
    const csp = buildSandboxCsp(nonce);

    expect(csp).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'; object-src 'none'; connect-src 'none';`
    );

    const scriptSrcDirective = csp
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src"));
    expect(scriptSrcDirective).toBe(`script-src 'nonce-${nonce}'`);
    expect(scriptSrcDirective).not.toContain("'unsafe-inline'");
  });

  it("rejects malformed CSP nonces to prevent policy injection", () => {
    expect(() => buildSandboxCsp("")).toThrow();
    expect(() => buildSandboxCsp("abc def")).toThrow();
    expect(() => buildSandboxCsp("abc'; script-src 'unsafe-inline")).toThrow();
    expect(() => buildSandboxCsp("nonce<script>")).toThrow();
  });
});
