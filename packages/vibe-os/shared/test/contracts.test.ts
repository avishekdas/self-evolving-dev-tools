import { describe, expect, it } from "vitest";
import {
  CatalogAppSchema,
  DiffOpSchema,
  FilePickerRpcRequestSchema,
  FilePickerRpcResponseSchema,
  PinBindingSchema,
  PinnedAppTemplateSchema,
  UiEventSchema,
  VibeClientMessageSchema,
  VibeServerMessageSchema,
  isSafeSetAttrName,
} from "../src/index.js";

describe("@self-evolving/vibe-os-shared wire contracts", () => {
  it("validates all DiffOp variants (replace, append, setAttr, remove)", () => {
    expect(
      DiffOpSchema.parse({ op: "replace", targetId: "display", html: "<span>12</span>" })
    ).toEqual({ op: "replace", targetId: "display", html: "<span>12</span>" });

    expect(
      DiffOpSchema.parse({ op: "append", targetId: "list", html: "<li>Buy milk</li>" })
    ).toEqual({ op: "append", targetId: "list", html: "<li>Buy milk</li>" });

    expect(
      DiffOpSchema.parse({ op: "setAttr", targetId: "editor", name: "value", value: "hello" })
    ).toEqual({ op: "setAttr", targetId: "editor", name: "value", value: "hello" });

    expect(
      DiffOpSchema.parse({ op: "remove", targetId: "banner" })
    ).toEqual({ op: "remove", targetId: "banner" });

    expect(DiffOpSchema.safeParse({ op: "eval", code: "alert(1)" }).success).toBe(false);
  });

  it("validates UiEvent with baseDomVersion and formState snapshot", () => {
    const parsed = UiEventSchema.parse({
      windowId: "win-1",
      eventType: "click",
      targetId: "btn-save",
      targetTag: "BUTTON",
      baseDomVersion: 3,
      formState: {
        "notepad-text": "- Buy milk\n- Ship Vibe OS",
        "wrap-checkbox": true,
      },
    });
    expect(parsed.baseDomVersion).toBe(3);
    expect(parsed.formState["notepad-text"]).toContain("Buy milk");
    expect(parsed.formState["wrap-checkbox"]).toBe(true);
  });

  it("validates FilePickerRpc request and response envelopes", () => {
    const req = FilePickerRpcRequestSchema.parse({
      rpcId: "rpc-1",
      windowId: "win-notepad",
      toolCallId: "tc-42",
      kind: "save_file",
      suggestedFilename: "todo.md",
      content: "- Buy milk",
    });
    expect(req.kind).toBe("save_file");

    const okRes = FilePickerRpcResponseSchema.parse({
      rpcId: "rpc-1",
      windowId: "win-notepad",
      status: "ok",
      filename: "todo.md",
    });
    expect(okRes.status).toBe("ok");

    const cancelRes = FilePickerRpcResponseSchema.parse({
      rpcId: "rpc-1",
      windowId: "win-notepad",
      status: "cancelled",
    });
    expect(cancelRes.status).toBe("cancelled");
  });

  it("validates CatalogApp, PinBinding, and PinnedAppTemplate schemas", () => {
    const app = CatalogAppSchema.parse({
      id: "cat-pilot",
      name: "Cat Pilot",
      icon: "🐱",
      description: "Copilot Ultimate for Cats with treat scheduling and laser routing",
    });
    expect(app.name).toBe("Cat Pilot");

    const binding = PinBindingSchema.parse({
      event: "click",
      selector: "#btn-eq",
      tool: "math_eval",
      argSelectors: { expression: "#calc-input" },
      targetSelector: "#calc-display",
    });
    expect(binding.tool).toBe("math_eval");

    const tpl = PinnedAppTemplateSchema.parse({
      appName: "Calculator",
      icon: "🧮",
      htmlSnapshot: "<div id='calc-display'>0</div>",
      bindings: [binding],
      pinnedAt: "2026-12-06T00:00:00.000Z",
    });
    expect(tpl.bindings).toHaveLength(1);
  });

  it("validates VibeClientMessage and VibeServerMessage WS envelopes", () => {
    expect(
      VibeClientMessageSchema.parse({
        type: "open_window",
        windowId: "win-calc",
        appName: "Calculator",
        appDescription: "Classic Windows XP calculator",
      }).type
    ).toBe("open_window");

    expect(
      VibeServerMessageSchema.parse({
        type: "window_diff",
        windowId: "win-calc",
        targetDomVersion: 2,
        ops: [{ op: "replace", targetId: "display", html: "12" }],
      }).type
    ).toBe("window_diff");
  });

  it("enforces safe setAttr allowlist", () => {
    expect(isSafeSetAttrName("class")).toBe(true);
    expect(isSafeSetAttrName("value")).toBe(true);
    expect(isSafeSetAttrName("checked")).toBe(true);
    expect(isSafeSetAttrName("disabled")).toBe(true);
    expect(isSafeSetAttrName("aria-label")).toBe(true);
    expect(isSafeSetAttrName("data-state")).toBe(true);
    expect(isSafeSetAttrName("onclick")).toBe(false);
    expect(isSafeSetAttrName("onerror")).toBe(false);
    expect(isSafeSetAttrName("href")).toBe(false);
    expect(isSafeSetAttrName("src")).toBe(false);
  });
});
