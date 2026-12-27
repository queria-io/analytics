import { describe, expect, it } from "vitest";
import { meshCode } from "@queria-io/routes";
import {
  boundingMeshes,
  cellOfCode,
  circle,
  meshSquares,
  shapeError,
  toMultiPolygon,
} from "../src/area";
import { firstReaching } from "../src/threshold";

const area2 = (ring: [number, number][]) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

describe("circle", () => {
  it("draws 64 points counterclockwise at the radius", () => {
    const ring = circle(139.3952, 35.6713, 1000).coordinates[0][0];
    const kx = 111_195 * Math.cos((35.6713 * Math.PI) / 180);
    const distance = ([x, y]: [number, number]) =>
      Math.hypot((x - 139.3952) * kx, (y - 35.6713) * 111_195);

    expect(ring).toHaveLength(65);
    expect(ring[0]).toEqual(ring[64]);
    expect(area2(ring)).toBeGreaterThan(0);
    for (const p of ring) expect(Math.abs(distance(p) - 1000)).toBeLessThan(5);
  });
});

describe("toMultiPolygon", () => {
  it("closes rings and turns outer rings counterclockwise and holes clockwise", () => {
    const clockwise: [number, number][] = [
      [139, 35],
      [139, 35.01],
      [139.01, 35.01],
      [139.01, 35],
    ];
    const hole: [number, number][] = [
      [139.004, 35.004],
      [139.006, 35.004],
      [139.006, 35.006],
      [139.004, 35.006],
      [139.004, 35.004],
    ];
    const [[outer, inner]] = toMultiPolygon({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: [clockwise, hole] },
    }).coordinates;

    expect(outer).toHaveLength(5);
    expect(outer[0]).toEqual(outer[4]);
    expect(area2(outer)).toBeGreaterThan(0);
    expect(area2(inner)).toBeLessThan(0);
  });
});

describe("boundingMeshes", () => {
  it("counts the 250m meshes of the bounding box", () => {
    // 250m メッシュは経度 1/320 度・緯度 1/480 度。ちょうど 2 × 3 個の矩形の内側
    const [x, y] = [139 + 0.5 / 320, 35 + 0.5 / 480];
    const area = toMultiPolygon({
      type: "Polygon",
      coordinates: [
        [
          [x, y],
          [x + 1 / 320, y],
          [x + 1 / 320, y + 2 / 480],
          [x, y + 2 / 480],
        ],
      ],
    });
    expect(boundingMeshes(area)).toBe(6);
  });
});

describe("firstReaching", () => {
  it("finds the least step at which the value reaches the target", async () => {
    const asked: number[] = [];
    const valueAt = async (step: number) => {
      asked.push(step);
      return step * 10;
    };

    expect(await firstReaching(60, 235, valueAt)).toBe(24);
    // 倍にしていく 1・2・4・8・16・32 と、16〜32 の二分探索
    expect(asked.length).toBeLessThan(12);
    expect(await firstReaching(60, 10, async (s) => s * 10)).toBe(1);
    expect(await firstReaching(60, 601, async (s) => s * 10)).toBeUndefined();
    expect(await firstReaching(60, 600, async (s) => s * 10)).toBe(60);
  });

  it("starts after the step already known to fall short", async () => {
    const asked: number[] = [];
    const valueAt = async (step: number) => {
      asked.push(step);
      return step * 10;
    };

    expect(await firstReaching(30, 95, valueAt, 7)).toBe(10);
    expect(Math.min(...asked)).toBeGreaterThan(7);
    expect(await firstReaching(30, 301, async (s) => s * 10, 7)).toBeUndefined();
  });
});

describe("shapeError", () => {
  const sq = (x: number, y: number, d: number): [number, number][] => [
    [x, y],
    [x + d, y],
    [x + d, y + d],
    [x, y + d],
    [x, y],
  ];
  const multi = (...polygons: [number, number][][][]) =>
    toMultiPolygon({ type: "MultiPolygon", coordinates: polygons });

  it("accepts a polygon with a hole, parts apart, an island in a hole and parts touching at a corner", () => {
    expect(shapeError(multi([sq(0, 0, 1), sq(0.25, 0.25, 0.5)]))).toBeUndefined();
    expect(shapeError(multi([sq(0, 0, 1)], [sq(2, 0, 1)]))).toBeUndefined();
    expect(
      shapeError(multi([sq(0, 0, 1), sq(0.2, 0.2, 0.6)], [sq(0.4, 0.4, 0.2)])),
    ).toBeUndefined();
    expect(shapeError(multi([sq(0, 0, 1)], [sq(1, 1, 1)]))).toBeUndefined();
  });

  it("accepts touching rings whichever vertex they start from", () => {
    const from = (ring: [number, number][], k: number): [number, number][] => {
      const open = ring.slice(0, -1);
      return [...open.slice(k), ...open.slice(0, k), open[k]];
    };
    // 外周の辺に頂点 1 つか 4 つすべてで触れる、ひし形の穴
    const diamond = (x: number, y: number, r: number): [number, number][] => [
      [x + r, y],
      [x, y + r],
      [x - r, y],
      [x, y - r],
      [x + r, y],
    ];
    for (const k of [0, 1, 2, 3]) {
      expect(shapeError(multi([sq(0, 0, 1)], [from(sq(-1, -1, 1), k)]))).toBeUndefined();
      expect(shapeError(multi([sq(0, 0, 1), from(diamond(0.75, 0.5, 0.25), k)]))).toBeUndefined();
      expect(shapeError(multi([sq(0, 0, 1), from(diamond(0.5, 0.5, 0.5), k)]))).toBeUndefined();
      expect(shapeError(multi([sq(0, 0, 1)], [from(diamond(0.5, 0.5, 0.5), k)]))).toContain(
        "overlap",
      );
      expect(shapeError(multi([sq(0, 0, 1), from(diamond(1.25, 0.5, 0.25), k)]))).toContain("hole");
    }
  });

  it("refuses overlapping parts, a part inside another, a crossing ring and a hole outside", () => {
    expect(shapeError(multi([sq(0, 0, 1)], [sq(0, 0, 1)]))).toContain("overlap");
    expect(shapeError(multi([sq(0, 0, 1)], [sq(0.5, 0.5, 1)]))).toContain("intersect");
    expect(shapeError(multi([sq(0, 0, 1)], [sq(0.25, 0.25, 0.5)]))).toContain("overlap");
    const bowtie: [number, number][] = [
      [0, 0],
      [1, 1],
      [1, 0],
      [0, 1],
      [0, 0],
    ];
    expect(shapeError(multi([bowtie]))).toContain("intersect");
    expect(shapeError(multi([sq(0, 0, 1), sq(2, 2, 0.5)]))).toContain("hole");
  });

  it("accepts a circle", () => {
    expect(shapeError(circle(139.7, 35.68, 1000))).toBeUndefined();
  });
});

describe("cellOfCode and meshSquares", () => {
  it("turn a 250m mesh code back into its cell and square", () => {
    const code = "5339242211";
    expect(meshCode(cellOfCode(code), 250)).toBe(code);
    const [[ring]] = meshSquares([code]).coordinates;
    expect(ring).toHaveLength(5);
  });
});
