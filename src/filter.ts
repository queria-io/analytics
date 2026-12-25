// Conditions of /v1/filter: comparisons on the columns of a mesh or small area, combined with all, any and not.

export const OPS = ["=", "!=", ">", ">=", "<", "<="] as const;
export type Op = (typeof OPS)[number];
export type Value = number | string | boolean;
export type Condition =
  | { column: string; op: Op; value: Value }
  | { all: readonly Condition[] }
  | { any: readonly Condition[] }
  | { not: Condition };
export type Row = Readonly<Record<string, Value | null | undefined>>;

/** The most comparisons one request may hold, and how deep all, any and not may nest */
export const FILTER_LIMITS = { comparisons: 20, depth: 4 } as const;

const compare: Record<Op, (a: Value, b: Value) => boolean> = {
  "=": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
};

/**
 * true or false, or null when a compared value is missing (the area is not covered by the source).
 * all, any and not follow SQL: a missing value never turns into a match by negation
 */
export const evaluate = (condition: Condition, row: Row): boolean | null => {
  if ("all" in condition) {
    const results = condition.all.map((c) => evaluate(c, row));
    return results.includes(false) ? false : results.includes(null) ? null : true;
  }
  if ("any" in condition) {
    const results = condition.any.map((c) => evaluate(c, row));
    return results.includes(true) ? true : results.includes(null) ? null : false;
  }
  if ("not" in condition) {
    const result = evaluate(condition.not, row);
    return result === null ? null : !result;
  }
  const value = row[condition.column];
  return value === null || value === undefined
    ? null
    : compare[condition.op](value, condition.value);
};

/** The rows that meet the condition. A row with a missing compared value is left out */
export const filterRows = <T extends Row>(condition: Condition, rows: readonly T[]): T[] =>
  rows.filter((row) => evaluate(condition, row) === true);

const children = (condition: Condition): readonly Condition[] =>
  "all" in condition
    ? condition.all
    : "any" in condition
      ? condition.any
      : "not" in condition
        ? [condition.not]
        : [];

/** The comparisons of a condition, in the order written */
export const comparisons = (condition: Condition): { column: string; op: Op; value: Value }[] =>
  "column" in condition ? [condition] : children(condition).flatMap(comparisons);

export const depth = (condition: Condition): number =>
  "column" in condition ? 0 : 1 + Math.max(0, ...children(condition).map(depth));

/**
 * Why the condition cannot run on columns of the given types, or null when it can.
 * types maps the name of each column a request may use to the type of its values
 */
export const invalid = (
  condition: Condition,
  types: Readonly<Record<string, "number" | "string" | "boolean">>,
): string | null => {
  const leaves = comparisons(condition);
  if (leaves.length === 0) return "where needs at least one comparison";
  if (leaves.length > FILTER_LIMITS.comparisons)
    return `where holds at most ${FILTER_LIMITS.comparisons} comparisons`;
  if (depth(condition) > FILTER_LIMITS.depth)
    return `where nests all, any and not at most ${FILTER_LIMITS.depth} deep`;
  const errors = leaves.flatMap(({ column, op, value }) => {
    const type = types[column];
    if (!type) return [`Unknown column: ${column}`];
    if (typeof value !== type) return [`${column} takes a ${type}`];
    return type === "number" || op === "=" || op === "!=" ? [] : [`${column} takes = or !=`];
  });
  return errors[0] ?? null;
};
