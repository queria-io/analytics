import { describe, expect, it } from "vitest";
import { estimatesOf, yearOf } from "../src/estimates";

const row = (mesh_code: string, population: number) => ({
  mesh_code,
  population,
  population_under_15: population * 0.1,
  population_15_64: population * 0.6,
  population_65_over: population * 0.3,
  population_75_over: population * 0.2,
});

describe("estimatesOf", () => {
  it("multiplies each mesh by its share and counts only the meshes with an estimate", () => {
    const shares = [
      { code: "5339000111", share: 1 },
      { code: "5339000112", share: 0.25 },
      { code: "5339000113", share: 1 },
    ];
    expect(estimatesOf(shares, [row("5339000111", 100), row("5339000112", 200)])).toEqual({
      population: 150,
      population_under_15: 15,
      population_15_64: 90,
      population_65_over: 45,
      population_75_over: 30,
      meshes: 2,
    });
  });
});

describe("yearOf", () => {
  it("reads the year a file is partitioned by", () => {
    const dir = "tables/current_population/population_by_mesh_250m";
    expect(yearOf(`${dir}/year=2026/mesh_80km_code=5339/a.parquet`)).toBe(2026);
    expect(() => yearOf(`${dir}/a.parquet`)).toThrow("without a year");
  });
});
