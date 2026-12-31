// 到達圏の中の人口・世帯・施設 (stats)。Queria の area_profile データセットの profile.indicators_by_mesh_250m (国勢調査の 250m メッシュ
// ごとの人口と世帯、施設の件数) を合計する。到達圏の端のメッシュの人口と世帯は、住宅のある位置で決めた割合
// (cells.ts の populationShares) で按分する。施設は按分せず、到達圏の端のメッシュだけ profile.facilities の
// 点が到達圏に入るかで数える
import {
  cacheApiFooterCache,
  type Condition,
  type DataFile,
  follow,
  openParquet,
  readRows as readParquetRows,
  readWhere,
  type RowRange,
  rowRangesFor,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl-files";
import type { MeshShare, MultiPolygon } from "@queria-io/routes";

import {
  AGE_COLUMNS,
  AGE_LAST,
  AGE_STARTS,
  ageColumn,
  CELL_SHARE_COLUMNS,
  CENSUS_COLUMNS,
  type ConditionRow,
  FACILITY_COLUMNS,
  FILTER_UNITS,
  type FilterUnit,
  PERCENTILE_COLUMNS,
  PERCENTILE_OF,
  SCOPES,
} from "./columns";
import { type DataOrigin, datasetStore, versionName } from "./api/dataset";
import { Unavailable } from "./api/errors";

export const MESH_TABLE = "profile.indicators_by_mesh_250m";
export const FACILITY_TABLE = "profile.facilities";
export const AGE_TABLE = "profile.population_by_age_and_small_area";
export const CITY_TABLE = "profile.mesh_250m_by_city";
export const SMALL_AREA_TABLE = "profile.indicators_by_small_area";

type Column =
  | (typeof CENSUS_COLUMNS)[number]
  | (typeof FACILITY_COLUMNS)[number]
  | (typeof CELL_SHARE_COLUMNS)[number]
  | (typeof PERCENTILE_COLUMNS)[number];

export type MeshRow = { mesh_code: string } & Partial<Record<Column, number | bigint | null>>;

/** 店舗・施設 1 件。category は food・grocery・shopping・medical・education か、どれでもなければ null */
export type FacilityPoint = {
  mesh_code: string;
  longitude: number;
  latitude: number;
  category: string | null;
  /** 件数を数えるときに合計する値 (0〜1)。飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み。ほかは 1 */
  count_weight: number;
};

/** 町丁目 1 つの代表点と男女別の年齢階級の人口。秘匿の町丁目は人口が null */
export type AgeRow = {
  mesh_250m_code: string;
  longitude: number;
  latitude: number;
  age_unknown: number | null;
  [column: string]: string | number | null | undefined;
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
  /** 代表点がメッシュに入る町丁目の年齢階級 (profile.population_by_age_and_small_area)。テストの表では省いてよい */
  ages?: (codes: string[]) => Promise<AgeRow[]>;
  /** 市区町村コードの 250m メッシュ (profile.mesh_250m_by_city)。テストの表では省いてよい */
  cityMeshes?: (cityCode: string) => Promise<string[]>;
  /** /v1/filter の条件の列を持つ、メッシュコードの行。テストの表では省いてよい */
  conditions?: (codes: string[]) => Promise<ConditionRow[]>;
  /** /v1/filter の条件の列を持つ、市区町村の町丁目の行 (profile.indicators_by_small_area)。テストの表では省いてよい */
  smallAreaConditions?: (cityCode: string) => Promise<ConditionRow[]>;
};

/** データセットの列の名前で読んだ行を、条件の名前の行にする */
export const conditionRowOf =
  (unit: FilterUnit) =>
  (row: Record<string, unknown>): ConditionRow => ({
    code: String(row[FILTER_UNITS[unit].code]),
    ...(typeof row.area_name === "string" && { name: row.area_name }),
    ...Object.fromEntries(
      Object.entries(FILTER_UNITS[unit].columns).map(([name, column]) => [
        name,
        // 施設の件数は飲食店の重みを足した小数なので、索引 (sdb.config.ts) と同じく整数に丸める
        row[column] == null
          ? null
          : name === "facilities"
            ? Math.round(Number(row[column]))
            : Number(row[column]),
      ]),
    ),
  });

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
 * 国勢調査の値に、範囲に入る割合 (populationShares) を掛けて合計し、人数は整数に丸める。秘匿で内訳が NULL のメッシュは 0 として数える。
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
 * 到達圏に入るものの count_weight を足して、整数に丸める。meshes は施設の件数の行があるメッシュの数
 */
export const facilitiesOf = (
  shares: MeshShare[],
  rows: MeshRow[],
  points: FacilityPoint[],
  area: MultiPolygon,
): Sums => {
  const byCode = byCodeOf(rows);
  const inner = shares.filter((s) => s.share >= 1).map((s) => byCode.get(s.code));
  const edge = new Set(edgeMeshes(shares));
  const inside = insideOf(area);
  const counted = points.filter((p) => edge.has(p.mesh_code) && inside([p.longitude, p.latitude]));
  const count = (c: (typeof FACILITY_COLUMNS)[number]) =>
    Math.round(
      inner.reduce((s, row) => s + Number(row?.[c] ?? 0), 0) +
        counted
          .filter((p) => c === "facility_count" || c === `${p.category}_count`)
          .reduce((s, p) => s + p.count_weight, 0),
    );
  const meshes = shares.filter((s) => byCode.get(s.code)?.facility_count != null).length;
  return { ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, count(c)])), meshes };
};

/**
 * 男女別の年齢階級の人口。町丁目は按分せず、代表点が範囲に入るものをまるごと合計する。秘匿の町丁目の人口は
 * 合算先の町丁目に含まれるので、数だけを suppressed_small_areas で返す
 */
export const agesOf = (rows: AgeRow[], area: MultiPolygon) => {
  const inside = insideOf(area);
  const within = rows.filter((r) => inside([r.longitude, r.latitude]));
  const known = within.filter((r) => r[ageColumn("male", 0)] != null);
  const sum = (column: string) => known.reduce((s, r) => s + Number(r[column] ?? 0), 0);
  return {
    groups: AGE_STARTS.map((start) => ({
      age_from: start,
      age_to: start === AGE_LAST ? null : start + 4,
      male: sum(ageColumn("male", start)),
      female: sum(ageColumn("female", start)),
    })),
    age_unknown: sum("age_unknown"),
    small_areas: known.length,
    suppressed_small_areas: within.length - known.length,
  };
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
export const meshValuesOf = (shares: MeshShare[], rows: MeshRow[]): MeshValue[] => {
  const byCode = byCodeOf(rows);
  return shares.map(({ code, share }) => {
    const row = byCode.get(code);
    return {
      mesh_code: code,
      share: Math.round(share * 1e4) / 1e4,
      population: num(row?.census_population),
      households: num(row?.census_households),
      facilities: row?.facility_count == null ? null : Math.round(Number(row.facility_count)),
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

/** 1 次メッシュごとに分けてメッシュコード (key の列) の順に並べた表から、メッシュコードの行を読む */
export const readRows = async <T extends object>(
  store: Store,
  files: DataFile[],
  codes: string[],
  columns: string[],
  pick: Pick,
  keep: (row: T) => boolean = () => true,
  key: "mesh_code" | "mesh_250m_code" = "mesh_code",
): Promise<T[]> => {
  const codeOf = (row: T) => (row as Record<string, unknown>)[key] as string;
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
      const rows = await readWhere<T>(parquet, key, conditionOf(pick, group.toSorted()), columns);
      return rows.filter((r) => wanted.has(codeOf(r)) && keep(r));
    }
    const column = parquet.columns?.find((c) => c.name === key)?.physical ?? key;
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
    return rows.flat().filter((r) => wanted.has(codeOf(r)) && keep(r));
  };
  const parts = files.every(mesh80kmOf)
    ? files.flatMap((f) => {
        const group = groups.get(mesh80kmOf(f)!);
        return group ? [read(f, group)] : [];
      })
    : files.map((f) => read(f, codes));
  return (await Promise.all(parts)).flat();
};

/** Queria のデータセットの最新のバージョンの profile.indicators_by_mesh_250m と profile.facilities を読む */
export const fromMeshDataset = (dataset: string, origin: DataOrigin = {}): LoadMeshes => {
  const store = datasetStore(dataset, origin);
  const load = (v: Version): MeshTable => {
    const meshFiles = tableFiles(v, MESH_TABLE);
    if (!meshFiles) throw new Unavailable(`${MESH_TABLE} is missing`);
    // 施設の点の表は facilities を求められたときだけ読む。無いバージョンでも census と meshes は返す
    const pointFiles = tableFiles(v, FACILITY_TABLE);
    const ageFiles = tableFiles(v, AGE_TABLE);
    const meshColumns = [
      "mesh_code",
      ...CENSUS_COLUMNS,
      ...FACILITY_COLUMNS,
      ...CELL_SHARE_COLUMNS,
    ];
    const pointColumns = ["mesh_code", "longitude", "latitude", "category", "count_weight"];
    return {
      version: versionName(dataset.split("/").at(-1)!, v),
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
      ages: async (codes) => {
        if (!codes.length) return [];
        if (!ageFiles) throw new Unavailable(`${AGE_TABLE} is missing`);
        const columns = ["mesh_250m_code", "longitude", "latitude", ...AGE_COLUMNS, "age_unknown"];
        return readRows<AgeRow>(
          store,
          ageFiles,
          codes,
          columns,
          "span",
          undefined,
          "mesh_250m_code",
        );
      },
      conditions: async (codes) => {
        const { code, columns } = FILTER_UNITS.mesh_250m;
        const rows = codes.length
          ? await readRows<Record<string, unknown>>(
              store,
              meshFiles,
              codes,
              [code, ...Object.values(columns)],
              "span",
            )
          : [];
        return rows.map(conditionRowOf("mesh_250m"));
      },
      smallAreaConditions: async (cityCode) => {
        const files = tableFiles(v, SMALL_AREA_TABLE);
        if (!files) throw new Unavailable(`${SMALL_AREA_TABLE} is missing`);
        const { code, columns } = FILTER_UNITS.small_area;
        const rows = await Promise.all(
          files.map(async (f) =>
            readWhere<Record<string, unknown>>(
              await openParquet(store, f, { cache: footerCache() }),
              "city_code",
              cityCode,
              [code, "area_name", ...Object.values(columns)],
            ),
          ),
        );
        return rows.flat().map(conditionRowOf("small_area"));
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
  const followed = follow(store, load, "latest", [
    MESH_TABLE,
    FACILITY_TABLE,
    AGE_TABLE,
    SMALL_AREA_TABLE,
    CITY_TABLE,
  ]);
  return async (waitUntil) => (await followed(waitUntil)).value;
};
