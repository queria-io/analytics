import { mkdtempSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SourcePlugin } from "static-db-builder/build";
import { buildProject, describeSource } from "static-db-builder/build";
import { beforeAll, describe, expect, it, vi } from "vitest";

import config, { withTables } from "../sdb.config";
import {
  AGE_COLUMNS,
  CELL_SHARE_COLUMNS,
  CENSUS_COLUMNS,
  FACILITY_COLUMNS,
  FILTER_UNITS,
  PERCENTILE_COLUMNS,
} from "../src/columns";
import { fromIndex, type IndexFiles } from "../src/index-tables";

const OUT = process.env.INDEX_OUT ?? mkdtempSync(join(tmpdir(), "analytics-index-"));
const [FIRST, SECOND, LAST] = ["5339452611", "5339452612", "5339452711"];

const columns = (names: readonly string[], value: string) =>
  names.map((name) => `${value} as ${name}`).join(", ");

/** 条件の列。本番と同じく、収録の無い所を 0 にする列は null にせず、最後の行だけ値が無い */
const FILLED = ["flood_depth_max_m", "flood_share", "large_fill_share", "low_lying_share"];
const conditionColumns = (unit: keyof typeof FILTER_UNITS, skip: readonly string[]) =>
  Object.values(FILTER_UNITS[unit].columns)
    .filter((c) => !skip.includes(c))
    .map((c) => {
      const type = /_code$|_level$|_distance_m$/.test(c) ? "integer" : "double";
      return `${FILLED.includes(c) ? "coalesce(n, 0)" : "n"}::${type} as ${c}`;
    })
    .join(", ");

/** 本番のデータセットと同じ名前と型の、小さな表 */
const TABLES = {
  // 最後のメッシュは施設だけがあり、人が住んでいない
  indicators_by_mesh_250m: `with m as (
    select unnest(['${FIRST}', '${SECOND}', '${LAST}']) as mesh_code, unnest([100, 10, null])::bigint as n
  ) select mesh_code, ${columns(CENSUS_COLUMNS, "n")}, ${columns(FACILITY_COLUMNS, "coalesce(n, 1)")},
    ${columns(CELL_SHARE_COLUMNS, "case when n is not null then 0.0625::double end")},
    ${PERCENTILE_COLUMNS.map((c) => `${c === "facility_count_pct_national" ? "0.5::double" : "n / 8"} as ${c}`).join(", ")},
    ${conditionColumns("mesh_250m", ["census_population", "census_households", "facility_count"])} from m`,
  indicators_by_small_area: `with a as (
    select unnest(['13212001001', '13212001002']) as key_code, unnest([3, null])::bigint as n
  ) select key_code, '13212' as city_code, case when n is not null then '日野市多摩平一丁目' end as area_name,
    n as registry_population, n as registry_households, coalesce(n, 0) as facility_count,
    n as residential_price_median_yen_per_m2,
    ${conditionColumns("small_area", ["registry_population", "registry_households", "facility_count", "residential_price_median_yen_per_m2"])} from a`,
  facilities: `select * replace (longitude::double as longitude, latitude::double as latitude, count_weight::double as count_weight) from (values
    ('${FIRST}', 139.5, 35.5, 'food', '76', '7671', 0.6),
    ('${FIRST}', 139.6, 35.6, null, '58', null, 1),
    ('${LAST}', 139.7, 35.7, 'food', '76', null, 0.6),
    ('${LAST}', 139.8, 35.8, null, null, null, 1)
  ) t(mesh_code, longitude, latitude, category, industry_code, industry_detail_code, count_weight)`,
  // 2 行目は秘匿の町丁目
  population_by_age_and_small_area: `with a as (select unnest(['${FIRST}', '${LAST}']) as mesh_250m_code, unnest([7, null]) as n)
    select mesh_250m_code, 139.5::double as longitude, 35.5::double as latitude,
    ${columns([...AGE_COLUMNS, "age_unknown"], "n")} from a`,
  mesh_250m_by_city: `select '13212' as city_code, unnest(['${FIRST}', '${SECOND}']) as mesh_code
    union all select '13213', '${LAST}'`,
  indicators_by_industry: `select '76' as industry_code, '飲食店' as industry_name,
    ${columns(["facility_count", "population", "population_under_15", "population_15_64", "population_65_over", "households"], "5::bigint")}`,
};

const source: SourcePlugin = {
  async snapshot({ db }) {
    const tables: Awaited<ReturnType<SourcePlugin["snapshot"]>>["tables"] = {};
    for (const [name, sql] of Object.entries(TABLES)) {
      await db.run(`create table ${name} as ${sql}`);
      tables[name] = { relation: name, schema: await describeSource(db, name) };
    }
    return {
      version: "0123456789abcdef",
      createdAt: "2026-12-24T00:00:00Z",
      primary: "facilities",
      tables,
    };
  },
};

/** 手元の索引を、sdb deploy が置いたときと同じパスで読む */
const reads: string[] = [];
let revision = "a".repeat(64);
const local = (path: string) => join(OUT, path.replace(/^builds\/[^/]+\//, ""));
const io: IndexFiles = {
  files: async (path) => {
    reads.push(path);
    const encode = (value: object) =>
      new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
    const manifest = JSON.parse(await readFile(join(OUT, "data/manifest.json"), "utf8"));
    if (path.startsWith("current/"))
      return encode({
        format: 1,
        versions: [{ sourceVersion: manifest.sourceVersion, revision, percent: 100 }],
      });
    if (path.endsWith("manifest.json")) return encode({ ...manifest, revision });
    return new Uint8Array(await readFile(local(path))).buffer;
  },
  range: async (path, offset, length) => {
    reads.push(path);
    const file = await open(local(path));
    const data = new Uint8Array(length);
    await file.read(data, 0, length, offset);
    await file.close();
    return data.buffer;
  },
};

describe("fromIndex", () => {
  beforeAll(async () => {
    await buildProject({
      ...config,
      source: withTables(source),
      host: { ...config.host, directory: join(OUT, "data") },
      output: join(OUT, "sdb.generated.ts"),
    });
  }, 60_000);

  it("builds the index contract expected by the deployed reader", async () => {
    const built = await readFile(join(OUT, "sdb.generated.ts"), "utf8");
    expect(built).toBe(
      await readFile(join(import.meta.dirname, "../src/sdb.generated.ts"), "utf8"),
    );
  });

  it("returns the rows of the given meshes and leaves out meshes without rows", async () => {
    const tables = await fromIndex(io)();
    expect(tables.version).toBe("area_profile-20261224-01234567");
    const rows = await tables.rows([FIRST, LAST, "5339452699", FIRST]);
    expect(rows.map((r) => [r.mesh_code, r.census_population, r.facility_count])).toEqual([
      [FIRST, 100, 100],
      [LAST, null, 1],
    ]);
    expect(rows.map((r) => r.building_population_share_11)).toEqual([0.0625, null]);
    expect(rows[0].census_population_pct_national).toBe(12.5);
    expect(await tables.rows([])).toEqual([]);
    expect(await tables.points([LAST])).toHaveLength(2);
    expect(await tables.ages([FIRST, SECOND])).toMatchObject([{ male_0_4: 7, age_unknown: 7 }]);
    expect(await tables.ages([LAST])).toMatchObject([{ male_0_4: null, longitude: 139.5 }]);
    expect((await tables.cityMeshes("13212")).toSorted()).toEqual([FIRST, SECOND]);
    expect(await tables.cityMeshes("99999")).toEqual([]);
  });

  it("returns the condition columns of meshes and of the small areas of a municipality", async () => {
    const tables = await fromIndex(io)();
    expect(await tables.conditions([FIRST, LAST])).toMatchObject([
      { code: FIRST, population: 100, flood_depth_max: 100, use_district_code: 100 },
      { code: LAST, population: null, flood_depth_max: 0, tsunami_depth_max: null, facilities: 1 },
    ]);
    const areas = await tables.smallAreaConditions("13212");
    expect(areas).toMatchObject([
      {
        code: "13212001001",
        name: "日野市多摩平一丁目",
        population: 3,
        nearest_station_distance: 3,
      },
      { code: "13212001002", name: null, population: null, nearest_station_distance: null },
    ]);
    expect(await tables.smallAreaConditions("99999")).toEqual([]);
  });

  it("returns demand, the stores of 2-digit and 4-digit industries, and the industries", async () => {
    const tables = await fromIndex(io)();
    expect(await tables.demand([FIRST, LAST], "households")).toEqual(
      new Map([
        [FIRST, 100],
        [LAST, null],
      ]),
    );
    const count = async (codes: string[]) => (await tables.stores([FIRST, LAST], codes)).length;
    expect(await count(["76"])).toBe(2);
    expect(await count(["7671"])).toBe(1);
    expect(await count(["7671", "58"])).toBe(2);
    expect((await tables.industries()).get("76")).toMatchObject({
      industry_name: "飲食店",
      facility_count: 5,
      households: 5,
    });
    expect((await tables.industries(["99"])).size).toBe(0);
  });

  it("keeps the open version, and switches in the background a minute after a deploy", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const load = fromIndex(io);
      const first = await load();
      reads.length = 0;
      expect(await load()).toBe(first);
      expect(reads).toEqual([]);
      revision = "b".repeat(64);
      vi.setSystemTime(Date.now() + 61_000);
      const pending: Promise<unknown>[] = [];
      expect(await load((p) => pending.push(p))).toBe(first);
      await Promise.all(pending);
      const second = await load();
      expect(second).not.toBe(first);
      reads.length = 0;
      await second.rows([FIRST]);
      expect(reads.every((path) => path.startsWith(`builds/${revision}/`))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a failed first read as unavailable, and reads again on the next call", async () => {
    let fail = true;
    const load = fromIndex({
      ...io,
      files: (path) => (fail ? Promise.reject(new Error("R2")) : io.files(path)),
    });
    await expect(load()).rejects.toThrow("cannot read the index");
    fail = false;
    expect((await load()).version).toContain("area_profile");
  });
});
