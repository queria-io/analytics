// 到達圏の中の人口・世帯・施設 (stats)。Queria の area_profile データセットの profile.indicators_by_mesh_250m (国勢調査の 250m メッシュ
// ごとの人口と世帯、施設の件数) を、到達圏が重なる面積の割合 (@queria-io/routes の meshShares) で按分して合計する。
// メッシュの中では人が一様に住んでいると仮定する。施設は按分せず、到達圏の端のメッシュだけ profile.facilities の
// 点が到達圏に入るかで数える
import {
  cacheApiFooterCache,
  type Condition,
  type DataFile,
  openParquet,
  readWhere,
  openRef,
  readRows as readParquetRows,
  type RowRange,
  rowRangesFor,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl-js";
import type { MeshShare, MultiPolygon } from "@queria-io/routes";

import { Unavailable, versionName, type DataOptions, datasetStore } from "./source";

export const MESH_TABLE = "profile.indicators_by_mesh_250m";
export const FACILITY_TABLE = "profile.facilities";
export const CITY_TABLE = "profile.mesh_250m_by_city";

/**
 * 按分して合計する国勢調査の列。応答では census_ を外した名前で返す。年齢は 0〜14・15〜64・65 以上・75 以上・
 * 85 以上・95 以上 (以上の区分は上の区分を含む) で、それぞれ男女別の列がある
 */
export const CENSUS_COLUMNS = [
  "census_population",
  "census_population_male",
  "census_population_female",
  "census_population_under_15",
  "census_population_under_15_male",
  "census_population_under_15_female",
  "census_population_15_64",
  "census_population_15_64_male",
  "census_population_15_64_female",
  "census_population_65_over",
  "census_population_65_over_male",
  "census_population_65_over_female",
  "census_population_75_over",
  "census_population_75_over_male",
  "census_population_75_over_female",
  "census_population_85_over",
  "census_population_85_over_male",
  "census_population_85_over_female",
  "census_population_95_over",
  "census_population_95_over_male",
  "census_population_95_over_female",
  "census_foreign_population",
  "census_households",
  "census_general_households",
  "census_households_1_person",
  "census_households_2_person",
  "census_households_3_person",
  "census_households_4_person",
  "census_households_5_person",
  "census_households_6_person",
  "census_households_7_over_person",
  "census_nuclear_family_households",
  "census_households_with_under_6",
  "census_households_with_65_over",
  "census_elderly_single_households",
  "census_elderly_couple_households",
] as const;

/** 按分して合計する施設の件数の列 (Queria の poi の閉店を除いた店舗・施設を 250m メッシュで数えたもの) */
export const FACILITY_COLUMNS = [
  "facility_count",
  "food_count",
  "grocery_count",
  "shopping_count",
  "medical_count",
  "education_count",
] as const;

/**
 * パーセンタイルの列 (profile.indicators_by_mesh_250m の <指標>_pct_national・_pct_prefecture・_pct_city)。
 * 全国・同じ都道府県・同じ市区町村のメッシュの中で、値がこのメッシュより小さいメッシュの割合 (0〜100)。
 * 応答の名前と、データセットの指標の列
 */
const PERCENTILE_OF = {
  population: "census_population",
  aged_65_over_rate: "census_aged_65_over_rate",
  facilities: "facility_count",
} as const;
const SCOPES = ["national", "prefecture", "city"] as const;

export const PERCENTILE_COLUMNS = Object.values(PERCENTILE_OF).flatMap((c) =>
  SCOPES.map((s) => `${c}_pct_${s}` as const),
);

/**
 * 件数に数えていない、食品営業許可の台帳がある区市町村で台帳に載っていない地図データだけの飲食店 (中分類 76・77) の数。
 * 含めて数えるときは facility_count と food_count に足す
 */
export const UNLISTED_COLUMN = "registry_unlisted_count";

type Column =
  | (typeof CENSUS_COLUMNS)[number]
  | (typeof FACILITY_COLUMNS)[number]
  | typeof UNLISTED_COLUMN
  | (typeof PERCENTILE_COLUMNS)[number];

export type MeshRow = { mesh_code: string } & Partial<Record<Column, number | bigint | null>>;

/** 店舗・施設 1 件。category は food・grocery・shopping・medical・education か、どれでもなければ null */
export type FacilityPoint = {
  mesh_code: string;
  longitude: number;
  latitude: number;
  category: string | null;
  /** 台帳に無い地図データだけの飲食店。既定では数えない */
  registry_unlisted?: boolean | null;
};

/**
 * メッシュの表。rows はメッシュコードの行を返す (行の無いメッシュは人口も施設も 0)。
 * points はメッシュコードの店舗・施設の点を返す
 */
export type MeshTable = {
  version: string;
  /** withPercentile が true のときだけパーセンタイルの列も読む (meshes を求められたとき) */
  rows: (codes: string[], withPercentile?: boolean) => Promise<MeshRow[]>;
  points: (codes: string[]) => Promise<FacilityPoint[]>;
  /** 市区町村コードの 250m メッシュ (profile.mesh_250m_by_city)。テストの表では省いてよい */
  cityMeshes?: (cityCode: string) => Promise<string[]>;
};

export type LoadMeshes = (waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

/** 合計と、値のあるメッシュの数 */
export type Sums = Record<string, number> & { meshes: number };

const sumOf = (
  shares: MeshShare[],
  byCode: Map<string, MeshRow>,
  columns: readonly Column[],
  rename: (column: Column) => string,
): Sums => {
  const sum = (column: Column) =>
    Math.round(
      shares.reduce((s, { code, share }) => s + Number(byCode.get(code)?.[column] ?? 0) * share, 0),
    );
  const meshes = shares.filter((s) => byCode.get(s.code)?.[columns[0]] != null).length;
  return { ...Object.fromEntries(columns.map((c) => [rename(c), sum(c)])), meshes };
};

const byCodeOf = (rows: MeshRow[]) => new Map(rows.map((r) => [r.mesh_code, r]));

/**
 * 国勢調査の値に重なる割合を掛けて合計し、人数は整数に丸める。秘匿で内訳が NULL のメッシュは 0 として数える。
 * meshes は人口の行がある (施設だけのメッシュを除く) メッシュの数
 */
export const censusOf = (shares: MeshShare[], rows: MeshRow[]): Sums =>
  sumOf(shares, byCodeOf(rows), CENSUS_COLUMNS, (c) => c.replace(/^census_/, ""));

/** insideOf が辺を振り分ける緯度の帯の高さ (度)。250m メッシュの南北の幅 (7.5 秒) */
const BAND = 7.5 / 3600;
/**
 * これより多くの帯にまたがる辺は帯に振り分けず、どの点でも見る。利用者が渡す南北に長い辺の多い多角形で、
 * 振り分けの数が「辺の数 × 帯の数」まで膨らまないようにする
 */
const MAX_EDGE_BANDS = 64;

type Edge = [number, number, number, number];

/**
 * 点が範囲 (穴を含む) の中にあるかを返す関数。水平の半直線と交わる辺の数の偶奇で決める。辺を緯度の帯に振り分けておき、
 * 点と同じ帯の辺だけを見る。車 30 分の到達圏 (頂点 1.6 万) の端の施設 3 万件を、辺を全部見ると 7 秒かかった
 */
export const insideOf = (area: MultiPolygon) => {
  const bandOf = (y: number) => Math.floor(y / BAND);
  const bands = new Map<number, Edge[]>();
  const long: Edge[] = [];
  area.coordinates.flat().forEach((ring) =>
    ring.forEach(([x, y], i) => {
      const [nx, ny] = ring[(i + 1) % ring.length];
      const edge: Edge = [x, y, nx, ny];
      const [lo, hi] = [bandOf(Math.min(y, ny)), bandOf(Math.max(y, ny))];
      if (hi - lo >= MAX_EDGE_BANDS) {
        long.push(edge);
        return;
      }
      for (let b = lo; b <= hi; b++) {
        const list = bands.get(b);
        if (list) list.push(edge);
        else bands.set(b, [edge]);
      }
    }),
  );
  const crossings = (edges: Edge[], px: number, py: number, odd: boolean) =>
    edges.reduce(
      (o, [x, y, nx, ny]) =>
        y > py !== ny > py && px < ((nx - x) * (py - y)) / (ny - y) + x ? !o : o,
      odd,
    );
  return ([px, py]: readonly [number, number]): boolean =>
    crossings(long, px, py, crossings(bands.get(bandOf(py)) ?? [], px, py, false));
};

/** 到達圏の端 (一部だけ重なる) のメッシュ。施設はこのメッシュの点だけを読む */
export const edgeMeshes = (shares: MeshShare[]): string[] =>
  shares.filter((s) => s.share < 1).map((s) => s.code);

/**
 * 施設の件数。到達圏に丸ごと入るメッシュは profile.indicators_by_mesh_250m の件数を足し、端のメッシュは点 (points) のうち
 * 到達圏に入るものを数える。meshes は施設の件数の行があるメッシュの数
 */
export const facilitiesOf = (
  shares: MeshShare[],
  rows: MeshRow[],
  points: FacilityPoint[],
  area: MultiPolygon,
  includeUnlisted = false,
): Sums => {
  const byCode = byCodeOf(rows);
  const whole = shares.filter((s) => s.share >= 1);
  const counts = sumOf(whole, byCode, FACILITY_COLUMNS, (c) => c);
  // 台帳に無い店は飲食店 (food) だけなので、含めるときは全体と food に足す
  const unlisted = includeUnlisted
    ? sumOf(whole, byCode, [UNLISTED_COLUMN], (c) => c)[UNLISTED_COLUMN]
    : 0;
  const inner: Record<string, number> = {
    ...counts,
    facility_count: counts.facility_count + unlisted,
    food_count: counts.food_count + unlisted,
  };
  const edge = new Set(edgeMeshes(shares));
  const inside = insideOf(area);
  const counted = points
    .filter((p) => includeUnlisted || !p.registry_unlisted)
    .filter((p) => edge.has(p.mesh_code) && inside([p.longitude, p.latitude]))
    .flatMap((p) => ["facility_count", ...(p.category ? [`${p.category}_count`] : [])]);
  const count = (c: string) => inner[c] + counted.filter((k) => k === c).length;
  const meshes = shares.filter((s) => byCode.get(s.code)?.facility_count != null).length;
  return { ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, count(c)])), meshes };
};

/** 地図に塗るための、メッシュごとの重なる割合と値 (按分する前の値) */
export type MeshValue = {
  mesh_code: string;
  share: number;
  population: number | null;
  households: number | null;
  facilities: number | null;
  percentile: Record<keyof typeof PERCENTILE_OF, Percentile>;
};

/** 全国・都道府県・市区町村の中のパーセンタイル */
export type Percentile = Record<(typeof SCOPES)[number], number | null>;

const num = (v: number | bigint | null | undefined) => (v == null ? null : Number(v));

const percentileOf = (row: MeshRow | undefined) => {
  const of = (column: (typeof PERCENTILE_OF)[keyof typeof PERCENTILE_OF]): Percentile => ({
    national: num(row?.[`${column}_pct_national`]),
    prefecture: num(row?.[`${column}_pct_prefecture`]),
    city: num(row?.[`${column}_pct_city`]),
  });
  return {
    population: of(PERCENTILE_OF.population),
    aged_65_over_rate: of(PERCENTILE_OF.aged_65_over_rate),
    facilities: of(PERCENTILE_OF.facilities),
  };
};

/** 重なる割合は小数 4 桁に丸める。行の無いメッシュは値とパーセンタイルを null にする */
export const meshValuesOf = (
  shares: MeshShare[],
  rows: MeshRow[],
  includeUnlisted = false,
): MeshValue[] => {
  const byCode = byCodeOf(rows);
  return shares.map(({ code, share }) => {
    const row = byCode.get(code);
    return {
      mesh_code: code,
      share: Math.round(share * 1e4) / 1e4,
      population: num(row?.census_population),
      households: num(row?.census_households),
      facilities:
        includeUnlisted && row?.facility_count != null
          ? Number(row.facility_count) + Number(row[UNLISTED_COLUMN] ?? 0)
          : num(row?.facility_count),
      percentile: percentileOf(row),
    };
  });
};

/** Parquet のフッターを置く拠点のキャッシュ。Workers の外 (テスト) では使わない */
const footerCache = () =>
  typeof caches === "undefined" ? undefined : cacheApiFooterCache(caches.default);

/** 1 次メッシュ (上 4 桁) ごとに分けて書いたファイルの、その 1 次メッシュ。分けていなければ undefined */
const mesh80kmOf = (file: DataFile) => /mesh_80km_code=(\d{4})/.exec(file.key)?.[1];

/**
 * 読む行グループの絞り方。メッシュの表は到達圏が重なるメッシュをほぼ全部読むので、最小から最大までの範囲 (span) で読む。
 * 施設の点は端のメッシュだけを読み、端は輪になってコードの順に散らばるので、コードのどれかを含む行グループ (each) だけを読む
 */
type Pick = "span" | "each";
const conditionOf = (pick: Pick, sorted: string[]): Condition =>
  pick === "each" ? { in: sorted } : { gte: sorted[0], lte: sorted.at(-1)! };

/** 1 次メッシュごとに分けて mesh_code の順に並べた表から、メッシュコードの行を読む */
export const readRows = async <T extends { mesh_code: string }>(
  store: Store,
  files: DataFile[],
  codes: string[],
  columns: string[],
  pick: Pick,
  keep: (row: T) => boolean = () => true,
): Promise<T[]> => {
  const cache = footerCache();
  const wanted = new Set(codes);
  const groups = Map.groupBy(codes, (c) => c.slice(0, 4));
  // ファイルは mesh_code の順に並ぶ。1 次メッシュの中では 2 次メッシュの行・列、3 次メッシュの行の順なので、
  // 上 7 桁 (東西 10km・南北 1km の帯) ごとに最小・最大で行グループを絞り、要るメッシュだけ残す。
  // まとめて最小・最大で読むと、南北に長い範囲では 1 次メッシュの東西いっぱいの行まで読む。
  // 1 つの行グループに帯がいくつも入るので、帯ごとの行グループを重ねてから 1 回ずつ読む
  const read = async (file: DataFile, group: string[]) => {
    const parquet = await openParquet(store, file, { cache });
    if (pick === "each") {
      const rows = await readWhere<T>(
        parquet,
        "mesh_code",
        conditionOf(pick, group.toSorted()),
        columns,
      );
      return rows.filter((r) => wanted.has(r.mesh_code) && keep(r));
    }
    const column = parquet.columns?.find((c) => c.name === "mesh_code")?.physical ?? "mesh_code";
    const ranges = [...Map.groupBy(group.toSorted(), (c) => c.slice(0, 7)).values()]
      .flatMap((strip) =>
        rowRangesFor(parquet.metadata, column, { gte: strip[0], lte: strip[strip.length - 1] }),
      )
      .toSorted((a, b) => a.rowStart - b.rowStart)
      .reduce<RowRange[]>((out, r) => {
        const last = out.at(-1);
        if (last && r.rowStart <= last.rowEnd) last.rowEnd = Math.max(last.rowEnd, r.rowEnd);
        else out.push({ ...r });
        return out;
      }, []);
    const rows = await Promise.all(
      ranges.map((range) => readParquetRows<T>(parquet, { ...range, columns })),
    );
    return rows.flat().filter((r) => wanted.has(r.mesh_code) && keep(r));
  };
  const parts = files.every(mesh80kmOf)
    ? files.flatMap((f) => {
        const group = groups.get(mesh80kmOf(f)!);
        return group ? [read(f, group)] : [];
      })
    : files.map((f) => read(f, codes));
  return (await Promise.all(parts)).flat();
};

/** Queria のデータセットの refs/heads/main が指すバージョンの profile.indicators_by_mesh_250m と profile.facilities を読む */
export const fromMeshDataset = (dataset: string, options: DataOptions = {}): LoadMeshes => {
  const store = datasetStore(dataset, options);
  const main = openRef(store, "refs/heads/main");
  return async (waitUntil) => {
    const v: Version = await main.current();
    waitUntil?.(main.refresh().catch(console.error));
    const meshFiles = tableFiles(v, MESH_TABLE);
    if (!meshFiles) throw new Unavailable(`${MESH_TABLE} is missing`);
    // 施設の点の表は facilities を求められたときだけ読む。無いバージョンでも census と meshes は返す
    const pointFiles = tableFiles(v, FACILITY_TABLE);
    const meshColumns = ["mesh_code", ...CENSUS_COLUMNS, ...FACILITY_COLUMNS, UNLISTED_COLUMN];
    const pointColumns = ["mesh_code", "longitude", "latitude", "category", "registry_unlisted"];
    return {
      version: versionName(v, dataset.split("/").at(-1)!),
      rows: async (codes, withPercentile = false) =>
        codes.length
          ? readRows<MeshRow>(
              store,
              meshFiles,
              codes,
              [...meshColumns, ...(withPercentile ? PERCENTILE_COLUMNS : [])],
              "span",
            )
          : [],
      points: async (codes) => {
        if (!codes.length) return [];
        if (!pointFiles) throw new Unavailable(`${FACILITY_TABLE} is missing`);
        return readRows<FacilityPoint>(store, pointFiles, codes, pointColumns, "each");
      },
      cityMeshes: async (cityCode) => {
        const files = tableFiles(v, CITY_TABLE);
        if (!files) throw new Unavailable(`${CITY_TABLE} is missing`);
        // city_code の順に並べた表なので、行グループの最小・最大で読む範囲を絞る
        const rows = await Promise.all(
          files.map(async (f) =>
            readWhere<{ mesh_code: string }>(
              await openParquet(store, f, { cache: footerCache() }),
              "city_code",
              cityCode,
              ["mesh_code"],
            ),
          ),
        );
        return rows.flat().map((r) => r.mesh_code);
      },
    };
  };
};
