// 範囲の中の各年1月1日の推計人口 (stats の year)。Queria の population_estimates データセットの
// current_population.population_by_mesh_250m (250m メッシュ × 年ごとに 1 行) を合計する。国勢調査の値とは別の推計なので、
// 応答では census と分けて返す。端のメッシュは census と同じ割合 (cells.ts の populationShares) で按分する
import { type DataFile, follow, tableFiles, type Version } from "@queria-io/fdl-files";
import type { MeshShare } from "@queria-io/routes";

import { type DataOrigin, datasetStore, versionName } from "./api/dataset";
import { Unavailable } from "./api/errors";
import { readRows } from "./stats";

export const ESTIMATES_TABLE = "current_population.population_by_mesh_250m";

export const ESTIMATE_COLUMNS = [
  "population",
  "population_under_15",
  "population_15_64",
  "population_65_over",
  "population_75_over",
] as const;

export type EstimateRow = { mesh_code: string } & Record<(typeof ESTIMATE_COLUMNS)[number], number>;

export type EstimatesTable = {
  version: string;
  /** 推計のある年 (昇順) */
  years: number[];
  /** その年のメッシュコードの行。人口の無いメッシュは行が無い */
  rows: (codes: string[], year: number) => Promise<EstimateRow[]>;
};

export type LoadEstimates = (waitUntil?: (p: Promise<unknown>) => void) => Promise<EstimatesTable>;

/** 表のファイルは年ごと・1 次メッシュごとに分かれている */
export const yearOf = (key: string): number => {
  const year = /\/year=(\d{4})\//.exec(key)?.[1];
  if (!year) throw new Unavailable(`${ESTIMATES_TABLE} has a file without a year: ${key}`);
  return Number(year);
};

/** メッシュの値に範囲に入る割合を掛けて合計し、人数を整数に丸める。meshes は推計人口のあるメッシュの数 */
export const estimatesOf = (shares: MeshShare[], rows: EstimateRow[]) => {
  const byCode = new Map(rows.map((r) => [r.mesh_code, r]));
  const sum = (column: (typeof ESTIMATE_COLUMNS)[number]) =>
    Math.round(
      shares.reduce((s, { code, share }) => s + (byCode.get(code)?.[column] ?? 0) * share, 0),
    );
  return {
    population: sum("population"),
    population_under_15: sum("population_under_15"),
    population_15_64: sum("population_15_64"),
    population_65_over: sum("population_65_over"),
    population_75_over: sum("population_75_over"),
    meshes: shares.filter((s) => byCode.has(s.code)).length,
  };
};

/** Queria のデータセットの公開中の最新版を読む */
export const fromEstimatesDataset = (dataset: string, origin: DataOrigin = {}): LoadEstimates => {
  const store = datasetStore(dataset, origin);
  const load = (v: Version): EstimatesTable => {
    const files = tableFiles(v, ESTIMATES_TABLE);
    if (!files) throw new Unavailable(`${ESTIMATES_TABLE} is missing`);
    const byYear = Map.groupBy<number, DataFile>(files, (f) => yearOf(f.key));
    return {
      version: versionName(dataset.split("/").at(-1)!, v),
      years: [...byYear.keys()].toSorted((a, b) => a - b),
      rows: async (codes, year) =>
        codes.length
          ? readRows<EstimateRow>(
              store,
              byYear.get(year) ?? [],
              codes,
              ["mesh_code", ...ESTIMATE_COLUMNS],
              "span",
            )
          : [],
    };
  };
  const followed = follow(store, load, "latest", [ESTIMATES_TABLE]);
  return async (waitUntil) => (await followed(waitUntil)).value;
};
