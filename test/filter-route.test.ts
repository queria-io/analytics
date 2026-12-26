import { describe, expect, it } from "vitest";
import { memoryNetwork } from "./fixture";
import { type Load, type LoadStats, makeApp } from "../src/index";

const AT = { latitude: 35.7108, longitude: 139.4385 };
const { network } = memoryNetwork([AT.longitude], [AT.latitude], []);
const load: Load = async () => ({ version: "routes-20261202-abcdef12", network: () => network });

/** The n-th mesh floods n m deep and holds 100 - n people. Every third mesh has no flood data */
const meshRow = (code: string, n: number) => ({
  code,
  population: 100 - n,
  households: 40,
  facilities: n,
  flood_depth_max: n % 3 === 2 ? null : n,
  low_lying_share: n % 2 ? 0.5 : 0,
});
const SMALL_AREAS = [
  { code: "132120010", name: "A", population: 900, nearest_station_distance: 300 },
  { code: "132120020", name: "B", population: 500, nearest_station_distance: 1200 },
  { code: "132120030", name: null, population: 700, nearest_station_distance: null },
];
const loadStats: LoadStats = async () => ({
  version: "area_profile-20261202-abcdef12",
  rows: async () => [],
  points: async () => [],
  ages: async () => [],
  cityMeshes: async (code) => (code === "13212" ? ["5339242211", "5339242212"] : []),
  conditions: async (codes) => codes.map(meshRow),
  smallAreaConditions: async (code) => (code === "13212" ? SMALL_AREAS : []),
});
const app = makeApp(load, loadStats);
const env = { DATASET: "queria/routes", STATS_DATASET: "queria/area_profile" };

type Result = { code: string; name?: string | null; population: number; values: object };
type Body = {
  total: number;
  results: Result[];
  next_cursor: string | null;
  error: { code: string; message: string };
};
const post = async (body: unknown) => {
  const res = await app.request(
    "/v1/filter",
    { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    env,
  );
  return { status: res.status, body: (await res.json()) as Body };
};
const circle = { center: AT, radius: 600 };
const deep = { column: "flood_depth_max", op: ">=", value: 3 };

describe("POST /v1/filter", () => {
  it("returns the meshes of a circle that meet the condition, most people first", async () => {
    const all = await post({ ...circle, where: { column: "population", op: ">", value: 0 } });
    const { status, body } = await post({ ...circle, where: deep });

    expect(status).toBe(200);
    expect(all.body.total).toBeGreaterThan(9);
    // Meshes 0 to 2 are shallow, and every third mesh after them has no flood data
    const known = Array.from({ length: all.body.total }, (_, n) => n).filter(
      (n) => n >= 3 && n % 3 !== 2,
    );
    expect(body.total).toBe(known.length);
    expect(body.results[0]).toMatchObject({ population: 97, values: { flood_depth_max: 3 } });
    expect(body.results.map((r) => r.population)).toEqual(known.map((n) => 100 - n));
  });

  it("keeps a mesh without data out of a negated condition", async () => {
    const shallow = await post({ ...circle, where: { not: deep } });

    expect(shallow.body.results.map((r) => r.population)).toEqual([100, 99]);
  });

  it("combines conditions with all and any, and sorts by a column", async () => {
    const { body } = await post({
      local_government_code: "13212",
      where: {
        any: [{ all: [deep, { column: "low_lying_share", op: ">", value: 0 }] }, { not: deep }],
      },
      sort: "facilities",
      order: "asc",
    });

    expect(body.results.map((r) => r.code)).toEqual(["5339242211", "5339242212"]);
    expect(body.results[0]?.values).toEqual({
      flood_depth_max: 0,
      low_lying_share: 0,
      facilities: 0,
    });
  });

  it("pages with limit and cursor", async () => {
    const where = { column: "population", op: ">", value: 0 };
    const first = await post({ ...circle, where, limit: 2 });
    const second = await post({ ...circle, where, limit: 2, cursor: first.body.next_cursor });

    expect(first.body.next_cursor).toBe("2");
    expect(second.body.results.map((r) => r.population)).toEqual([98, 97]);
  });

  it("returns the small areas of a municipality with their names", async () => {
    const { body } = await post({
      unit: "small_area",
      local_government_code: "13212",
      where: { column: "nearest_station_distance", op: "<=", value: 1500 },
    });
    const outside = await post({
      unit: "small_area",
      local_government_code: "13201",
      where: { column: "population", op: ">", value: 0 },
    });

    expect(body.results.map((r) => [r.code, r.name])).toEqual([
      ["132120010", "A"],
      ["132120020", "B"],
    ]);
    expect(outside.status).toBe(404);
  });

  it("rejects an unknown column, a column of the other unit and a circle of small areas", async () => {
    const unknown = await post({ ...circle, where: { column: "elevation", op: ">", value: 1 } });
    const other = await post({
      ...circle,
      where: { column: "nearest_station_distance", op: "<", value: 500 },
    });
    const sorted = await post({ ...circle, where: deep, sort: "elevation" });
    const area = await post({ ...circle, unit: "small_area", where: deep });

    expect([unknown.status, other.status, sorted.status, area.status]).toEqual([
      400, 400, 400, 400,
    ]);
    expect(unknown.body.error.message).toContain("elevation");
  });

  it("answers only POST", async () => {
    const res = await app.request("/v1/filter", {}, env);

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});
