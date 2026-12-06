// ============================================================================
// Pure Recursive-Descent Mathematical Expression Evaluator (No Dynamic Codegen)
// ============================================================================

type MathToken =
  | { type: "number"; value: number }
  | { type: "identifier"; value: string }
  | { type: "operator"; value: "+" | "-" | "*" | "/" | "%" | "^" }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" }
  | { type: "eof" };

const MATH_CONSTANTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  e: Math.E,
};

function positiveOnly(
  name: string,
  fn: (x: number) => number
): (x: number) => number {
  return (x: number) => {
    if (x <= 0) {
      throw new Error(`${name} domain error: argument must be positive`);
    }
    return fn(x);
  };
}

function unitIntervalOnly(
  name: string,
  fn: (x: number) => number
): (x: number) => number {
  return (x: number) => {
    if (x < -1 || x > 1) {
      throw new Error(`${name} domain error: argument must be in [-1, 1]`);
    }
    return fn(x);
  };
}

function findExtremum(values: readonly number[], mode: "min" | "max"): number {
  let best = values[0]!;
  for (let i = 1; i < values.length; i++) {
    const candidate = values[i]!;
    if (mode === "min" ? candidate < best : candidate > best) {
      best = candidate;
    }
  }
  return best;
}

const UNARY_MATH_FUNCTIONS: Readonly<Record<string, (x: number) => number>> = {
  sqrt: (x) => {
    if (x < 0) {
      throw new Error("sqrt domain error: argument must be non-negative");
    }
    return Math.sqrt(x);
  },
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  trunc: Math.trunc,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: unitIntervalOnly("asin", Math.asin),
  acos: unitIntervalOnly("acos", Math.acos),
  atan: Math.atan,
  ln: positiveOnly("ln", Math.log),
  log: positiveOnly("log", Math.log),
  log10: positiveOnly("log10", Math.log10),
  log2: positiveOnly("log2", Math.log2),
  exp: Math.exp,
};

function ensureFiniteNumber(value: number, context: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Non-finite math result in ${context}`);
  }
  return value === 0 ? 0 : value;
}

function isDigitChar(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isIdentStartChar(ch: string | undefined): boolean {
  return (
    ch !== undefined &&
    ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_")
  );
}

function isIdentContinueChar(ch: string | undefined): boolean {
  return isIdentStartChar(ch) || isDigitChar(ch);
}

function tokenizeMathExpression(input: string): MathToken[] {
  const tokens: MathToken[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === undefined) {
      break;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (isDigitChar(ch) || (ch === "." && isDigitChar(input[i + 1]))) {
      const start = i;
      while (isDigitChar(input[i])) {
        i += 1;
      }
      if (input[i] === ".") {
        i += 1;
        while (isDigitChar(input[i])) {
          i += 1;
        }
      }
      if (input[i] === ".") {
        throw new Error(`Malformed numeric literal at position ${i}`);
      }
      if (input[i] === "e" || input[i] === "E") {
        i += 1;
        if (input[i] === "+" || input[i] === "-") {
          i += 1;
        }
        if (!isDigitChar(input[i])) {
          throw new Error(
            `Malformed scientific notation exponent at position ${start}`
          );
        }
        while (isDigitChar(input[i])) {
          i += 1;
        }
        if (input[i] === ".") {
          throw new Error(`Malformed numeric literal at position ${i}`);
        }
      }

      const rawNum = input.slice(start, i);
      const numValue = Number(rawNum);
      if (!Number.isFinite(numValue)) {
        throw new Error(`Numeric literal overflow: "${rawNum}"`);
      }
      tokens.push({ type: "number", value: numValue });
      continue;
    }

    if (isIdentStartChar(ch)) {
      const start = i;
      i += 1;
      while (isIdentContinueChar(input[i])) {
        i += 1;
      }
      tokens.push({ type: "identifier", value: input.slice(start, i) });
      continue;
    }

    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "^"
    ) {
      tokens.push({ type: "operator", value: ch });
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }

    throw new Error(`Unexpected character "${ch}" at position ${i}`);
  }

  tokens.push({ type: "eof" });
  return tokens;
}

function invokeMathFunction(name: string, args: number[]): number {
  const unaryFn = UNARY_MATH_FUNCTIONS[name];
  if (unaryFn) {
    if (args.length !== 1 || args[0] === undefined) {
      throw new Error(`Function "${name}" expects exactly 1 argument`);
    }
    return ensureFiniteNumber(unaryFn(args[0]), name);
  }

  if (name === "min" || name === "max") {
    if (args.length < 1) {
      throw new Error(`Function "${name}" expects at least 1 argument`);
    }
    return ensureFiniteNumber(findExtremum(args, name), name);
  }

  if (name === "pow") {
    if (args.length !== 2 || args[0] === undefined || args[1] === undefined) {
      throw new Error('Function "pow" expects exactly 2 arguments');
    }
    return ensureFiniteNumber(Math.pow(args[0], args[1]), "pow");
  }

  throw new Error(`Unknown function "${name}"`);
}

class MathParser {
  private index = 0;

  constructor(private readonly tokens: readonly MathToken[]) {}

  private peek(): MathToken {
    return this.tokens[this.index] ?? { type: "eof" };
  }

  private consume(): MathToken {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  public parse(): number {
    const value = this.parseAdditive();
    const trailing = this.peek();
    if (trailing.type !== "eof") {
      throw new Error(
        `Unexpected trailing token "${this.describeToken(trailing)}"`
      );
    }
    return value === 0 ? 0 : value;
  }

  private describeToken(token: MathToken): string {
    switch (token.type) {
      case "number":
      case "identifier":
      case "operator":
        return String(token.value);
      case "lparen":
        return "(";
      case "rparen":
        return ")";
      case "comma":
        return ",";
      case "eof":
        return "<end>";
    }
  }

  private parseAdditive(): number {
    let left = this.parseMultiplicative();
    while (true) {
      const tok = this.peek();
      if (tok.type === "operator" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const right = this.parseMultiplicative();
        left = ensureFiniteNumber(
          tok.value === "+" ? left + right : left - right,
          tok.value
        );
        continue;
      }
      return left;
    }
  }

  private parseMultiplicative(): number {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      if (
        tok.type === "operator" &&
        (tok.value === "*" || tok.value === "/" || tok.value === "%")
      ) {
        this.consume();
        const right = this.parseUnary();
        if (tok.value === "*") {
          left = ensureFiniteNumber(left * right, "*");
        } else if (tok.value === "/") {
          if (right === 0) {
            throw new Error("Division by zero");
          }
          left = ensureFiniteNumber(left / right, "/");
        } else {
          if (right === 0) {
            throw new Error("Modulo by zero");
          }
          left = ensureFiniteNumber(left % right, "%");
        }
        continue;
      }
      return left;
    }
  }

  private parseUnary(): number {
    const tok = this.peek();
    if (tok.type === "operator" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const operand = this.parseUnary();
      if (tok.value === "-") {
        const negated = -operand;
        return negated === 0 ? 0 : negated;
      }
      return operand;
    }
    return this.parsePower();
  }

  private parsePower(): number {
    const base = this.parsePrimary();
    const tok = this.peek();
    if (tok.type === "operator" && tok.value === "^") {
      this.consume();
      const exponent = this.parseUnary();
      return ensureFiniteNumber(Math.pow(base, exponent), "^");
    }
    return base;
  }

  private parsePrimary(): number {
    const tok = this.peek();

    if (tok.type === "number") {
      this.consume();
      return tok.value;
    }

    if (tok.type === "lparen") {
      this.consume();
      if (this.peek().type === "rparen") {
        throw new Error("Empty parentheses are not allowed");
      }
      const inner = this.parseAdditive();
      const closing = this.peek();
      if (closing.type !== "rparen") {
        throw new Error('Unmatched "(" in expression');
      }
      this.consume();
      return inner;
    }

    if (tok.type === "identifier") {
      this.consume();
      if (this.peek().type === "lparen") {
        this.consume();
        if (this.peek().type === "rparen") {
          throw new Error(`Function "${tok.value}" requires arguments`);
        }
        const args: number[] = [];
        while (true) {
          args.push(this.parseAdditive());
          const next = this.peek();
          if (next.type === "comma") {
            this.consume();
            continue;
          }
          if (next.type === "rparen") {
            this.consume();
            break;
          }
          throw new Error(
            `Expected "," or ")" in call to "${tok.value}", got "${this.describeToken(next)}"`
          );
        }
        return invokeMathFunction(tok.value, args);
      }

      const constantVal = MATH_CONSTANTS[tok.value];
      if (constantVal !== undefined) {
        return constantVal;
      }
      throw new Error(`Unknown identifier "${tok.value}"`);
    }

    throw new Error(`Unexpected token "${this.describeToken(tok)}"`);
  }
}

/**
 * Pure recursive-descent mathematical expression evaluator.
 * Supports numeric literals, `pi`/`e`, unary/binary arithmetic, right-associative `^`,
 * parentheses, and built-in math functions with precedence: `^` > unary > `* / %` > `+ -`.
 */
export function evaluateMathExpression(expression: string): number {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    throw new Error("Math expression must be a non-empty string");
  }
  const tokens = tokenizeMathExpression(expression);
  const parser = new MathParser(tokens);
  return parser.parse();
}

// ============================================================================
// Strict UTC ISO Date Math
// ============================================================================

export type DateAddUnit =
  | "days"
  | "weeks"
  | "months"
  | "years"
  | "hours"
  | "minutes";

export type DateDiffUnit = "days" | "hours" | "minutes" | "seconds";

export type DateCalcArgs =
  | { op: "add" | "subtract"; date: string; amount: number; unit: DateAddUnit }
  | { op: "diff"; from: string; to: string; unit?: DateDiffUnit }
  | { op: "info"; date: string };

export type DateCalcResult =
  | { ok: true; iso: string; date: string; dayOfWeek: string }
  | { ok: true; value: number; unit: DateDiffUnit; days: number }
  | {
      ok: true;
      iso: string;
      date: string;
      dayOfWeek: string;
      leapYear: boolean;
      daysInMonth: number;
    }
  | { ok: false; error: string };

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const MS_PER_WEEK = 7 * MS_PER_DAY;

function isUtcLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInUtcMonth(year: number, month1To12: number): number {
  switch (month1To12) {
    case 2:
      return isUtcLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function validateCalendarDate(
  year: number,
  month: number,
  day: number,
  raw: string
): string | null {
  if (month < 1 || month > 12) {
    return `Invalid month in ISO date "${raw}"`;
  }
  const maxDay = getDaysInUtcMonth(year, month);
  if (day < 1 || day > maxDay) {
    return `Invalid calendar day in ISO date "${raw}"`;
  }
  return null;
}

function parseStrictUtcIso(
  raw: string
): { ok: true; utcMs: number } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Date value must be a string" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Invalid ISO date: empty string" };
  }

  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const calendarError = validateCalendarDate(year, month, day, raw);
    if (calendarError) {
      return { ok: false, error: calendarError };
    }
    return { ok: true, utcMs: Date.UTC(year, month - 1, day, 0, 0, 0, 0) };
  }

  const dateTimeMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(
      trimmed
    );
  if (!dateTimeMatch) {
    return { ok: false, error: `Invalid ISO-8601 date "${raw}"` };
  }

  const year = Number(dateTimeMatch[1]);
  const month = Number(dateTimeMatch[2]);
  const day = Number(dateTimeMatch[3]);
  const hour = Number(dateTimeMatch[4]);
  const minute = Number(dateTimeMatch[5]);
  const second = dateTimeMatch[6] !== undefined ? Number(dateTimeMatch[6]) : 0;
  const millisecond =
    dateTimeMatch[7] !== undefined ? Number(dateTimeMatch[7].padEnd(3, "0")) : 0;
  const tz = dateTimeMatch[8];

  const calendarError = validateCalendarDate(year, month, day, raw);
  if (calendarError) {
    return { ok: false, error: calendarError };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, error: `Invalid time component in ISO date "${raw}"` };
  }

  let offsetMs = 0;
  if (tz && tz !== "Z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const offHours = Number(tz.slice(1, 3));
    const offMinutes = Number(tz.slice(4, 6));
    if (offHours > 23 || offMinutes > 59) {
      return {
        ok: false,
        error: `Invalid timezone offset in ISO date "${raw}"`,
      };
    }
    offsetMs = sign * (offHours * 60 + offMinutes) * MS_PER_MINUTE;
  }

  const utcMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMs;
  if (!Number.isFinite(utcMs) || Number.isNaN(new Date(utcMs).getTime())) {
    return { ok: false, error: `Out-of-range ISO date "${raw}"` };
  }

  return { ok: true, utcMs };
}

function addUtcCalendarMonths(utcMs: number, deltaMonths: number): number {
  const dt = new Date(utcMs);
  const totalMonths = dt.getUTCFullYear() * 12 + dt.getUTCMonth() + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
  const maxDay = getDaysInUtcMonth(targetYear, targetMonthIndex + 1);
  const targetDay = Math.min(dt.getUTCDate(), maxDay);

  return Date.UTC(
    targetYear,
    targetMonthIndex,
    targetDay,
    dt.getUTCHours(),
    dt.getUTCMinutes(),
    dt.getUTCSeconds(),
    dt.getUTCMilliseconds()
  );
}

function formatUtcDayInfo(utcMs: number): {
  iso: string;
  date: string;
  dayOfWeek: string;
  year: number;
  month1To12: number;
} {
  const dt = new Date(utcMs);
  const iso = dt.toISOString();
  const dayOfWeek = DAY_NAMES[dt.getUTCDay()] ?? "Sunday";
  return {
    iso,
    date: iso.slice(0, 10),
    dayOfWeek,
    year: dt.getUTCFullYear(),
    month1To12: dt.getUTCMonth() + 1,
  };
}

/**
 * Performs strict UTC ISO-8601 date arithmetic (`add`, `subtract`, `diff`, `info`)
 * with calendar validation and month-end clamping.
 */
export function calculateDate(args: DateCalcArgs): DateCalcResult {
  if (args.op === "info") {
    if (!args.date) {
      return { ok: false, error: 'Operation "info" requires a "date" string' };
    }
    const parsed = parseStrictUtcIso(args.date);
    if (!parsed.ok) {
      return parsed;
    }
    const formatted = formatUtcDayInfo(parsed.utcMs);
    return {
      ok: true,
      iso: formatted.iso,
      date: formatted.date,
      dayOfWeek: formatted.dayOfWeek,
      leapYear: isUtcLeapYear(formatted.year),
      daysInMonth: getDaysInUtcMonth(formatted.year, formatted.month1To12),
    };
  }

  if (args.op === "diff") {
    if (!args.from || !args.to) {
      return {
        ok: false,
        error: 'Operation "diff" requires both "from" and "to" date strings',
      };
    }
    const fromParsed = parseStrictUtcIso(args.from);
    if (!fromParsed.ok) {
      return fromParsed;
    }
    const toParsed = parseStrictUtcIso(args.to);
    if (!toParsed.ok) {
      return toParsed;
    }

    const unit = args.unit ?? "days";
    const diffMs = toParsed.utcMs - fromParsed.utcMs;
    const days = diffMs / MS_PER_DAY;

    let value: number;
    switch (unit) {
      case "days":
        value = days;
        break;
      case "hours":
        value = diffMs / MS_PER_HOUR;
        break;
      case "minutes":
        value = diffMs / MS_PER_MINUTE;
        break;
      case "seconds":
        value = diffMs / 1000;
        break;
      default:
        return {
          ok: false,
          error: `Unsupported diff unit "${String(unit)}"`,
        };
    }

    return {
      ok: true,
      value,
      unit,
      days,
    };
  }

  if (args.op === "add" || args.op === "subtract") {
    if (!args.date || args.amount === undefined || !args.unit) {
      return {
        ok: false,
        error: `Operation "${args.op}" requires "date", "amount", and "unit"`,
      };
    }
    if (typeof args.amount !== "number" || !Number.isFinite(args.amount)) {
      return {
        ok: false,
        error: "Date arithmetic amount must be a finite number",
      };
    }

    const parsed = parseStrictUtcIso(args.date);
    if (!parsed.ok) {
      return parsed;
    }

    const opName = args.op;
    const rawUnit = String(args.unit);
    const signedAmount = opName === "subtract" ? -args.amount : args.amount;
    let nextMs: number;

    switch (args.unit) {
      case "days":
        nextMs = parsed.utcMs + signedAmount * MS_PER_DAY;
        break;
      case "weeks":
        nextMs = parsed.utcMs + signedAmount * MS_PER_WEEK;
        break;
      case "hours":
        nextMs = parsed.utcMs + signedAmount * MS_PER_HOUR;
        break;
      case "minutes":
        nextMs = parsed.utcMs + signedAmount * MS_PER_MINUTE;
        break;
      case "months":
        if (!Number.isInteger(signedAmount)) {
          return {
            ok: false,
            error: 'Unit "months" requires an integer amount',
          };
        }
        nextMs = addUtcCalendarMonths(parsed.utcMs, signedAmount);
        break;
      case "years":
        if (!Number.isInteger(signedAmount)) {
          return {
            ok: false,
            error: 'Unit "years" requires an integer amount',
          };
        }
        nextMs = addUtcCalendarMonths(parsed.utcMs, signedAmount * 12);
        break;
      default:
        return {
          ok: false,
          error: `Unsupported ${opName} unit "${rawUnit}"`,
        };
    }

    if (!Number.isFinite(nextMs) || Number.isNaN(new Date(nextMs).getTime())) {
      return { ok: false, error: "Resulting UTC date is out of range" };
    }

    const formatted = formatUtcDayInfo(nextMs);
    return {
      ok: true,
      iso: formatted.iso,
      date: formatted.date,
      dayOfWeek: formatted.dayOfWeek,
    };
  }

  return {
    ok: false,
    error: `Unsupported date operation "${String((args as { op?: unknown }).op)}"`,
  };
}

// ============================================================================
// Structured Record Query Engine
// ============================================================================

export type QueryRecordScalar = string | number | boolean | null;
export type QueryRecord = Record<string, QueryRecordScalar>;
export type QueryOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "in";

export interface QueryWhereClause {
  field: string;
  operator: QueryOperator;
  value?: unknown;
}

export interface QuerySortBy {
  field: string;
  direction?: "asc" | "desc";
}

export interface QueryAggregateSpec {
  op: "count" | "sum" | "avg" | "min" | "max";
  field?: string;
}

export interface QueryRecordsArgs {
  records: readonly QueryRecord[];
  where?: readonly QueryWhereClause[];
  sortBy?: QuerySortBy;
  select?: readonly string[];
  aggregate?: QueryAggregateSpec;
  limit?: number;
}

export interface QueryRecordsResult {
  count: number;
  rows: QueryRecord[];
  aggregate: number | null;
}

function compareComparableValues(
  left: QueryRecordScalar | undefined,
  right: unknown
): number | null {
  if (
    typeof left === "number" &&
    typeof right === "number" &&
    Number.isFinite(left) &&
    Number.isFinite(right)
  ) {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return null;
}

function matchesWhereClause(
  record: QueryRecord,
  clause: QueryWhereClause
): boolean {
  const actual: QueryRecordScalar | undefined = Object.prototype.hasOwnProperty.call(
    record,
    clause.field
  )
    ? record[clause.field]
    : undefined;

  switch (clause.operator) {
    case "eq":
      return actual === clause.value;
    case "neq":
      return actual !== clause.value;
    case "gt": {
      const cmp = compareComparableValues(actual, clause.value);
      return cmp !== null && cmp > 0;
    }
    case "gte": {
      const cmp = compareComparableValues(actual, clause.value);
      return cmp !== null && cmp >= 0;
    }
    case "lt": {
      const cmp = compareComparableValues(actual, clause.value);
      return cmp !== null && cmp < 0;
    }
    case "lte": {
      const cmp = compareComparableValues(actual, clause.value);
      return cmp !== null && cmp <= 0;
    }
    case "contains": {
      if (
        typeof actual !== "string" ||
        clause.value === null ||
        clause.value === undefined
      ) {
        return false;
      }
      return actual.toLowerCase().includes(String(clause.value).toLowerCase());
    }
    case "in":
      return Array.isArray(clause.value) && clause.value.includes(actual);
  }
}

function compareSortValues(
  a: QueryRecordScalar | undefined,
  b: QueryRecordScalar | undefined,
  directionMultiplier: number
): number {
  const aMissing = a === null || a === undefined;
  const bMissing = b === null || b === undefined;
  if (aMissing && bMissing) {
    return 0;
  }
  if (aMissing) {
    return 1;
  }
  if (bMissing) {
    return -1;
  }

  if (typeof a === "number" && typeof b === "number") {
    return (a - b) * directionMultiplier;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return (a === b ? 0 : a ? 1 : -1) * directionMultiplier;
  }

  const aStr = String(a);
  const bStr = String(b);
  const cmp = aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
  return cmp * directionMultiplier;
}

function computeAggregateValue(
  rows: readonly QueryRecord[],
  spec: QueryAggregateSpec
): number | null {
  if (spec.op === "count") {
    if (!spec.field) {
      return rows.length;
    }
    let nonNullCount = 0;
    for (const row of rows) {
      const val = row[spec.field];
      if (val !== null && val !== undefined) {
        nonNullCount += 1;
      }
    }
    return nonNullCount;
  }

  if (!spec.field) {
    throw new Error(`Aggregate op "${spec.op}" requires a "field" name`);
  }

  const nums: number[] = [];
  for (const row of rows) {
    const val = row[spec.field];
    if (typeof val === "number" && Number.isFinite(val)) {
      nums.push(val);
    }
  }

  if (spec.op === "sum") {
    let total = 0;
    for (const n of nums) {
      total += n;
    }
    return total;
  }

  if (nums.length === 0) {
    return null;
  }

  if (spec.op === "avg") {
    let total = 0;
    for (const n of nums) {
      total += n;
    }
    return total / nums.length;
  }

  return findExtremum(nums, spec.op);
}

/**
 * Filters, sorts, aggregates, projects, and limits in-memory structured records
 * without mutating the caller's input array.
 */
export function queryRecords(args: QueryRecordsArgs): QueryRecordsResult {
  if (
    args.limit !== undefined &&
    (!Number.isInteger(args.limit) || args.limit < 0)
  ) {
    throw new Error("limit must be a non-negative integer");
  }

  const whereClauses = args.where ?? [];
  const filtered = args.records.filter((record) =>
    whereClauses.every((clause) => matchesWhereClause(record, clause))
  );

  const sorted = args.sortBy
    ? [...filtered].sort((a, b) => {
        const field = args.sortBy!.field;
        const dir = args.sortBy!.direction === "desc" ? -1 : 1;
        return compareSortValues(a[field], b[field], dir);
      })
    : [...filtered];

  const aggregate = args.aggregate
    ? computeAggregateValue(sorted, args.aggregate)
    : null;

  const limited =
    args.limit !== undefined ? sorted.slice(0, args.limit) : sorted;

  const rows: QueryRecord[] = args.select
    ? limited.map((row) => {
        const projected: QueryRecord = {};
        for (const field of args.select!) {
          if (Object.prototype.hasOwnProperty.call(row, field)) {
            projected[field] = row[field]!;
          }
        }
        return projected;
      })
    : limited.map((row) => ({ ...row }));

  return {
    count: rows.length,
    rows,
    aggregate,
  };
}
