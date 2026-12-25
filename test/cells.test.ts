import { meshCell, meshShares, type MultiPolygon } from "@queria-io/routes";
import { describe, expect, it } from "vitest";

import { populationShares } from "../src/cells";

const MESH = "5339452611";
const { lng, lat } = meshCell(250);
/** MESH の南西の角 */
const [LNG, LAT] = [139 + 5 / 8 + 6 / 80, 53 / 1.5 + 4 / 12 + 2 / 120];

/** 角からの位置をメッシュの幅で表した輪 */
const polygon = (...rings: [number, number][][]): MultiPolygon => ({
  type: "MultiPolygon",
  coordinates: [rings.map((r) => [...r, r[0]].map(([x, y]) => [LNG + x * lng, LAT + y * lat]))],
});
const box = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const cells = Array.from({ length: 16 }, (_, i) => `${1 + (i >> 2)}${1 + (i & 3)}`);
const rowOf = (weights: Record<string, number>) => ({
  mesh_code: MESH,
  ...Object.fromEntries(cells.map((c) => [`building_population_share_${c}`, weights[c] ?? 0])),
});
const shareOf = (area: MultiPolygon, weights: Record<string, number>) =>
  populationShares(meshShares(area, 250), [rowOf(weights)], area).find((s) => s.code === MESH)
    ?.share;

describe("populationShares", () => {
  it("counts the cells that the area covers, not the area of the mesh", () => {
    const west = polygon(box(-0.5, -0.5, 0.5, 1.5));
    // 11 は南西の角、14 はその北東隣、44 は北東の角
    expect(shareOf(west, { "11": 0.75, "44": 0.25 })).toBeCloseTo(0.75, 5);
    expect(shareOf(west, { "14": 1 })).toBeCloseTo(1, 5);
    expect(shareOf(west, { "44": 1 })).toBeCloseTo(0, 5);
    expect(shareOf(polygon(box(-0.5, -0.5, 0.375, 1.5)), { "12": 1 })).toBeCloseTo(0.5, 5);
    expect(shareOf(polygon(box(-0.5, -0.5, 1.5, 0.3)), { "13": 1, "41": 1 })).toBeCloseTo(0.1, 5);
  });

  it("normalizes shares that do not sum to 1", () => {
    expect(shareOf(polygon(box(0, 0, 0.5, 1)), { "11": 0.5, "44": 0.498 })).toBeCloseTo(
      0.5 / 0.998,
      5,
    );
  });

  it("matches the area share when people are spread evenly, for slanted edges and holes", () => {
    const even = Object.fromEntries(cells.map((c) => [c, 0.063]));
    const hole = [...box(0.3, 0.35, 0.62, 0.81)].reverse();
    const areas = [
      polygon([
        [-0.3, 0.1],
        [0.7, -0.4],
        [1.6, 0.45],
        [0.2, 0.93],
      ]),
      polygon(box(-1, -1, 2, 2), hole),
      polygon([
        [0.1, 0.1],
        [0.13, 0.11],
        [0.12, 0.9],
      ]),
    ];
    for (const area of areas) {
      const share = meshShares(area, 250).find((s) => s.code === MESH)!.share;
      expect(share).toBeLessThan(1);
      expect(shareOf(area, even)).toBeCloseTo(share, 4);
    }
  });

  it("keeps the area share of meshes without estimates, and 1 for whole meshes", () => {
    const area = polygon(box(-1, 0, 0.25, 1));
    const shares = meshShares(area, 250);
    expect(shares.map((s) => s.share)).toContain(1);
    expect(populationShares(shares, [], area)).toEqual(shares);
    expect(shareOf(area, {})).toBeCloseTo(0.25, 5);
    const nulls = { mesh_code: MESH, building_population_share_11: null };
    expect(populationShares(shares, [nulls], area)).toEqual(shares);
  });
});
