import { describe, expect, it } from "vitest";

import { comparisons, depth, evaluate, filterRows, invalid, type Condition } from "../src/filter";

const flooded: Condition = { column: "flood_depth_max", op: ">=", value: 3 };
const nearStation: Condition = { column: "nearest_station_distance", op: "<=", value: 800 };
const types = {
  flood_depth_max: "number",
  nearest_station_distance: "number",
  use_district_code: "number",
  liquefaction: "boolean",
} as const;

describe("evaluate", () => {
  it("combines comparisons with all, any and not", () => {
    const row = { flood_depth_max: 5, nearest_station_distance: 1200 };
    expect(evaluate({ all: [flooded, nearStation] }, row)).toBe(false);
    expect(evaluate({ any: [flooded, nearStation] }, row)).toBe(true);
    expect(evaluate({ all: [flooded, { not: nearStation }] }, row)).toBe(true);
  });

  it("treats a missing value as unknown, and negation keeps it unknown", () => {
    const row = { flood_depth_max: null, nearest_station_distance: 300 };
    expect(evaluate(flooded, row)).toBeNull();
    expect(evaluate({ not: flooded }, row)).toBeNull();
    expect(evaluate({ any: [flooded, nearStation] }, row)).toBe(true);
    expect(evaluate({ all: [flooded, nearStation] }, row)).toBeNull();
    expect(evaluate({ all: [flooded, { not: nearStation }] }, row)).toBe(false);
  });
});

describe("filterRows", () => {
  it("keeps the rows that meet the condition and leaves out rows with a missing value", () => {
    const rows = [
      { code: "a", flood_depth_max: 0, nearest_station_distance: 500 },
      { code: "b", flood_depth_max: 5, nearest_station_distance: 500 },
      { code: "c", flood_depth_max: null, nearest_station_distance: 500 },
    ];
    expect(filterRows({ all: [{ not: flooded }, nearStation] }, rows).map((r) => r.code)).toEqual([
      "a",
    ]);
  });
});

describe("invalid", () => {
  it("accepts comparisons on known columns", () => {
    expect(invalid({ all: [flooded, { any: [nearStation, { not: flooded }] }] }, types)).toBeNull();
    expect(invalid({ column: "liquefaction", op: "=", value: true }, types)).toBeNull();
  });

  it("names the column or the limit that fails", () => {
    expect(invalid({ column: "height", op: ">", value: 1 }, types)).toBe("Unknown column: height");
    expect(invalid({ column: "flood_depth_max", op: ">", value: "3" }, types)).toBe(
      "flood_depth_max takes a number",
    );
    expect(invalid({ column: "liquefaction", op: ">", value: true }, types)).toBe(
      "liquefaction takes = or !=",
    );
    expect(invalid({ all: [] }, types)).toBe("where needs at least one comparison");
    expect(invalid({ all: Array.from({ length: 21 }, () => flooded) }, types)).toBe(
      "where holds at most 20 comparisons",
    );
    expect(invalid({ not: { not: { not: { not: { not: flooded } } } } }, types)).toBe(
      "where nests all, any and not at most 4 deep",
    );
  });
});

describe("comparisons and depth", () => {
  it("lists the comparisons in the order written", () => {
    const condition: Condition = { all: [flooded, { any: [nearStation, { not: flooded }] }] };
    expect(comparisons(condition).map((c) => c.column)).toEqual([
      "flood_depth_max",
      "nearest_station_distance",
      "flood_depth_max",
    ]);
    expect(depth(condition)).toBe(3);
    expect(depth(flooded)).toBe(0);
  });
});
