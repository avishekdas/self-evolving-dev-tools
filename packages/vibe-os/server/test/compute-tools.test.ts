import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  calculateDate,
  createComputeTools,
  dateCalcTool,
  evaluateMathExpression,
  executeComputeTool,
  mathEvalTool,
  queryRecords,
  queryRecordsTool,
} from "../src/compute-tools.js";

describe("compute-tools", () => {
  describe("security invariants", () => {
    it("never uses eval, Function constructor, or node:vm in compute-tools.ts", () => {
      const sourcePath = path.resolve(
        import.meta.dirname,
        "../src/compute-tools.ts"
      );
      const source = fs.readFileSync(sourcePath, "utf8");

      expect(source).not.toMatch(/\beval\s*\(/);
      expect(source).not.toMatch(/\bnew\s+Function\b/);
      expect(source).not.toMatch(/\bFunction\s*\(/);
      expect(source).not.toMatch(/from\s+["'](?:node:)?vm["']/);
      expect(source).not.toMatch(/require\s*\(\s*["'](?:node:)?vm["']\s*\)/);
    });
  });

  describe("evaluateMathExpression", () => {
    it("evaluates sqrt(12) to exact Math.sqrt(12)", () => {
      expect(evaluateMathExpression("sqrt(12)")).toBe(Math.sqrt(12));
      expect(evaluateMathExpression("sqrt(12)")).toBe(3.4641016151377544);
    });

    it("supports integer, decimal, and scientific notation literals", () => {
      expect(evaluateMathExpression("42")).toBe(42);
      expect(evaluateMathExpression("3.5 + .25")).toBe(3.75);
      expect(evaluateMathExpression("1e-5")).toBe(1e-5);
      expect(evaluateMathExpression("2.5E+3 - 500")).toBe(2000);
    });

    it("supports pi and e constants", () => {
      expect(evaluateMathExpression("pi")).toBe(Math.PI);
      expect(evaluateMathExpression("e")).toBe(Math.E);
      expect(evaluateMathExpression("round(cos(pi))")).toBe(-1);
      expect(evaluateMathExpression("ln(e)")).toBeCloseTo(1, 12);
    });

    it("enforces operator precedence (^ > unary > * / % > + -) and right-associative ^", () => {
      expect(evaluateMathExpression("2 + 3 * 4")).toBe(14);
      expect(evaluateMathExpression("(2 + 3) * 4")).toBe(20);
      expect(evaluateMathExpression("-2 ^ 2")).toBe(-4);
      expect(evaluateMathExpression("(-2) ^ 2")).toBe(4);
      expect(evaluateMathExpression("2 ^ -2")).toBe(0.25);
      expect(evaluateMathExpression("2 ^ 3 ^ 2")).toBe(512);
      expect(evaluateMathExpression("2 * 3 ^ 2")).toBe(18);
      expect(evaluateMathExpression("10 % 3 + 4")).toBe(5);
      expect(evaluateMathExpression("+5 - -3")).toBe(8);
    });

    it("supports all required built-in math functions", () => {
      expect(evaluateMathExpression("abs(-7.5)")).toBe(7.5);
      expect(evaluateMathExpression("round(2.6)")).toBe(3);
      expect(evaluateMathExpression("floor(2.9)")).toBe(2);
      expect(evaluateMathExpression("ceil(2.1)")).toBe(3);
      expect(evaluateMathExpression("trunc(-2.9)")).toBe(-2);
      expect(evaluateMathExpression("sin(0)")).toBe(0);
      expect(evaluateMathExpression("cos(0)")).toBe(1);
      expect(evaluateMathExpression("tan(0)")).toBe(0);
      expect(evaluateMathExpression("asin(1)")).toBeCloseTo(Math.PI / 2, 12);
      expect(evaluateMathExpression("acos(1)")).toBe(0);
      expect(evaluateMathExpression("atan(1)")).toBeCloseTo(Math.PI / 4, 12);
      expect(evaluateMathExpression("ln(e ^ 2)")).toBeCloseTo(2, 12);
      expect(evaluateMathExpression("log(e)")).toBeCloseTo(1, 12);
      expect(evaluateMathExpression("log10(1000)")).toBe(3);
      expect(evaluateMathExpression("log2(16)")).toBe(4);
      expect(evaluateMathExpression("exp(0)")).toBe(1);
      expect(evaluateMathExpression("min(9, 2, 5, -1)")).toBe(-1);
      expect(evaluateMathExpression("max(9, 2, 5, -1)")).toBe(9);
      expect(evaluateMathExpression("pow(2, 10)")).toBe(1024);
    });

    it("rejects division by zero, modulo by zero, negative sqrt, and domain errors", () => {
      expect(() => evaluateMathExpression("1 / 0")).toThrow(Error);
      expect(() => evaluateMathExpression("10 / (2 - 2)")).toThrow(Error);
      expect(() => evaluateMathExpression("5 % 0")).toThrow(Error);
      expect(() => evaluateMathExpression("sqrt(-1)")).toThrow(Error);
      expect(() => evaluateMathExpression("ln(0)")).toThrow(Error);
      expect(() => evaluateMathExpression("log10(-5)")).toThrow(Error);
      expect(() => evaluateMathExpression("asin(2)")).toThrow(Error);
    });

    it("rejects syntax errors, empty strings, unknown identifiers, trailing garbage, and overflow", () => {
      expect(() => evaluateMathExpression("")).toThrow(Error);
      expect(() => evaluateMathExpression("   ")).toThrow(Error);
      expect(() => evaluateMathExpression("(1 + 2")).toThrow(Error);
      expect(() => evaluateMathExpression("1 + 2)")).toThrow(Error);
      expect(() => evaluateMathExpression("1 + 2 3")).toThrow(Error);
      expect(() => evaluateMathExpression("2 pi")).toThrow(Error);
      expect(() => evaluateMathExpression("process.exit(1)")).toThrow(Error);
      expect(() => evaluateMathExpression("unknownFn(4)")).toThrow(Error);
      expect(() => evaluateMathExpression("1e")).toThrow(Error);
      expect(() => evaluateMathExpression("exp(1000)")).toThrow(Error);
      expect(() => evaluateMathExpression("10 ^ 1000")).toThrow(Error);
    });
  });

  describe("calculateDate", () => {
    it("performs add and subtract in strict UTC across days, weeks, months, years, hours, and minutes", () => {
      expect(
        calculateDate({
          op: "add",
          date: "2026-03-08T00:00:00Z",
          amount: 1,
          unit: "days",
        })
      ).toEqual({
        ok: true,
        iso: "2026-03-09T00:00:00.000Z",
        date: "2026-03-09",
        dayOfWeek: "Monday",
      });

      expect(
        calculateDate({
          op: "subtract",
          date: "2026-12-06",
          amount: 2,
          unit: "weeks",
        })
      ).toEqual({
        ok: true,
        iso: "2026-11-22T00:00:00.000Z",
        date: "2026-11-22",
        dayOfWeek: "Sunday",
      });

      expect(
        calculateDate({
          op: "add",
          date: "2026-01-31",
          amount: 1,
          unit: "months",
        })
      ).toEqual({
        ok: true,
        iso: "2026-02-28T00:00:00.000Z",
        date: "2026-02-28",
        dayOfWeek: "Saturday",
      });

      expect(
        calculateDate({
          op: "add",
          date: "2024-02-29",
          amount: 1,
          unit: "years",
        })
      ).toEqual({
        ok: true,
        iso: "2025-02-28T00:00:00.000Z",
        date: "2025-02-28",
        dayOfWeek: "Friday",
      });

      expect(
        calculateDate({
          op: "add",
          date: "2026-12-06T23:30:00Z",
          amount: 2,
          unit: "hours",
        })
      ).toEqual({
        ok: true,
        iso: "2026-12-07T01:30:00.000Z",
        date: "2026-12-07",
        dayOfWeek: "Monday",
      });

      expect(
        calculateDate({
          op: "subtract",
          date: "2026-12-06T00:15:00Z",
          amount: 30,
          unit: "minutes",
        })
      ).toEqual({
        ok: true,
        iso: "2026-12-05T23:45:00.000Z",
        date: "2026-12-05",
        dayOfWeek: "Saturday",
      });
    });

    it("computes UTC diffs in days, hours, minutes, and seconds", () => {
      expect(
        calculateDate({
          op: "diff",
          from: "2026-12-01",
          to: "2026-12-06",
        })
      ).toEqual({
        ok: true,
        value: 5,
        unit: "days",
        days: 5,
      });

      expect(
        calculateDate({
          op: "diff",
          from: "2026-12-06T10:00:00Z",
          to: "2026-12-06T12:30:00Z",
          unit: "minutes",
        })
      ).toEqual({
        ok: true,
        value: 150,
        unit: "minutes",
        days: 150 / 1440,
      });

      expect(
        calculateDate({
          op: "diff",
          from: "2026-12-06T12:00:00Z",
          to: "2026-12-06T11:59:30Z",
          unit: "seconds",
        })
      ).toEqual({
        ok: true,
        value: -30,
        unit: "seconds",
        days: -30 / 86400,
      });
    });

    it("returns UTC date metadata including leapYear and daysInMonth", () => {
      expect(
        calculateDate({
          op: "info",
          date: "2024-02-15",
        })
      ).toEqual({
        ok: true,
        iso: "2024-02-15T00:00:00.000Z",
        date: "2024-02-15",
        dayOfWeek: "Thursday",
        leapYear: true,
        daysInMonth: 29,
      });

      expect(
        calculateDate({
          op: "info",
          date: "2026-02-15",
        })
      ).toEqual({
        ok: true,
        iso: "2026-02-15T00:00:00.000Z",
        date: "2026-02-15",
        dayOfWeek: "Sunday",
        leapYear: false,
        daysInMonth: 28,
      });
    });

    it("rejects invalid or rolled-over calendar dates cleanly", () => {
      for (const bad of ["not-a-date", "2026-02-30", "2025-02-29", "2026-13-01", ""]) {
        const res = calculateDate({ op: "info", date: bad });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.length).toBeGreaterThan(0);
        }
      }
    });

    it("normalizes explicit UTC offsets on ISO timestamps", () => {
      expect(
        calculateDate({
          op: "info",
          date: "2026-12-06T01:30:00+02:00",
        })
      ).toEqual({
        ok: true,
        iso: "2026-12-05T23:30:00.000Z",
        date: "2026-12-05",
        dayOfWeek: "Saturday",
        leapYear: false,
        daysInMonth: 31,
      });
    });
  });

  describe("queryRecords", () => {
    const sampleRecords = [
      { id: 1, name: "Alice", dept: "Engineering", score: 92, active: true, note: null },
      { id: 2, name: "Bob", dept: "Sales", score: 75, active: false, note: "remote" },
      { id: 3, name: "Charlie", dept: "Engineering", score: 88, active: true, note: "lead" },
      { id: 4, name: "Diana", dept: "Design", score: 95, active: true, note: null },
    ];

    it("filters records with eq, neq, gt, gte, lt, lte, contains, and in operators", () => {
      expect(
        queryRecords({
          records: sampleRecords,
          where: [
            { field: "dept", operator: "eq", value: "Engineering" },
            { field: "score", operator: "gte", value: 90 },
          ],
        })
      ).toEqual({
        count: 1,
        rows: [sampleRecords[0]],
        aggregate: null,
      });

      expect(
        queryRecords({
          records: sampleRecords,
          where: [
            { field: "dept", operator: "neq", value: "Sales" },
            { field: "score", operator: "lt", value: 95 },
          ],
        }).rows.map((r) => r.name)
      ).toEqual(["Alice", "Charlie"]);

      expect(
        queryRecords({
          records: sampleRecords,
          where: [{ field: "name", operator: "contains", value: "li" }],
        }).rows.map((r) => r.name)
      ).toEqual(["Alice", "Charlie"]);

      expect(
        queryRecords({
          records: sampleRecords,
          where: [{ field: "dept", operator: "in", value: ["Sales", "Design"] }],
        }).rows.map((r) => r.name)
      ).toEqual(["Bob", "Diana"]);

      expect(
        queryRecords({
          records: sampleRecords,
          where: [
            { field: "score", operator: "gt", value: 88 },
            { field: "score", operator: "lte", value: 95 },
          ],
        }).rows.map((r) => r.name)
      ).toEqual(["Alice", "Diana"]);
    });

    it("sorts without mutating input, projects with select, limits rows, and computes aggregates", () => {
      const snapshot = structuredClone(sampleRecords);

      const res = queryRecords({
        records: sampleRecords,
        where: [{ field: "active", operator: "eq", value: true }],
        sortBy: { field: "score", direction: "desc" },
        select: ["name", "score"],
        aggregate: { op: "avg", field: "score" },
        limit: 2,
      });

      expect(sampleRecords).toEqual(snapshot);
      expect(res.count).toBe(2);
      expect(res.rows).toEqual([
        { name: "Diana", score: 95 },
        { name: "Alice", score: 92 },
      ]);
      expect(res.aggregate).toBeCloseTo((92 + 88 + 95) / 3, 10);
    });

    it("computes count, sum, min, and max aggregates including empty matches", () => {
      expect(
        queryRecords({
          records: sampleRecords,
          aggregate: { op: "sum", field: "score" },
        }).aggregate
      ).toBe(350);

      expect(
        queryRecords({
          records: sampleRecords,
          aggregate: { op: "min", field: "score" },
        }).aggregate
      ).toBe(75);

      expect(
        queryRecords({
          records: sampleRecords,
          aggregate: { op: "max", field: "score" },
        }).aggregate
      ).toBe(95);

      expect(
        queryRecords({
          records: sampleRecords,
          aggregate: { op: "count", field: "note" },
        }).aggregate
      ).toBe(2);

      expect(
        queryRecords({
          records: [],
          aggregate: { op: "avg", field: "score" },
        })
      ).toEqual({
        count: 0,
        rows: [],
        aggregate: null,
      });
    });
  });

  describe("defineTool integrations & executeComputeTool", () => {
    it("exports read-only AnyToolDefinitions with valid JSON schemas", () => {
      const tools = createComputeTools();
      expect(tools.map((t) => t.name)).toEqual([
        "math_eval",
        "date_calc",
        "query_records",
      ]);

      expect(mathEvalTool.capability).toBe("read-only");
      expect(dateCalcTool.capability).toBe("read-only");
      expect(queryRecordsTool.capability).toBe("read-only");

      for (const tool of tools) {
        expect(tool.capability).toBe("read-only");
        expect(tool.jsonSchema.type).toBe("object");
      }
    });

    it("executes math_eval and returns structured JSON on both success and runtime errors", async () => {
      const okRaw = await executeComputeTool("math_eval", {
        expression: "sqrt(12)",
      });
      expect(JSON.parse(okRaw)).toEqual({
        ok: true,
        expression: "sqrt(12)",
        value: Math.sqrt(12),
      });

      const divZeroRaw = await executeComputeTool("math_eval", {
        expression: "10 / 0",
      });
      const divZero = JSON.parse(divZeroRaw) as { ok: boolean; error?: string };
      expect(divZero.ok).toBe(false);
      expect(divZero.error?.toLowerCase()).toContain("zero");
    });

    it("executes date_calc and returns structured JSON on both valid and invalid dates", async () => {
      const okRaw = await executeComputeTool("date_calc", {
        op: "info",
        date: "2026-12-06",
      });
      expect(JSON.parse(okRaw)).toEqual({
        ok: true,
        iso: "2026-12-06T00:00:00.000Z",
        date: "2026-12-06",
        dayOfWeek: "Sunday",
        leapYear: false,
        daysInMonth: 31,
      });

      const badRaw = await executeComputeTool("date_calc", {
        op: "add",
        date: "2026-02-30",
        amount: 3,
        unit: "days",
      });
      const bad = JSON.parse(badRaw) as { ok: boolean; error?: string };
      expect(bad.ok).toBe(false);
      expect(bad.error).toBeTruthy();
    });

    it("executes query_records and rejects unknown tools cleanly", async () => {
      const okRaw = await executeComputeTool("query_records", {
        records: [
          { item: "apple", qty: 2 },
          { item: "banana", qty: 5 },
        ],
        where: [{ field: "qty", operator: "gt", value: 2 }],
        select: ["item"],
      });
      expect(JSON.parse(okRaw)).toEqual({
        ok: true,
        count: 1,
        rows: [{ item: "banana" }],
        aggregate: null,
      });

      const missingFieldAggRaw = await executeComputeTool("query_records", {
        records: [{ qty: 2 }],
        aggregate: { op: "sum" },
      });
      const missingFieldAgg = JSON.parse(missingFieldAggRaw) as {
        ok: boolean;
        error?: string;
      };
      expect(missingFieldAgg.ok).toBe(false);
      expect(missingFieldAgg.error).toContain("field");

      const unknownRaw = await executeComputeTool("does_not_exist", {});
      const unknown = JSON.parse(unknownRaw) as { ok: boolean; error?: string };
      expect(unknown.ok).toBe(false);
      expect(unknown.error).toContain("does_not_exist");
    });
  });
});
