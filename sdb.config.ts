// 250m メッシュ・施設・町丁目・市区町村・業種の表の索引を作る設定。sdb deploy が R2 に置き、src/index-tables.ts が読む
import { fdlSource } from "@queria-io/fdl-files/sdb";
import { describeSource, type SourcePlugin } from "static-db-builder/build";
import type { Config } from "static-db-builder/config";
import { all } from "static-db-builder/engine/parquet";
import { exact } from "static-db-builder/engine/sstable";
import { r2 } from "static-db-builder/host/r2";
import { views } from "static-db-builder/source/views";

import {
  AGE_COLUMNS,
  CELL_SHARE_COLUMNS,
  CENSUS_COLUMNS,
  DEMAND_COLUMNS,
  DEMANDS,
  FACILITY_COLUMNS,
  FILTER_UNITS,
  PERCENTILE_COLUMNS,
} from "./src/columns.ts";

const fdl = fdlSource(describeSource);

/** 人数と件数の列。BIGINT は索引に文字列で入り、読むたびに変換がいるので INTEGER にする */
const integers = (columns: readonly string[]) => columns.map((c) => `${c}::integer as ${c}`);
const select = (table: string, columns: readonly string[]) =>
  `select ${columns.join(", ")} from ${table}`;

const MESHES = "indicators_by_mesh_250m";

/** /v1/filter が読む列。条件の名前で置き、人数と件数は INTEGER にする */
const conditions = (unit: keyof typeof FILTER_UNITS, lead: readonly string[]) => {
  const { table, code, columns } = FILTER_UNITS[unit];
  const counts = new Set(["population", "households", "facilities", "residential_price_median"]);
  return select(table, [
    `${code} as code`,
    ...lead,
    ...Object.entries(columns).map(
      ([name, column]) => `${column}${counts.has(name) ? "::integer" : ""} as ${name}`,
    ),
  ]);
};

/** area_profile の表から、API が読む列だけの表を作る。テストは手元の表を渡す */
export const withTables = (source: SourcePlugin) =>
  views(source, {
    meshes: select(MESHES, [
      "mesh_code",
      ...integers(CENSUS_COLUMNS),
      // 飲食店は見込みの合計なので小数。合計してから丸める
      ...FACILITY_COLUMNS.map((c) => `${c}::double as ${c}`),
      ...CELL_SHARE_COLUMNS,
      ...PERCENTILE_COLUMNS,
    ]),
    // /v1/saturation は需要の列だけを広く読むので、分けて置く
    demands: select(MESHES, ["mesh_code", ...integers(DEMAND_COLUMNS)]),
    facilities: select("facilities", [
      "mesh_code",
      "longitude",
      "latitude",
      "category",
      "industry_code",
      "industry_detail_code",
      "count_weight",
    ]),
    small_areas: select("population_by_age_and_small_area", [
      "mesh_250m_code",
      "longitude",
      "latitude",
      ...AGE_COLUMNS,
      "age_unknown",
    ]),
    city_meshes: select("mesh_250m_by_city", ["city_code", "mesh_code"]),
    conditions: conditions("mesh_250m", []),
    small_area_conditions: conditions("small_area", ["city_code", "area_name as name"]),
    industries: select("indicators_by_industry", [
      "industry_code",
      "industry_name",
      ...integers(["facility_count", ...DEMANDS]),
    ]),
  });

export default {
  source: withTables(
    fdl("https://data.queria.io/datasets/queria/area_profile/", {
      version: process.env.SDB_FDL_VERSION,
      schema: "profile",
    }),
  ),
  indexes: {
    meshes: { byMesh: exact("mesh_code") },
    demands: { byMesh: exact("mesh_code") },
    facilities: { byMesh: exact("mesh_code") },
    small_areas: { byMesh: exact("mesh_250m_code") },
    city_meshes: { byCity: exact("city_code") },
    conditions: { byMesh: exact("code") },
    small_area_conditions: { byCity: exact("city_code") },
    industries: { all: all({ order: ["industry_code"] }) },
  },
  host: r2({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "",
    bucket: process.env.R2_INDEX_BUCKET ?? "analytics-tables-stg",
  }),
} satisfies Config;
