import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "@self-evolving/core";
import {
  calculateDate,
  evaluateMathExpression,
  queryRecords,
  type DateAddUnit,
  type DateCalcArgs,
  type DateCalcResult,
  type DateDiffUnit,
  type QueryAggregateSpec,
  type QueryOperator,
  type QueryRecord,
  type QueryRecordScalar,
  type QueryRecordsArgs,
  type QueryRecordsResult,
  type QuerySortBy,
  type QueryWhereClause,
} from "@self-evolving/vibe-os-shared";

export {
  calculateDate,
  evaluateMathExpression,
  queryRecords,
  type DateAddUnit,
  type DateCalcArgs,
  type DateCalcResult,
  type DateDiffUnit,
  type QueryAggregateSpec,
  type QueryOperator,
  type QueryRecord,
  type QueryRecordScalar,
  type QueryRecordsArgs,
  type QueryRecordsResult,
  type QuerySortBy,
  type QueryWhereClause,
};

// ============================================================================
// Zod-Defined Core Read-Only Compute Tools
// ============================================================================

function formatToolError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return JSON.stringify({
    ok: false,
    error: message,
  });
}

const MathEvalSchema = z.object({
  expression: z
    .string()
    .min(1)
    .describe(
      "Mathematical expression to evaluate (supports + - * / % ^, parens, pi, e, sqrt, trig, log, min, max, pow)."
    ),
});

export const mathEvalTool: AnyToolDefinition = defineTool({
  name: "math_eval",
  description:
    "Safely evaluate deterministic mathematical expressions without dynamic code execution.",
  capability: "read-only",
  schema: MathEvalSchema,
  async execute(args) {
    try {
      const value = evaluateMathExpression(args.expression);
      return JSON.stringify({
        ok: true,
        expression: args.expression,
        value,
      });
    } catch (err) {
      return formatToolError(err);
    }
  },
});

const DateCalcSchema = z.object({
  op: z
    .enum(["add", "subtract", "diff", "info"])
    .describe("Date operation: add, subtract, diff, or info."),
  date: z
    .string()
    .optional()
    .describe("ISO-8601 date or UTC timestamp for add, subtract, or info."),
  amount: z.number().optional().describe("Quantity to add or subtract."),
  unit: z
    .enum(["days", "weeks", "months", "years", "hours", "minutes", "seconds"])
    .optional()
    .describe(
      "Time unit: days|weeks|months|years|hours|minutes for add/subtract; days|hours|minutes|seconds for diff."
    ),
  from: z.string().optional().describe("Start ISO-8601 date for diff."),
  to: z.string().optional().describe("End ISO-8601 date for diff."),
});

export const dateCalcTool: AnyToolDefinition = defineTool({
  name: "date_calc",
  description:
    "Perform strict UTC ISO-8601 calendar arithmetic, duration diffs, and date metadata queries.",
  capability: "read-only",
  schema: DateCalcSchema,
  async execute(args) {
    try {
      const result = calculateDate(args as DateCalcArgs);
      return JSON.stringify(result);
    } catch (err) {
      return formatToolError(err);
    }
  },
});

const RecordScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

const QueryRecordsSchema = z.object({
  records: z
    .array(z.record(RecordScalarSchema))
    .describe("Input records array."),
  where: z
    .array(
      z.object({
        field: z.string().min(1),
        operator: z.enum([
          "eq",
          "neq",
          "gt",
          "gte",
          "lt",
          "lte",
          "contains",
          "in",
        ]),
        value: z.unknown(),
      })
    )
    .optional()
    .describe("Optional filter predicates combined with logical AND."),
  sortBy: z
    .object({
      field: z.string().min(1),
      direction: z.enum(["asc", "desc"]).optional(),
    })
    .optional()
    .describe("Optional sort order."),
  select: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional list of fields to project in returned rows."),
  aggregate: z
    .object({
      op: z.enum(["count", "sum", "avg", "min", "max"]),
      field: z.string().min(1).optional(),
    })
    .optional()
    .describe("Optional aggregate computation over matched rows."),
  limit: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Optional maximum number of rows to return."),
});

export const queryRecordsTool: AnyToolDefinition = defineTool({
  name: "query_records",
  description:
    "Filter, sort, project, aggregate, and limit structured JSON records.",
  capability: "read-only",
  schema: QueryRecordsSchema,
  async execute(args) {
    try {
      const result = queryRecords(args);
      return JSON.stringify({
        ok: true,
        ...result,
      });
    } catch (err) {
      return formatToolError(err);
    }
  },
});

export function createComputeTools(): AnyToolDefinition[] {
  return [mathEvalTool, dateCalcTool, queryRecordsTool];
}

export async function executeComputeTool(
  name: string,
  rawArgs: unknown
): Promise<string> {
  const tool = createComputeTools().find((candidate) => candidate.name === name);
  if (!tool) {
    return JSON.stringify({
      ok: false,
      error: `Unknown compute tool "${name}"`,
    });
  }
  return await tool.executeRaw(rawArgs);
}
