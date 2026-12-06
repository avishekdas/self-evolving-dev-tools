import { describe, expect, it, vi } from "vitest";
import {
  parseJsonDiffOps,
  resolveJsonDiffWithRetry,
} from "../src/json-diff.js";

describe("json-diff", () => {
  describe("parseJsonDiffOps", () => {
    it("parses a valid JSON array of mixed DiffOp operations", () => {
      const raw = JSON.stringify([
        { op: "replace", targetId: "display", html: "<span>42</span>" },
        { op: "append", targetId: "log", html: "<li>Step 1</li>" },
        { op: "setAttr", targetId: "agree", name: "checked", value: true },
        { op: "setAttr", targetId: "status", name: "data-state", value: "ready" },
        { op: "remove", targetId: "spinner" },
      ]);

      const result = parseJsonDiffOps(raw);
      expect(result).toEqual({
        ok: true,
        ops: [
          { op: "replace", targetId: "display", html: "<span>42</span>" },
          { op: "append", targetId: "log", html: "<li>Step 1</li>" },
          { op: "setAttr", targetId: "agree", name: "checked", value: true },
          { op: "setAttr", targetId: "status", name: "data-state", value: "ready" },
          { op: "remove", targetId: "spinner" },
        ],
      });
    });

    it("parses an { ops: [...] } wrapper object", () => {
      const raw = JSON.stringify({
        ops: [
          { op: "replace", targetId: "counter", html: "<strong>10</strong>" },
          { op: "setAttr", targetId: "submit-btn", name: "disabled", value: false },
        ],
      });

      const result = parseJsonDiffOps(raw);
      expect(result).toEqual({
        ok: true,
        ops: [
          { op: "replace", targetId: "counter", html: "<strong>10</strong>" },
          { op: "setAttr", targetId: "submit-btn", name: "disabled", value: false },
        ],
      });
    });

    it("strips optional ```json markdown code fences", () => {
      const raw = [
        "```json",
        JSON.stringify({
          ops: [
            { op: "append", targetId: "items", html: "<li>Milk</li>" },
            { op: "setAttr", targetId: "btn", name: "aria-label", value: "Add item" },
          ],
        }),
        "```",
      ].join("\n");

      const result = parseJsonDiffOps(raw);
      expect(result).toEqual({
        ok: true,
        ops: [
          { op: "append", targetId: "items", html: "<li>Milk</li>" },
          { op: "setAttr", targetId: "btn", name: "aria-label", value: "Add item" },
        ],
      });
    });

    it("extracts JSON from prose-wrapped ```json markdown fences", () => {
      const raw = [
        "Here are the updates:",
        "```json",
        JSON.stringify([{ op: "remove", targetId: "toast" }]),
        "```",
        "Let me know if you need more changes.",
      ].join("\n");

      expect(parseJsonDiffOps(raw)).toEqual({
        ok: true,
        ops: [{ op: "remove", targetId: "toast" }],
      });
    });

    it("preserves triple backticks embedded inside valid JSON html strings", () => {
      const raw = JSON.stringify([
        { op: "replace", targetId: "preview", html: "<pre>```ts\nconst x = 1;\n```</pre>" },
      ]);

      const result = parseJsonDiffOps(raw);
      expect(result).toEqual({
        ok: true,
        ops: [
          { op: "replace", targetId: "preview", html: "<pre>```ts\nconst x = 1;\n```</pre>" },
        ],
      });
    });

    it("returns error and schema-reminding retryPrompt on malformed JSON", () => {
      const result = parseJsonDiffOps('[{"op": "replace", "targetId": "x"');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0);
        expect(result.retryPrompt).toContain(result.error);
        expect(result.retryPrompt).toContain("replace");
        expect(result.retryPrompt).toContain("append");
        expect(result.retryPrompt).toContain("setAttr");
        expect(result.retryPrompt).toContain("remove");
        expect(result.retryPrompt).toContain("aria-");
        expect(result.retryPrompt).toContain("data-");
      }
    });

    it("rejects empty or non-JSON input cleanly", () => {
      const result = parseJsonDiffOps("   ");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0);
        expect(result.retryPrompt).toContain("replace");
      }
    });

    it("rejects invalid DiffOp variants and missing required fields via Zod", () => {
      const invalidOp = parseJsonDiffOps(
        JSON.stringify([{ op: "eval", code: "alert(1)" }])
      );
      expect(invalidOp.ok).toBe(false);
      if (!invalidOp.ok) {
        expect(invalidOp.error.length).toBeGreaterThan(0);
        expect(invalidOp.retryPrompt).toContain(invalidOp.error);
        expect(invalidOp.retryPrompt).toContain("replace");
      }

      const missingField = parseJsonDiffOps(
        JSON.stringify({ ops: [{ op: "replace", targetId: "panel" }] })
      );
      expect(missingField.ok).toBe(false);
      if (!missingField.ok) {
        expect(missingField.error.toLowerCase()).toContain("html");
        expect(missingField.retryPrompt).toContain(missingField.error);
      }

      const wrongEnvelope = parseJsonDiffOps(JSON.stringify({ invalid: [] }));
      expect(wrongEnvelope.ok).toBe(false);
      if (!wrongEnvelope.ok) {
        expect(wrongEnvelope.retryPrompt).toContain("ops");
      }
    });

    it("rejects unsafe setAttr attributes like onclick, onerror, href, and src", () => {
      for (const unsafeAttr of ["onclick", "onerror", "href", "src"]) {
        const result = parseJsonDiffOps(
          JSON.stringify([
            {
              op: "setAttr",
              targetId: "btn",
              name: unsafeAttr,
              value: "javascript:alert(1)",
            },
          ])
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error).toContain(unsafeAttr);
          expect(result.retryPrompt).toContain(unsafeAttr);
          expect(result.retryPrompt).toContain("class");
          expect(result.retryPrompt).toContain("aria-*");
          expect(result.retryPrompt).toContain("data-*");
        }
      }
    });
  });

  describe("resolveJsonDiffWithRetry", () => {
    it("succeeds on the initial attempt without invoking requestRetry", async () => {
      const requestRetry = vi.fn<
        (retryPrompt: string, attempt: number) => Promise<string>
      >();

      const result = await resolveJsonDiffWithRetry({
        initialContent: JSON.stringify([
          { op: "remove", targetId: "loader" },
        ]),
        requestRetry,
      });

      expect(result).toEqual({
        ok: true,
        ops: [{ op: "remove", targetId: "loader" }],
        attempts: 1,
      });
      expect(requestRetry).not.toHaveBeenCalled();
    });

    it("recovers from malformed JSON using retryPrompt feedback", async () => {
      const requestRetry = vi
        .fn<(retryPrompt: string, attempt: number) => Promise<string>>()
        .mockResolvedValueOnce(
          '```json\n[{"op":"replace","targetId":"out","html":"<p>ok</p>"}]\n```'
        );

      const result = await resolveJsonDiffWithRetry({
        initialContent: "Here is the broken json: [ { broken",
        maxRetries: 2,
        requestRetry,
      });

      expect(result).toEqual({
        ok: true,
        ops: [{ op: "replace", targetId: "out", html: "<p>ok</p>" }],
        attempts: 2,
      });
      expect(requestRetry).toHaveBeenCalledTimes(1);
      expect(requestRetry.mock.calls[0]?.[1]).toBe(1);
      expect(requestRetry.mock.calls[0]?.[0]).toContain("replace");
    });

    it("recovers from invalid DiffOp schema errors across multiple retries", async () => {
      const requestRetry = vi
        .fn<(retryPrompt: string, attempt: number) => Promise<string>>()
        .mockResolvedValueOnce(
          JSON.stringify([{ op: "replace", targetId: "box" }])
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            ops: [{ op: "append", targetId: "box", html: "<span>fixed</span>" }],
          })
        );

      const result = await resolveJsonDiffWithRetry({
        initialContent: JSON.stringify([{ op: "eval", code: "1+1" }]),
        maxRetries: 2,
        requestRetry,
      });

      expect(result).toEqual({
        ok: true,
        ops: [{ op: "append", targetId: "box", html: "<span>fixed</span>" }],
        attempts: 3,
      });
      expect(requestRetry).toHaveBeenCalledTimes(2);
      expect(requestRetry.mock.calls[0]?.[1]).toBe(1);
      expect(requestRetry.mock.calls[1]?.[1]).toBe(2);
      expect(requestRetry.mock.calls[1]?.[0].toLowerCase()).toContain("html");
    });

    it("rejects unsafe setAttr onclick and recovers when retry uses a safe attribute", async () => {
      const requestRetry = vi
        .fn<(retryPrompt: string, attempt: number) => Promise<string>>()
        .mockResolvedValueOnce(
          JSON.stringify([
            { op: "setAttr", targetId: "btn", name: "class", value: "btn-active" },
          ])
        );

      const result = await resolveJsonDiffWithRetry({
        initialContent: JSON.stringify([
          { op: "setAttr", targetId: "btn", name: "onclick", value: "alert(1)" },
        ]),
        maxRetries: 2,
        requestRetry,
      });

      expect(result).toEqual({
        ok: true,
        ops: [{ op: "setAttr", targetId: "btn", name: "class", value: "btn-active" }],
        attempts: 2,
      });
      expect(requestRetry).toHaveBeenCalledTimes(1);
      expect(requestRetry.mock.calls[0]?.[0]).toContain("onclick");
    });

    it("fails cleanly after exhausting maxRetries", async () => {
      const requestRetry = vi
        .fn<(retryPrompt: string, attempt: number) => Promise<string>>()
        .mockResolvedValue('{"ops": [{"op": "setAttr", "targetId": "x", "name": "onerror", "value": "bad"}]}');

      const result = await resolveJsonDiffWithRetry({
        initialContent: "{bad json",
        maxRetries: 2,
        requestRetry,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("onerror");
        expect(result.attempts).toBe(3);
      }
      expect(requestRetry).toHaveBeenCalledTimes(2);
    });

    it("supports maxRetries: 0 without calling requestRetry", async () => {
      const requestRetry = vi.fn<
        (retryPrompt: string, attempt: number) => Promise<string>
      >();

      const result = await resolveJsonDiffWithRetry({
        initialContent: "not-json",
        maxRetries: 0,
        requestRetry,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.attempts).toBe(1);
      }
      expect(requestRetry).not.toHaveBeenCalled();
    });
  });
});
