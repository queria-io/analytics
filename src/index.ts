// 分析の API。利用者が決めた範囲・候補地・業種について、その場で計算して返す (README.md)。円・多角形・市区町村・
// 到達圏の中の人口・世帯・施設 (/v1/stats)、人口などが目標に届く分数か半径 (/v1/threshold)、需要に対して店が少ない
// 250m メッシュの順位 (/v1/saturation)。到達圏は routes.queria.io と同じ @queria-io/routes で計算する。
// この Worker は入口として、キーの照合と読み先を持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, z } from "@hono/zod-openapi";
import {
  type ApiBindings,
  apiApp,
  ErrorSchema,
  reject,
  rows,
  SourceSchema,
  waitUntilOf,
} from "./api/app";
import { type DataEnv, dataOriginOf } from "./api/dataset";
import { Unavailable } from "./api/errors";
import {
  type Cell,
  isochrone,
  isochroneLevels,
  meshCell,
  meshShares,
  type MultiPolygon,
} from "@queria-io/routes";
import type { Context } from "hono";

import {
  boundingMeshes,
  cellOfCode,
  circle,
  meshSquares,
  outsideMeshGrid,
  shapeError,
  toMultiPolygon,
  vertices,
} from "./area";
import { memoryBudget } from "./budget";
import { populationShares } from "./cells";
import {
  CENSUS_COLUMNS,
  type ConditionRow,
  DEMANDS,
  FACILITY_COLUMNS,
  FILTER_UNITS,
} from "./columns";
import { comparisons, type Condition, FILTER_LIMITS, filterRows, invalid, OPS } from "./filter";
import {
  catchmentCodes,
  cellsInside,
  cellsWithin,
  fromSaturationDataset,
  type LoadSaturation,
  pointCodes,
  rankSaturation,
  saturationAt,
  type SaturationTable,
  storesIn,
} from "./saturation";
import {
  type EstimatesTable,
  estimatesOf,
  fromEstimatesDataset,
  type LoadEstimates,
} from "./estimates";
import { bucketFiles, fromIndex } from "./index-tables";
import { fromDataset, type Loaded } from "./source";
import {
  agesOf,
  censusOf,
  edgeMeshes,
  facilitiesOf,
  fromMeshDataset,
  type MeshRow,
  type MeshTable,
  meshValuesOf,
} from "./stats";
import { cachedRows, firstReaching } from "./threshold";

/** DATA・DATA_GATEWAY・QUERIA_TOKEN は読み先 (src/api/dataset.ts の DataEnv)、KEYS はキーの照合 */
export type Env = DataEnv &
  ApiBindings & {
    /** 経路タイルのデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
    DATASET: string;
    /** stats の 250m メッシュのデータセット (handle/name)。profile.indicators_by_mesh_250m と profile.facilities を読む (src/stats.ts) */
    STATS_DATASET: string;
    /** year を付けた stats の推計人口のデータセット (handle/name)。current_population.population_by_mesh_250m を読む (src/estimates.ts)。無ければ year を受けない */
    ESTIMATES_DATASET?: string;
    /** STATS_DATASET の表の索引を sdb deploy が置いた R2 バケット。あれば、data.queria.io の代わりに読む (src/index-tables.ts) */
    INDEX?: R2Bucket;
  };

const API_VERSION = "0.1.0";
const RATE_LIMIT = "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"];
/** 応答の出典は 1 つの文字列 */
const attributionOf = (parts: string[]) => parts.join(" / ");
const CENSUS_ATTRIBUTION = [
  "出典: 政府統計の総合窓口 (e-Stat)、総務省統計局「令和2年国勢調査」250m メッシュ統計",
  "Queria の population_estimates (建物別の推計人口。国土交通省 Project PLATEAU・国土地理院最適化ベクトルタイルを加工)",
];
const ESTIMATE_ATTRIBUTION = [
  "Queria の population_estimates (各年1月1日の人口の推計。総務省統計局「令和2年国勢調査」、総務省「住民基本台帳に基づく人口、人口動態及び世帯数調査」、各自治体の町丁別の住民基本台帳人口、国土交通省 Project PLATEAU・国土地理院最適化ベクトルタイルを加工)",
];
const AGE_ATTRIBUTION = [
  "出典: 政府統計の総合窓口 (e-Stat)、総務省統計局「令和2年国勢調査」小地域集計",
];
const FACILITY_ATTRIBUTION = [
  "出典: Queria の poi (自治体の営業許可の台帳・公的な施設一覧・AllThePlaces を突き合わせたもの)",
  "© Overture Maps Foundation",
  "© OpenStreetMap contributors",
];

const CONDITION_ATTRIBUTION = [
  "出典: 国土交通省「国土数値情報」(浸水想定区域・土砂災害警戒区域・急傾斜地崩壊危険区域・大規模盛土造成地・凹地・駅別乗降客数)・「都市計画決定GISデータ」・「不動産情報ライブラリ」",
  "出典: 国土地理院「指定緊急避難場所データ」",
];
const REGISTRY_ATTRIBUTION = ["出典: 市区町村が公表する住民基本台帳の町丁目別の人口・世帯数"];
/** /v1/filter が 1 回に返す件数 */
export const FILTER_PAGE = { default: 100, max: 1000 } as const;

/** stats に指定できるもの。カンマで区切って複数指定できる */
const STATS = ["census", "ages", "facilities", "meshes"] as const;
type Stat = (typeof STATS)[number];

/** 応答の census の名前 (列から census_ を外したもの)。限界値商圏の target に指定できる */
const CENSUS_KEYS = CENSUS_COLUMNS.map((c) => c.replace(/^census_/, ""));

/**
 * 円と多角形の大きさの上限。読む 250m メッシュの数を、車 30 分の到達圏と同じくらいまでに抑える。
 * 半径 10km の円の外接矩形は 250m メッシュ約 6,400 個、多角形は外接矩形で 20,000 個 (約 1,250km²) まで
 */
export const AREA_LIMITS = { radiusM: 10_000, meshes: 20_000, vertices: 20_000 } as const;
/**
 * POST /v1/stats で複数の地点を渡すときの上限。points は地点の数。到達圏は 1 回の呼び出しの計算量を、上限の分数の到達圏に換算した数で抑える
 * (到達圏の計算の時間とメモリは分数の 2 乗ほど)。徒歩は 60 分でも 20 地点、車は 30 分で 5 地点・15 分で 20 地点まで。
 * 車 30 分の到達圏 1 個は東京都心で 1.9 秒 (README.md の「API」の表) なので、計算は 10 秒ほどに収まる
 */
export const POINTS_LIMITS = { points: 20, walk: 20, car: 5 } as const;
/** 限界値商圏で半径を広げる刻み (m) */
const RADIUS_STEP = 50;

/**
 * 移動手段ごとの分数の上限と、到達圏を塗るマスの大きさ (度)。車は範囲が広いのでマスを粗くする。
 * mb は上限の分数で計算するときに持つ経路タイルのメモリ。東京都心 (新宿駅) で測った値 (README.md の「API」の表)
 */
export const MODES = {
  walk: { maxMinutes: 60, spacing: 30, mb: 20 },
  car: { maxMinutes: 30, spacing: 50, mb: 80 },
} as const;

/** 経路タイルの徒歩の分速 (m)。walk_speed を変えると、経路タイルの時間をこの比で伸び縮みさせる */
const TILE_WALK_SPEED = 80;
/** walk_speed に渡せる分速 (m) の範囲 */
const WALK_SPEED = { min: 40, max: 120 } as const;

/** routes の道路網の対象範囲。範囲外では起点の周囲のタイルを探さない。 */
const inRoutingArea = ({ lng, lat }: { lng: number; lat: number }) =>
  lng >= 122 && lng <= 154 && lat >= 20 && lat <= 46;
const emptyIsochrone = (): MultiPolygon => ({ type: "MultiPolygon", coordinates: [] });

/** 読む経路タイル。徒歩で坂を入れないときは walk_flat */
const profileOf = (mode: keyof typeof MODES, slope: boolean) =>
  mode === "walk" && !slope ? "walk_flat" : mode;

/** 経路タイルの上での分数 ÷ 求める分数。分速 40m なら経路タイルの 80m の 1 分が 2 分になるので 0.5 */
const scaleOf = (mode: keyof typeof MODES, walkSpeed: number) =>
  mode === "walk" ? walkSpeed / TILE_WALK_SPEED : 1;

/**
 * isolate のメモリ (128MB) のうち計算に使う枠。読む範囲の面積は分数の 2 乗に比例するので、計算のメモリも
 * 上限の分数での値に (分数 / 上限)² を掛けて見積もる。枠に入らない計算は、前の計算が終わるまで待つ
 */
const BUDGET_MB = 96;
const budget = memoryBudget(BUDGET_MB);
export const memoryOf = (mode: keyof typeof MODES, minutes: number): number =>
  Math.max(1, MODES[mode].mb * (minutes / MODES[mode].maxMinutes) ** 2);

/** 経路タイルを読む。テストでは手元の道路網を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>;

/** stats のメッシュの表を読む。テストでは手元の行を渡す */
export type LoadStats = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

/** 索引を isolate の中で使い回す。stats と saturation は同じバージョンを読む */
let openedIndex: ReturnType<typeof fromIndex> | undefined;
const indexOf = (bucket: R2Bucket) => (openedIndex ??= fromIndex(bucketFiles(bucket)));

const openedSaturation = new Map<string, LoadSaturation>();
const saturationFromQueria = (env: Env): LoadSaturation => {
  if (env.INDEX) return indexOf(env.INDEX);
  const { STATS_DATASET } = env;
  const open =
    openedSaturation.get(STATS_DATASET) ?? fromSaturationDataset(STATS_DATASET, dataOriginOf(env));
  openedSaturation.set(STATS_DATASET, open);
  return open;
};

/** /v1/saturation の範囲と商圏の半径 (m) の上限。読む範囲は半径の和の円で、東京都心で 1 回 数秒に収まるように決めた */
/**
 * /v1/saturation の上限。並べるメッシュは 4,000 個 (約 250km²)、商圏の半径は 3,000m まで。読む範囲は並べるメッシュの商圏を
 * 合わせた範囲で、東京都心の飲食店でも isolate のメモリに収まるように決めた (README.md)
 */
export const SATURATION_LIMITS = {
  radius: 5000,
  catchment: 3000,
  defaultLimit: 10,
  limit: 500,
  meshes: 4000,
  industries: 10,
  /** Points per POST with points: as many as the meshes an area may rank */
  points: 4000,
  /**
   * 250m meshes read for points. A square of 4,000 meshes with a 3,000m catchment reads about 7,900, so points
   * never read more than an area can
   */
  reads: 8000,
} as const;

const openedStats = new Map<string, ReturnType<typeof fromMeshDataset>>();
const statsFromQueria: LoadStats = (env, waitUntil) => {
  if (env.INDEX) return indexOf(env.INDEX)(waitUntil);
  const { STATS_DATASET } = env;
  const open = openedStats.get(STATS_DATASET) ?? fromMeshDataset(STATS_DATASET, dataOriginOf(env));
  openedStats.set(STATS_DATASET, open);
  return open(waitUntil);
};

const openedEstimates = new Map<string, LoadEstimates>();
const estimatesFromQueria = (env: Env): LoadEstimates | undefined => {
  const { ESTIMATES_DATASET } = env;
  if (!ESTIMATES_DATASET) return undefined;
  const open =
    openedEstimates.get(ESTIMATES_DATASET) ??
    fromEstimatesDataset(ESTIMATES_DATASET, dataOriginOf(env));
  openedEstimates.set(ESTIMATES_DATASET, open);
  return open;
};

/** データセットごとに開いたものを isolate の中で使い回す */
const opened = new Map<string, ReturnType<typeof fromDataset>>();
const fromQueria: Load = (env, waitUntil) => {
  const { DATASET } = env;
  const open = opened.get(DATASET) ?? fromDataset(DATASET, dataOriginOf(env), caches.default);
  opened.set(DATASET, open);
  return open(waitUntil);
};

export const makeApp = (
  load: Load,
  loadStats: LoadStats = statsFromQueria,
  loadSaturation: (env: Env) => LoadSaturation = saturationFromQueria,
  loadEstimates: (env: Env) => LoadEstimates | undefined = estimatesFromQueria,
) => {
  const app = apiApp<{ Bindings: Env }>("analytics", undefined, {
    units: { "/v1/stats": (body) => rows(body.points, POINTS_LIMITS.points) },
  });

  const Source = SourceSchema;

  const Stats = z
    .object({
      census: z
        .object({
          ...Object.fromEntries(
            CENSUS_COLUMNS.map((c) => [c.replace(/^census_/, ""), z.number().int()]),
          ),
          meshes: z
            .number()
            .int()
            .openapi({ description: "範囲が重なる、人口か世帯のある 250m メッシュの数" }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "令和2年国勢調査の 250m メッシュ統計の合計。範囲の端のメッシュは、メッシュを 16 に分けたマス (約 62.5m) ごとの建物の推計人口の割合で、住宅のある位置に合わせて按分する (推計人口のある建物が無いメッシュは重なる面積で按分)。年齢・世帯の種類・外国人の内訳は秘匿のメッシュを含まないので、合計が population・households に届かないことがある。年齢は 0〜14 歳・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上 (65 歳以上は 75 歳以上を含む) で、それぞれ男女別の値がある",
        }),
      ages: z
        .object({
          groups: z.array(
            z.object({
              age_from: z.number().int(),
              age_to: z.number().int().nullable().openapi({ description: "75 歳以上は null" }),
              male: z.number().int(),
              female: z.number().int(),
            }),
          ),
          age_unknown: z.number().int().openapi({ description: "年齢不詳の人口 (男女計)" }),
          small_areas: z.number().int().openapi({ description: "合計した町丁目の数" }),
          suppressed_small_areas: z.number().int().openapi({
            description:
              "代表点が範囲に入るが、秘匿で値の無い町丁目の数。人口は合算先の町丁目に含まれる",
          }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "男女別の 5 歳階級の人口 (人口ピラミッド)。令和2年国勢調査の町丁目のうち、代表点が範囲に入るものをまるごと合計する。按分しないので census の人口とは一致せず、狭い範囲では町丁目が 1 つも入らず 0 になることがある (small_areas で確かめる)",
        }),
      facilities: z
        .object({
          ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, z.number().int()])),
          meshes: z
            .number()
            .int()
            .openapi({ description: "範囲が重なる、施設の件数のある 250m メッシュの数" }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "範囲の中の閉店を除いた店舗・施設の件数 (Queria の poi)。範囲に丸ごと入る 250m メッシュはメッシュの件数を足し、端のメッシュは施設の位置が範囲に入るかで数える。facility_count は全体、ほかは飲食・食料品・買い物・医療・教育。飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み (0〜1) を合計し、整数に丸める",
        }),
      estimates: z
        .object({
          year: z.number().int(),
          reference_date: z.string().openapi({ example: "2026-01-01" }),
          population: z.number().int(),
          population_under_15: z.number().int(),
          population_15_64: z.number().int(),
          population_65_over: z.number().int(),
          population_75_over: z.number().int(),
          meshes: z
            .number()
            .int()
            .openapi({ description: "範囲が重なる、推計人口のある 250m メッシュの数" }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "year を渡したとき。その年の 1 月 1 日の人口の推計 (Queria の population_estimates)。令和2年国勢調査の人口に、その後の住民基本台帳の増減を反映し、2020 年の建物の推計人口の割合で 250m メッシュに分けた値。公表値ではない。65 歳以上は 75 歳以上を含む。範囲の端のメッシュは census と同じ割合で按分する。町丁目の中で住宅が増えた場所は反映されないので、狭い範囲では実際と大きくずれることがある",
        }),
      stores: z
        .object({
          industry: z.array(z.string()),
          count: z.number().int(),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "industry を渡したとき。範囲の中に位置がある、その業種の閉店を除いた店の数 (複数の業種は合計)。飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み (0〜1) を合計し、整数に丸める",
        }),
      meshes: z
        .array(
          z.object({
            mesh_code: z.string(),
            share: z.number().openapi({
              description:
                "メッシュのうち範囲が覆う面積の割合 (0〜1)。census の人口の按分に使う割合とは違う",
            }),
            population: z.number().int().nullable(),
            households: z.number().int().nullable(),
            facilities: z.number().int().nullable(),
            percentile: z
              .object(
                Object.fromEntries(
                  ["population", "aged_65_over_rate", "facilities"].map((k) => [
                    k,
                    z.object({
                      national: z.number().nullable(),
                      prefecture: z.number().nullable(),
                      city: z.number().nullable(),
                    }),
                  ]),
                ),
              )
              .openapi({
                description:
                  "メッシュの人口・高齢化率・施設の件数の、全国・同じ都道府県・同じ市区町村 (政令指定都市は区) の 250m メッシュの中のパーセンタイル (0〜100、小数 1 桁)。このメッシュ以外の値のあるメッシュのうち、値がこのメッシュより小さいものの割合。人口と高齢化率は国勢調査のメッシュ、施設は人口か施設のあるメッシュと比較する。値の無いメッシュと、比較するメッシュの無いときは null",
              }),
          }),
        )
        .optional()
        .openapi({
          description:
            "範囲が重なる 250m メッシュごとの割合と、按分する前のメッシュの値 (人口・世帯・施設の件数) とパーセンタイル。地図に塗るときに使う。行の無いメッシュは値が null",
        }),
    })
    .openapi("Stats");

  const error = (description: string) => ({
    content: { "application/json": { schema: ErrorSchema } },
    description,
  });

  const unavailable = (e: unknown): never => {
    throw new Unavailable("cannot read the 250m mesh table", { cause: e });
  };

  /** 店を数える業種と、店を読む表 */
  type StoreQuery = { table: SaturationTable; industry: string[] };

  /** 業種の店を読む表。店が全国に 1 件も無い業種は 404 にする */
  const storeQuery = async (
    c: Context<{ Bindings: Env }>,
    industry: string[] | undefined,
  ): Promise<StoreQuery | undefined> => {
    if (!industry) return undefined;
    const table = await loadSaturation(c.env)(waitUntilOf(c)).catch(unavailable);
    const found = await table.industries(industry).catch(unavailable);
    const missing = industry.filter((code) => !found.has(code));
    if (missing.length) reject("not_found", `industry: no stores found for ${missing.join(",")}`);
    return { table, industry };
  };

  /** 推計を返す年と、推計を読む表 */
  type EstimateQuery = { table: EstimatesTable; year: number };

  /** 推計を読む表。推計の無い年は 400 にする */
  const estimateQuery = async (
    c: Context<{ Bindings: Env }>,
    year: number | undefined,
  ): Promise<EstimateQuery | undefined> => {
    if (year === undefined) return undefined;
    const open = loadEstimates(c.env);
    if (!open) return reject("invalid_request", "year: this server has no yearly estimates");
    const table = await open(waitUntilOf(c)).catch(unavailable);
    if (!table.years.includes(year))
      reject(
        "invalid_request",
        `year: estimates are available for ${table.years[0]} to ${table.years.at(-1)}`,
      );
    return { table, year };
  };

  const sharesOf = (area: MultiPolygon) => {
    if (outsideMeshGrid(area)) return [];
    // 境界をまたぐ範囲では、範囲外のセルだけを除く。
    return meshShares(area, 250).filter(({ code }) => /^\d{2}[1-7]\d{7}$/.test(code));
  };

  const agesIn = async (table: MeshTable, shares: { code: string }[]) => {
    if (!table.ages) throw new Unavailable("the age table is missing");
    return table.ages(shares.map((s) => s.code));
  };

  /**
   * 範囲が重なる 250m メッシュの値を合計する (人口は端のメッシュを按分し、施設は端のメッシュの点を数える)。指定された stats だけを返す。
   * rowsOf は限界値商圏で読んだ行を使い回すときに渡す
   */
  const statsIn = async (
    env: Env,
    table: MeshTable,
    area: MultiPolygon,
    asked: Stat[],
    rowsOf: (codes: string[], withPercentile: boolean) => Promise<MeshRow[]> = table.rows,
    stores?: StoreQuery,
    estimates?: EstimateQuery,
  ) => {
    const shares = sharesOf(area);
    const [rows, points, ages, shops, estimated] = await Promise.all([
      rowsOf(
        shares.map((s) => s.code),
        asked.includes("meshes"),
      ),
      asked.includes("facilities") ? table.points(edgeMeshes(shares)) : [],
      asked.includes("ages") ? agesIn(table, shares) : [],
      stores?.table.stores(
        shares.map((s) => s.code),
        stores.industry,
      ),
      estimates?.table.rows(
        shares.map((s) => s.code),
        estimates.year,
      ),
    ]).catch(unavailable);
    const people =
      asked.includes("census") || estimated ? populationShares(shares, rows, area) : shares;
    const source = (
      attribution: string[],
      version = table.version,
      dataset = env.STATS_DATASET,
    ) => ({
      dataset,
      version,
      attribution: attributionOf(attribution),
    });
    return {
      ...(asked.includes("census") && {
        census: {
          ...censusOf(people, rows),
          source: source(CENSUS_ATTRIBUTION),
        },
      }),
      ...(asked.includes("ages") && {
        ages: { ...agesOf(ages, area), source: source(AGE_ATTRIBUTION) },
      }),
      ...(asked.includes("facilities") && {
        facilities: {
          ...facilitiesOf(shares, rows, points, area),
          source: source(FACILITY_ATTRIBUTION),
        },
      }),
      ...(estimates &&
        estimated && {
          estimates: {
            year: estimates.year,
            reference_date: `${estimates.year}-01-01`,
            ...estimatesOf(people, estimated),
            source: source(ESTIMATE_ATTRIBUTION, estimates.table.version, env.ESTIMATES_DATASET),
          },
        }),
      ...(stores &&
        shops && {
          stores: {
            industry: stores.industry,
            count: storesIn(shops, area),
            source: source(FACILITY_ATTRIBUTION, stores.table.version),
          },
        }),
      ...(asked.includes("meshes") && { meshes: meshValuesOf(shares, rows) }),
    };
  };

  /** stats の出典をまとめたもの (応答の最上位の source) */
  const statsSource = (env: Env, table: MeshTable, asked: Stat[], stores?: StoreQuery) => ({
    dataset: env.STATS_DATASET,
    version: table.version,
    attribution: attributionOf([
      ...(asked.some((a) => a === "census" || a === "meshes") ? CENSUS_ATTRIBUTION : []),
      ...(asked.includes("ages") ? AGE_ATTRIBUTION : []),
      // meshes もメッシュごとの施設の件数を返すので、施設の出典を入れる
      ...(stores || asked.some((a) => a === "facilities" || a === "meshes")
        ? FACILITY_ATTRIBUTION
        : []),
    ]),
  });

  const Lat = z.number().min(-90).max(90);
  const Lng = z.number().min(-180).max(180);
  const Point = z.object({ latitude: Lat, longitude: Lng }).openapi("Point");
  const decimal = z
    .string()
    .regex(/^-?\d+(\.\d+)?$/)
    .transform(Number);
  const queryLat = decimal
    .pipe(Lat)
    .openapi({ type: "number", minimum: -90, maximum: 90, example: 35.6713 });
  const queryLng = decimal
    .pipe(Lng)
    .openapi({ type: "number", minimum: -180, maximum: 180, example: 139.3952 });
  const LocalGovernmentCode = z
    .string()
    .regex(/^\d{5,6}$/, "Expected 5 or 6 digits")
    .refine((code) => {
      if (code.length !== 6) return true;
      const sum = code
        .slice(0, 5)
        .split("")
        .reduce((total, digit, i) => total + Number(digit) * (6 - i), 0);
      return Number(code[5]) === (11 - (sum % 11)) % 10;
    }, "Invalid check digit");

  /** 円・メッシュの計算 (src/area.ts・src/saturation.ts) に渡す形 */
  const lngLat = (p: { latitude: number; longitude: number }) => ({
    lng: p.longitude,
    lat: p.latitude,
  });

  const bad = (_c: Context, message: string) => reject("invalid_request", message);

  /** stats のクエリ (カンマ区切り)。指定が無ければ fallback */
  const statsQuery = (fallback: Stat[], description: string) =>
    z
      .string()
      .optional()
      .transform((v, ctx) => {
        const asked = v ? [...new Set(v.split(","))] : fallback;
        const unknown = asked.filter((x) => !(STATS as readonly string[]).includes(x));
        if (unknown.length) {
          ctx.addIssue({
            code: "custom",
            message: `Unsupported statistics: ${unknown.join(", ")}`,
          });
          return z.NEVER;
        }
        return asked as Stat[];
      })
      .openapi({ type: "string", example: "census,facilities", description });

  const AreaFeature = z
    .object({
      type: z.literal("Feature"),
      geometry: z.object({
        type: z.literal("MultiPolygon"),
        coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
      }),
      properties: z.object({
        center: Point.optional().openapi({ description: "円のときだけ。中心" }),
        radius: z.number().optional().openapi({ description: "円のときだけ。半径 (m)" }),
        local_government_code: LocalGovernmentCode.optional().openapi({
          description:
            "市区町村のときだけ。geometry はその市区町村の 250m メッシュの四角を並べた MultiPolygon",
        }),
        stats: Stats,
      }),
      source: Source,
    })
    .openapi("AreaStats");

  const statsResponses = {
    200: {
      content: { "application/geo+json": { schema: AreaFeature } },
      description: "範囲と、その中の値",
    },
    400: error("問い合わせの誤り (unknown parameters を含む)"),
    401: error("API キーが無いか無効 (invalid_key)。有効期限が切れている (key_expired)"),
    403: error(
      "Origin が登録されていない (origin_not_allowed)、キーが停止している (key_suspended)、キーでこの API を許可していない (api_not_allowed)",
    ),
    404: error("市区町村が見つからない"),
    429: error(
      "回数の上限を超えた (rate_limited)。アカウントの月間枠を使い切ったときは quota_exceeded。Retry-After に次に呼べるまでの秒数",
    ),
    500: error("250m メッシュの表を読めない"),
  };

  const STATS_DESCRIPTION = `カンマ区切りで指定する。既定は census。census: 範囲の中の人口・男女・年齢区分・世帯の人員と種類 (令和2年国勢調査の 250m メッシュ。端のメッシュは住宅のある位置で按分)。ages: 男女別の 5 歳階級の人口 (代表点が範囲に入る町丁目の合計)。facilities: 範囲の中の施設の件数。meshes: 重なる 250m メッシュごとの割合と値。地域メッシュの範囲外のセルは含めない。指定しても 1 回と数える`;

  /** 渡された範囲の大きさと形を確かめる。受けられなければその理由 */
  const areaError = (area: MultiPolygon) =>
    vertices(area) > AREA_LIMITS.vertices
      ? `area: use at most ${AREA_LIMITS.vertices.toLocaleString()} vertices`
      : boundingMeshes(area) > AREA_LIMITS.meshes
        ? `area: the bounding box must cover at most ${AREA_LIMITS.meshes.toLocaleString()} 250m meshes (about ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10} km²)`
        : shapeError(area);

  /** stats の種類のほかに渡せる条件 */
  type StatsOptions = { industry?: string[]; year?: number };

  /** 範囲の中の値を Feature にして返す */
  const statsFeature = async (
    c: Context<{ Bindings: Env }>,
    area: MultiPolygon,
    asked: Stat[],
    properties: { center?: { latitude: number; longitude: number }; radius?: number },
    cacheControl: string,
    { industry, year }: StatsOptions,
  ) => {
    const [table, stores, estimates] = await Promise.all([
      loadStats(c.env, waitUntilOf(c)).catch(unavailable),
      storeQuery(c, industry),
      estimateQuery(c, year),
    ]);
    const found = await statsIn(c.env, table, area, asked, table.rows, stores, estimates);
    return c.json(
      {
        type: "Feature" as const,
        geometry: area,
        properties: { ...properties, stats: found },
        source: statsSource(c.env, table, asked, stores),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": cacheControl },
    );
  };

  const Year = z.number().int();
  const YEAR_DESCRIPTION =
    "推計人口の年 (2021 から最新の年まで)。渡すと、その年の 1 月 1 日の推計人口を stats.estimates に入れる。stats に指定がなくても返す。census は変わらず令和2年国勢調査の値";

  const Radius = z.number().positive().max(AREA_LIMITS.radiusM);

  const statsGetRoute = createRoute({
    method: "get",
    path: "/v1/stats",
    summary: "円の中の人口・施設",
    description: [
      `中心から半径 radius (${AREA_LIMITS.radiusM.toLocaleString()}m まで) の円の中の値を返す。`,
      "円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形。人口と世帯は到達圏の stats と同じく 250m メッシュを合計し、端のメッシュは住宅のある位置で按分する。",
    ].join(""),
    request: {
      query: z.object({
        latitude: queryLat,
        longitude: queryLng,
        radius: z.coerce.number().pipe(Radius).openapi({ example: 1000 }),
        stats: statsQuery(["census"], STATS_DESCRIPTION),
        year: z.coerce
          .number()
          .pipe(Year)
          .optional()
          .openapi({ type: "integer", example: 2026, description: YEAR_DESCRIPTION }),
      }),
    },
    responses: statsResponses,
  });

  app.openapi(statsGetRoute, async (c) => {
    const { latitude, longitude, radius, stats, year } = c.req.valid("query");
    return statsFeature(
      c,
      circle(longitude, latitude, radius),
      stats,
      { center: { latitude, longitude }, radius },
      "private, max-age=3600",
      { year },
    );
  });

  const Position = z
    .tuple([Lng, Lat, z.number().optional()])
    .transform(([x, y]): [number, number] => [x, y])
    .openapi({ minItems: 2, maxItems: 3 });
  const Ring = z.array(Position).min(4);
  const bbox = z.union([z.array(z.number()).length(4), z.array(z.number()).length(6)]).optional();
  const Geometry = z.discriminatedUnion("type", [
    z.object({ type: z.literal("Polygon"), coordinates: z.array(Ring).min(1), bbox }),
    z.object({
      type: z.literal("MultiPolygon"),
      coordinates: z.array(z.array(Ring).min(1)).min(1),
      bbox,
    }),
  ]);

  const StatsPoint = z
    .object({
      id: z.string().max(200).optional().openapi({
        description: "地点を見分ける名前。応答にそのまま返す",
      }),
      latitude: Lat,
      longitude: Lng,
    })
    .openapi("StatsPoint");

  const IsochroneArea = z
    .object({
      mode: z.enum(["walk", "car"]).default("walk"),
      minutes: z.number().positive(),
      direction: z.enum(["in", "out"]).default("in"),
      slope: z.boolean().default(true),
      walk_speed: z.number().min(WALK_SPEED.min).max(WALK_SPEED.max).default(TILE_WALK_SPEED),
    })
    .openapi("IsochroneArea", {
      description:
        "到達圏の条件。中身は routes.queria.io の GET /v1/isochrone の同じ名前の引数と同じ",
    });

  const metadata = {
    bbox,
    source: Source.optional(),
    routing_source: Source.optional(),
  };
  const AreaInputFeature = z.object({
    type: z.literal("Feature"),
    id: z.union([z.string(), z.number()]).optional(),
    geometry: Geometry,
    properties: z.record(z.string(), z.unknown()).nullish(),
    ...metadata,
  });
  const AreaCollection = z.object({
    type: z.literal("FeatureCollection"),
    features: z.array(AreaInputFeature).min(1),
    radius: Radius.optional(),
    isochrone: IsochroneArea.optional(),
    ...metadata,
  });

  /** 範囲。POST /v1/stats と POST /v1/saturation で同じ形で受ける */
  const AreaRequest = z.object({
    area: z.union([Geometry, AreaInputFeature, AreaCollection]).optional().openapi({
      description:
        "GeoJSON の Polygon か MultiPolygon、それらの Feature または FeatureCollection。到達圏や threshold の応答もそのまま渡せる。各多角形の最初の環を外周、残りを穴とする。環の向きは問わない。辺が交わる多角形、重なる多角形、外周の外の穴は受けない",
    }),
    center: z
      .object({ latitude: Lat, longitude: Lng })
      .optional()
      .openapi({ description: "円の中心" }),
    radius: Radius.optional().openapi({ description: "円の半径 (m)" }),
    local_government_code: LocalGovernmentCode.optional().openapi({
      example: "13212",
      description:
        "5 桁の市区町村コードか 6 桁の全国地方公共団体コード。6 桁は検査数字を確認し、応答には入力した文字列をそのまま返す。中心がその市区町村の町丁目に入る 250m メッシュを範囲にする (境にかかるメッシュは中心のある側にまるごと入れる)。政令指定都市と特別区部 (13100) は区のメッシュを合わせた範囲",
    }),
  });

  const Industry = z
    .string()
    .regex(
      /^(\d{2}|\d{4})(,(\d{2}|\d{4}))*$/,
      "Pass comma-separated 2-digit or 4-digit Japan Standard Industrial Classification codes",
    )
    .transform((v) => v.split(","))
    .refine((codes) => codes.length <= SATURATION_LIMITS.industries, {
      message: `Pass at most ${SATURATION_LIMITS.industries} industry codes`,
    })
    .refine((codes) => new Set(codes).size === codes.length, {
      message: "Pass each industry code only once",
    })
    .refine((codes) => !codes.some((c) => c.length === 4 && codes.includes(c.slice(0, 2))), {
      message:
        "Combining a 2-digit industry code with one of its 4-digit codes would count stores twice",
    })
    .openapi({
      type: "string",
      example: "7671,7691,7611",
      description: `業種ごとに全国の店舗数を読み、合算するため、カンマ区切りで ${SATURATION_LIMITS.industries} 個まで。複数の業種は、店を合わせて 1 つの競合として数える (喫茶店 7671・ハンバーガー店 7691・食堂, レストラン 7611 など)。日本標準産業分類の中分類 (2 桁) か細分類 (4 桁、平成25年改定)。例: 58 飲食料品小売業、76 飲食店、7671 喫茶店、5891 コンビニエンスストア、7841 一般公衆浴場業、8231 学習塾、83 医療業、85 社会保険・社会福祉・介護事業。細分類は店名や台帳の業種から決まる店だけを数えるので、中分類より少なく数える`,
    });

  const StatsRequest = AreaRequest.extend({
    radius: Radius.optional().openapi({
      description: "円の半径 (m)。center か points と一緒に渡す",
    }),
    points: z
      .array(StatsPoint)
      .min(1)
      .max(POINTS_LIMITS.points)
      .optional()
      .openapi({
        description: `地点 (${POINTS_LIMITS.points} 地点まで)。地点ごとに範囲を作って順に集計するため、1 回の計算量を抑える。各地点に radius の円か isochrone の到達圏を取り、地点ごとの値を並べて返す`,
      }),
    isochrone: IsochroneArea.optional().openapi({
      description: "points と一緒に渡す。各地点の到達圏の条件",
    }),
    stats: z.array(z.enum(STATS)).min(1).default(["census"]).openapi({
      description:
        "census・ages・facilities・meshes から選ぶ。既定は census。中身は GET /v1/stats・到達圏の stats と同じ。points のときは meshes を指定できない",
    }),
    industry: Industry.optional().openapi({
      type: "string",
      example: "7671",
      description:
        "業種の店の数も返すとき。GET /v1/saturation の industry と同じコードを渡すと、範囲の中の店の数を stats.stores に入れる",
    }),
    year: Year.optional().openapi({ example: 2026, description: YEAR_DESCRIPTION }),
    geometry: z.boolean().default(false).openapi({
      description:
        "points のとき、true なら各地点の範囲を geometry に入れる。false なら geometry は null",
    }),
  }).openapi("StatsRequest");

  type AreaFound =
    | {
        polygon: MultiPolygon;
        /** 市区町村のときのメッシュ */
        cells?: Cell[];
        codes?: string[];
        properties: {
          center?: { latitude: number; longitude: number };
          radius?: number;
          local_government_code?: string;
        };
      }
    | { error: string; notFound?: boolean };

  /** 渡された範囲 (多角形・円・市区町村のどれか 1 つ) を MultiPolygon にする */
  const areaOf = async (
    env: Env,
    { area, center, radius, local_government_code }: z.infer<typeof AreaRequest>,
    waitUntil?: (p: Promise<unknown>) => void,
  ): Promise<AreaFound> => {
    const invalidArea = {
      error: "Pass exactly one of area, center with radius, or local_government_code",
    };
    if (center || radius !== undefined) {
      if (!center || radius === undefined || area || local_government_code) return invalidArea;
      return {
        polygon: circle(center.longitude, center.latitude, radius),
        properties: { center, radius },
      };
    }
    if (area) {
      if (local_government_code) return invalidArea;
      const polygon = toMultiPolygon(area);
      const reason = areaError(polygon);
      return reason ? { error: reason } : { polygon, properties: {} };
    }
    if (!local_government_code) return invalidArea;
    const table = await loadStats(env, waitUntil).catch(unavailable);
    if (!table.cityMeshes) throw new Unavailable("cannot read the city mesh table");
    const codes = await table.cityMeshes(local_government_code.slice(0, 5)).catch(unavailable);
    if (!codes.length)
      return {
        error: `local_government_code: no 250m meshes found for ${local_government_code}`,
        notFound: true,
      };
    if (codes.length > AREA_LIMITS.meshes)
      return {
        error: `local_government_code: choose a municipality with at most ${AREA_LIMITS.meshes.toLocaleString()} 250m meshes (${local_government_code} has ${codes.length.toLocaleString()})`,
      };
    return {
      polygon: meshSquares(codes),
      cells: codes.map(cellOfCode),
      codes,
      properties: { local_government_code },
    };
  };

  const PointsStats = z
    .object({
      type: z.literal("FeatureCollection"),
      features: z
        .array(
          z.object({
            type: z.literal("Feature"),
            geometry: z
              .object({
                type: z.literal("MultiPolygon"),
                coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
              })
              .nullable(),
            properties: z.object({
              id: z.string().optional(),
              center: Point,
              stats: Stats,
            }),
          }),
        )
        .openapi({ description: "地点ごとの範囲と値。points と同じ順" }),
      radius: z.number().optional().openapi({ description: "円のとき。半径 (m)" }),
      isochrone: z
        .record(z.string(), z.unknown())
        .optional()
        .openapi({ description: "到達圏のとき。使った条件 (既定値を埋めたもの)" }),
      source: Source,
      routing_source: Source.optional().openapi({
        description: "到達圏のときだけ。到達圏の計算に使った経路タイルの出典",
      }),
    })
    .openapi("PointsStats");

  const statsPostRoute = createRoute({
    method: "post",
    path: "/v1/stats",
    summary: "多角形・円・市区町村・複数地点の人口・施設",
    description: [
      "次のどれかで渡す。area: 多角形 (手で描いた範囲、到達圏の geometry など) の中の値。center と radius: 円の中の値。local_government_code: 市区町村の中の値。",
      "市区町村は、中心がその市区町村に入る 250m メッシュを丸ごと数える (按分しない)。人口は公表値と 1% ほど違うことがある。",
      `points と radius か isochrone: 地点 (${POINTS_LIMITS.points} 地点まで) のそれぞれに同じ条件の円か到達圏を取り、地点ごとの値を並べた FeatureCollection を返す (候補地の比較)。どの値をどれだけ重く見るかは使う側で決める。`,
      `車 30 分の到達圏と同程度の読み込み量に抑えるため、市区町村に含まれる範囲と多角形の外接矩形はそれぞれ 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) まで。辺の交差を検査するため、頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個まで。`,
      `到達圏の計算時間とメモリは分数の 2 乗にほぼ比例するため、地点ごとの (分数 ÷ 分数の上限)² の合計を徒歩 ${POINTS_LIMITS.walk}、車 ${POINTS_LIMITS.car} までにする (車 ${MODES.car.maxMinutes} 分なら ${POINTS_LIMITS.car} 地点、${MODES.car.maxMinutes / 2} 分なら ${POINTS_LIMITS.car * 4} 地点)。道路網の対象外の地点や道に寄せられない地点は範囲が空で、値は 0 になる。`,
      "月の利用量は points の地点 1 つを 1 回と数える (points が無ければ 1 回)。1 分あたりの回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: StatsRequest } }, required: true },
    },
    responses: {
      ...statsResponses,
      200: {
        content: { "application/geo+json": { schema: z.union([AreaFeature, PointsStats]) } },
        description:
          "area・center のときは範囲と値の Feature、points のときは地点ごとの Feature を並べた FeatureCollection",
      },
    },
  });

  /** 地点ごとに同じ条件の円か到達圏を取り、値を並べる */
  const pointsStats = async (
    c: Context<{ Bindings: Env }>,
    points: z.infer<typeof StatsPoint>[],
    shape: { radius: number } | { isochrone: z.infer<typeof IsochroneArea> },
    stats: Stat[],
    geometry: boolean,
    { industry, year }: StatsOptions,
  ) => {
    const [table, stores, estimates] = await Promise.all([
      loadStats(c.env, waitUntilOf(c)).catch(unavailable),
      storeQuery(c, industry),
      estimateQuery(c, year),
    ]);
    // 地点の周りの範囲を作って use に渡す。到達圏は範囲を作って数えるまでを枠の中で行い、格子も読んだ行も
    // 枠を返す前に手放す
    type Around = <T>(
      center: { lng: number; lat: number },
      use: (area: MultiPolygon) => Promise<T>,
    ) => Promise<T>;
    const around = async (): Promise<{ around: Around; version?: string }> => {
      if ("radius" in shape)
        return { around: ({ lng, lat }, use) => use(circle(lng, lat, shape.radius)) };
      if (!points.some((point) => inRoutingArea(lngLat(point))))
        return { around: (_, use) => use(emptyIsochrone()) };
      const { mode, minutes, direction, slope, walk_speed } = shape.isochrone;
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("cannot read the route tiles", { cause: e });
      });
      const tileMinutes = minutes * scaleOf(mode, walk_speed);
      return {
        version: loaded.version,
        around: (center, use) => {
          if (!inRoutingArea(center)) return use(emptyIsochrone());
          return budget(
            memoryOf(mode, tileMinutes),
            async () =>
              use(
                await isochrone(loaded.network(profileOf(mode, slope)), {
                  center,
                  minutes: tileMinutes,
                  spacing: MODES[mode].spacing,
                  direction,
                }),
              ),
            waitUntilOf(c),
          );
        },
      };
    };
    const { around: aroundOf, version } = await around();
    const featureOf = ({ id, latitude, longitude }: z.infer<typeof StatsPoint>) =>
      aroundOf(lngLat({ latitude, longitude }), async (polygon) => ({
        type: "Feature" as const,
        geometry: geometry ? polygon : null,
        properties: {
          ...(id !== undefined && { id }),
          center: { latitude, longitude },
          stats: await statsIn(c.env, table, polygon, stats, table.rows, stores, estimates),
        },
      }));
    // 地点は 1 つずつ数える。持つメモリは 1 地点分で済む
    type Feature = Awaited<ReturnType<typeof featureOf>>;
    const features = await points.reduce<Promise<Feature[]>>(
      async (done, p) => [...(await done), await featureOf(p)],
      Promise.resolve([]),
    );
    return c.json(
      {
        type: "FeatureCollection" as const,
        features,
        ...shape,
        source: statsSource(c.env, table, stats, stores),
        ...(version !== undefined && {
          routing_source: {
            dataset: c.env.DATASET,
            version,
            attribution: attributionOf(ATTRIBUTION),
          },
        }),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  };

  const COMBINATIONS =
    "Pass exactly one of area, center with radius, local_government_code, points with radius, or points with isochrone";

  app.openapi(statsPostRoute, async (c) => {
    const {
      stats,
      points,
      isochrone: iso,
      geometry,
      industry,
      year,
      ...input
    } = c.req.valid("json");
    if (!points) {
      if (iso) return bad(c, COMBINATIONS);
      const found = await areaOf(c.env, input, waitUntilOf(c));
      if ("error" in found)
        return found.notFound
          ? c.json({ error: { code: "not_found" as const, message: found.error } }, 404, {
              "Cache-Control": "no-store",
            })
          : bad(c, found.error);
      return statsFeature(c, found.polygon, stats, found.properties, "no-store", {
        industry,
        year,
      });
    }
    const { area, center, radius, local_government_code } = input;
    if (area || center || local_government_code || (radius === undefined) === (iso === undefined))
      return bad(c, COMBINATIONS);
    if (stats.includes("meshes"))
      return bad(
        c,
        "stats: meshes cannot be used with points. Request each area separately to get its meshes",
      );
    if (radius !== undefined)
      return pointsStats(c, points, { radius }, stats, geometry, { industry, year });
    if (!iso) return bad(c, COMBINATIONS);
    const scale = scaleOf(iso.mode, iso.walk_speed);
    const { maxMinutes } = MODES[iso.mode];
    if (iso.minutes * scale > maxMinutes)
      return bad(
        c,
        `isochrone.minutes: use at most ${Math.floor((maxMinutes / scale) * 10) / 10} minutes for mode ${iso.mode}`,
      );
    const share = ((iso.minutes * scale) / maxMinutes) ** 2;
    if (points.length * share > POINTS_LIMITS[iso.mode])
      return bad(
        c,
        `points: pass at most ${Math.floor(POINTS_LIMITS[iso.mode] / share)} points for ${iso.minutes}-minute isochrones in ${iso.mode} mode`,
      );
    return pointsStats(c, points, { isochrone: iso }, stats, geometry, { industry, year });
  });

  const Comparison = z
    .object({
      column: z.string().openapi({ example: "flood_depth_max" }),
      op: z.enum(OPS),
      value: z.number(),
    })
    .strict();
  const Where: z.ZodType<Condition> = z
    .lazy(() =>
      z.union([
        Comparison,
        z.object({ all: z.array(Where).min(1) }).strict(),
        z.object({ any: z.array(Where).min(1) }).strict(),
        z.object({ not: Where }).strict(),
      ]),
    )
    .openapi("FilterCondition", {
      description: `比較 (column・op・value) か、条件を all (すべて)・any (どれか)・not (否定) で組んだもの。比較は ${FILTER_LIMITS.comparisons} 個まで、入れ子は ${FILTER_LIMITS.depth} 段まで。値の無い (元のデータが収録していない) メッシュ・町丁目の比較は不明として扱い、not で反転しても条件に合ったことにはしない`,
    });

  const FilterRequest = AreaRequest.extend({
    unit: z.enum(["mesh_250m", "small_area"]).default("mesh_250m").openapi({
      description:
        "返す単位。mesh_250m は範囲に重なる 250m メッシュ、small_area は市区町村の町丁目 (local_government_code のときだけ。政令指定都市は区のコードを渡す)",
    }),
    where: Where,
    sort: z.string().default("population").openapi({
      description: "並べ替えに使う列。条件に使える列から選ぶ。値の無いものは最後に並べる",
    }),
    order: z.enum(["asc", "desc"]).default("desc"),
    limit: z.number().int().min(1).max(FILTER_PAGE.max).default(FILTER_PAGE.default),
    cursor: z
      .string()
      .regex(/^\d+$/)
      .optional()
      .openapi({ description: "前の応答の next_cursor。続きを返す" }),
  }).openapi("FilterRequest");

  const FilterResult = z
    .object({
      unit: z.enum(["mesh_250m", "small_area"]),
      center: Point.optional(),
      radius: z.number().optional(),
      local_government_code: z.string().optional(),
      total: z.number().int().openapi({ description: "条件に合ったメッシュ・町丁目の数" }),
      results: z.array(
        z.object({
          code: z.string().openapi({
            description:
              "250m メッシュコードか小地域コード。地図の境界のタイルを同じコードで塗れる",
          }),
          name: z.string().nullable().optional().openapi({ description: "町丁目の名前" }),
          population: z.number().nullable(),
          households: z.number().nullable(),
          values: z
            .record(z.string(), z.number().nullable())
            .openapi({ description: "条件と並べ替えに使った列の値" }),
        }),
      ),
      next_cursor: z.string().nullable(),
      source: Source,
    })
    .openapi("FilterResult");

  const filterRoute = createRoute({
    method: "post",
    path: "/v1/filter",
    summary: "条件に合う 250m メッシュ・町丁目",
    description: [
      "範囲 (area・center と radius・local_government_code のどれか) の中の 250m メッシュか町丁目から、条件に合うものをコードと値で返す。",
      `条件に使える列。250m メッシュ: ${Object.keys(FILTER_UNITS.mesh_250m.columns).join("・")}。町丁目はこれに加えて ${Object.keys(
        FILTER_UNITS.small_area.columns,
      )
        .filter((name) => !(name in FILTER_UNITS.mesh_250m.columns))
        .join("・")}。`,
      "深さと距離は m、割合 (_share) は 0〜1。250m メッシュの population・households は令和2年国勢調査、町丁目は住民基本台帳。",
      "範囲の端のメッシュは、少しでも重なれば含める。値は按分しない。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: FilterRequest } }, required: true },
    },
    responses: {
      ...statsResponses,
      200: {
        content: { "application/json": { schema: FilterResult } },
        description: "条件に合ったメッシュ・町丁目",
      },
    },
  });

  app.openapi(filterRoute, async (c) => {
    const { unit, where, sort, order, limit, cursor, ...input } = c.req.valid("json");
    const names = Object.keys(FILTER_UNITS[unit].columns);
    const reason =
      invalid(where, Object.fromEntries(names.map((name) => [name, "number" as const]))) ??
      (names.includes(sort) ? null : `Unknown column: ${sort}`);
    if (reason) return bad(c, `where: ${reason}`);
    const notFound = (message: string) =>
      c.json({ error: { code: "not_found" as const, message } }, 404, {
        "Cache-Control": "no-store",
      });
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    const read = async (): Promise<
      { rows: ConditionRow[]; properties: object } | { error: string; notFound?: boolean }
    > => {
      if (unit === "small_area") {
        const { local_government_code, area, center, radius } = input;
        if (!local_government_code || area || center || radius !== undefined)
          return { error: "unit: small_area takes local_government_code only" };
        if (!table.smallAreaConditions) throw new Unavailable("cannot read the small area table");
        const rows = await table
          .smallAreaConditions(local_government_code.slice(0, 5))
          .catch(unavailable);
        return rows.length
          ? { rows, properties: { local_government_code } }
          : {
              error: `local_government_code: no small areas found for ${local_government_code}`,
              notFound: true,
            };
      }
      const found = await areaOf(c.env, input, waitUntilOf(c));
      if ("error" in found) return found;
      if (!table.conditions) throw new Unavailable("cannot read the 250m mesh table");
      const codes = found.codes ?? sharesOf(found.polygon).map((s) => s.code);
      return {
        rows: await table.conditions(codes).catch(unavailable),
        properties: found.properties,
      };
    };
    const found = await read();
    if ("error" in found) return found.notFound ? notFound(found.error) : bad(c, found.error);
    const sign = order === "asc" ? 1 : -1;
    const number = (row: ConditionRow, name: string) => {
      const value = row[name];
      return typeof value === "number" ? value : null;
    };
    const matched = filterRows(where, found.rows).toSorted((a, b) => {
      const [x, y] = [number(a, sort), number(b, sort)];
      if (x === null || y === null)
        return x === y ? a.code.localeCompare(b.code) : x === null ? 1 : -1;
      return sign * (x - y) || a.code.localeCompare(b.code);
    });
    const offset = Number(cursor ?? 0);
    const used = [...new Set([...comparisons(where).map((x) => x.column), sort])];
    return c.json(
      {
        unit,
        ...found.properties,
        total: matched.length,
        results: matched.slice(offset, offset + limit).map((row) => ({
          code: row.code,
          ...(unit === "small_area" && { name: row.name ?? null }),
          population: number(row, "population"),
          households: number(row, "households"),
          values: Object.fromEntries(used.map((name) => [name, number(row, name)])),
        })),
        next_cursor: offset + limit < matched.length ? String(offset + limit) : null,
        source: {
          dataset: c.env.STATS_DATASET,
          version: table.version,
          attribution: attributionOf([
            ...(unit === "small_area" ? REGISTRY_ATTRIBUTION : CENSUS_ATTRIBUTION.slice(0, 1)),
            ...CONDITION_ATTRIBUTION,
            ...FACILITY_ATTRIBUTION,
          ]),
        },
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  const Threshold = z
    .object({
      type: z.literal("Feature"),
      geometry: z
        .object({
          type: z.literal("MultiPolygon"),
          coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
        })
        .openapi({ description: "見つけた分数の到達圏か、半径の円" }),
      properties: z.object({
        mode: z.enum(["walk", "car", "circle"]),
        target: z.string(),
        value: z.number(),
        reached: z.boolean().openapi({
          description:
            "上限の分数・半径までに目標に届いたか。届かなければ minutes・radius は上限で、stats はその範囲の値",
        }),
        minutes: z.number().int().optional().openapi({
          description: "walk・car のとき。target が value 以上になる最小の分数 (1 分刻み)",
        }),
        radius: z
          .number()
          .int()
          .optional()
          .openapi({
            description: `circle のとき。target が value 以上になる最小の半径 (${RADIUS_STEP}m 刻み)`,
          }),
        direction: z.enum(["in", "out"]).optional(),
        slope: z.boolean().optional(),
        walk_speed: z.number().optional(),
        stats: Stats,
      }),
      source: Source,
      routing_source: Source.optional().openapi({
        description: "walk・car のときだけ。到達圏の計算に使った経路タイルの出典",
      }),
    })
    .openapi("Threshold");

  const thresholdRoute = createRoute({
    method: "get",
    path: "/v1/threshold",
    summary: "限界値商圏",
    description: [
      "地点の周りの人口などが目標の値に届く、最小の分数 (到達圏) か半径 (円) を返す。",
      "値は stats の census と同じ数え方の合計で、範囲を広げても減らない。",
      `徒歩・車は 1 分刻みで、上限は到達圏と同じ (徒歩 ${MODES.walk.maxMinutes} 分、車 ${MODES.car.maxMinutes} 分)。円は ${RADIUS_STEP}m 刻みで ${AREA_LIMITS.radiusM.toLocaleString()}m まで。`,
      "道路網の対象外の地点や道に寄せられない地点では、空の到達圏と reached: false を返す。",
      "到達圏の分数は、上限の分数で 1 回探索した結果から輪郭を引き直して比べるので、同じ分数の routes.queria.io の /v1/isochrone と格子の間隔ほどずれることがある。",
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      query: z.object({
        latitude: queryLat,
        longitude: queryLng,
        target: z.enum(CENSUS_KEYS).default("population").openapi({
          description:
            "目標にする census の値の名前 (population・households・population_65_over など)。既定は population",
        }),
        value: z.coerce.number().positive().openapi({ example: 30000, description: "目標の値" }),
        mode: z.enum(["walk", "car", "circle"]).default("walk").openapi({
          description: "walk・car: 到達圏の分数を探す。circle: 円の半径を探す",
        }),
        direction: z
          .enum(["in", "out"])
          .default("in")
          .openapi({ description: "walk・car のとき。到達圏と同じ" }),
        slope: z
          .enum(["true", "false"])
          .default("true")
          .transform((v) => v === "true")
          .openapi({ type: "boolean", description: "walk のとき。false なら坂を入れない" }),
        walk_speed: z.coerce
          .number()
          .min(WALK_SPEED.min)
          .max(WALK_SPEED.max)
          .default(TILE_WALK_SPEED)
          .openapi({ description: "walk のとき。平らな道の分速 (m)" }),
        stats: statsQuery(
          [],
          "census のほかに返すもの (facilities・meshes) をカンマ区切りで指定する。census は必ず返す",
        ),
      }),
    },
    responses: {
      200: {
        content: { "application/geo+json": { schema: Threshold } },
        description: "目標に届く範囲",
      },
      400: error("問い合わせの誤り (unknown parameters を含む)"),
      401: error("API キーが無いか無効 (invalid_key)。有効期限が切れている (key_expired)"),
      403: error(
        "Origin が登録されていない (origin_not_allowed)、キーが停止している (key_suspended)、キーでこの API を許可していない (api_not_allowed)",
      ),
      429: error(
        "回数の上限を超えた (rate_limited)。アカウントの月間枠を使い切ったときは quota_exceeded。Retry-After に次に呼べるまでの秒数",
      ),
      500: error("経路タイルか 250m メッシュの表を読めない"),
    },
  });

  app.openapi(thresholdRoute, async (c) => {
    const { latitude, longitude, target, value, mode, direction, slope, walk_speed, stats } =
      c.req.valid("query");
    const asked: Stat[] = ["census", ...stats.filter((s) => s !== "census")];
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    // 段 (分か、半径の刻み) を 1 つずつ広げて、値が value に届く最小の段を探す。from までは届かないと分かっている。
    // 見つかった段 (届かなければ max) の範囲と stats を返し、last でなく届かなければ undefined。
    // 読んだ行は段の探索の中だけで覚えておき、探索が終われば手放す
    type Found = {
      area: MultiPolygon;
      step?: number;
      max: number;
      stats: Awaited<ReturnType<typeof statsIn>>;
    };
    const search = async (
      max: number,
      areaAt: (step: number) => MultiPolygon,
      from: number,
      last: boolean,
    ): Promise<Found | undefined> => {
      const rowsOf = cachedRows(table, asked.includes("meshes"));
      const valueAt = async (step: number) => {
        const area = areaAt(step);
        const shares = sharesOf(area);
        const rows = await rowsOf(shares.map((s) => s.code)).catch(unavailable);
        return censusOf(populationShares(shares, rows, area), rows)[target];
      };
      const step = await firstReaching(max, value, valueAt, from);
      if (step === undefined && !last) return undefined;
      const area = areaAt(step ?? max);
      return { area, step, max, stats: await statsIn(c.env, table, area, asked, rowsOf) };
    };
    // 到達圏は、まず上限の 1/4 の分数まで探索し、そこで届かなければ上限まで探索し直す。目標の多くは短い分数で
    // 届くので、上限まで探索する手間 (時間は分数の 2 乗ほど) を省ける。探索した格子と読んだ行は、段の探索と
    // stats を数え終わるまで枠の中で持ち、枠を返す前に手放す
    const isochroneStage = async (
      travel: "walk" | "car",
      searchMinutes: number,
      from: number,
      last: boolean,
    ): Promise<Found | undefined> => {
      const scale = scaleOf(travel, walk_speed);
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("cannot read the route tiles", { cause: e });
      });
      routesVersion = loaded.version;
      return budget(
        memoryOf(travel, searchMinutes),
        async () => {
          const drawAt = await isochroneLevels(loaded.network(profileOf(travel, slope)), {
            center: { lng: longitude, lat: latitude },
            minutes: searchMinutes,
            spacing: MODES[travel].spacing,
            direction,
          });
          return search(
            Math.floor(searchMinutes / scale),
            (step) => drawAt(step * scale),
            from,
            last,
          );
        },
        waitUntilOf(c),
      );
    };
    let routesVersion: string | undefined;
    const run = async (): Promise<Found | undefined> => {
      if (mode === "circle")
        return search(
          AREA_LIMITS.radiusM / RADIUS_STEP,
          (step) => circle(longitude, latitude, step * RADIUS_STEP),
          0,
          true,
        );
      const maxMinutes = MODES[mode].maxMinutes;
      if (!inRoutingArea({ lng: longitude, lat: latitude })) {
        const area = emptyIsochrone();
        return {
          area,
          max: Math.floor(maxMinutes / scaleOf(mode, walk_speed)),
          stats: await statsIn(c.env, table, area, asked),
        };
      }
      const first = await isochroneStage(mode, maxMinutes / 4, 0, false);
      // 1 段目の上限までは届かないと分かっているので、2 段目はその先から探す
      return (
        first ??
        isochroneStage(
          mode,
          maxMinutes,
          Math.floor(maxMinutes / 4 / scaleOf(mode, walk_speed)),
          true,
        )
      );
    };
    const result = await run();
    // 最後の段 (last) は届かなくても範囲を返すので、ここには来ない
    if (!result) throw new Error("Could not determine the threshold area");
    const { area, step, max, stats: found } = result;
    return c.json(
      {
        type: "Feature" as const,
        geometry: area,
        properties: {
          mode,
          target,
          value,
          reached: step !== undefined,
          ...(mode === "circle"
            ? { radius: (step ?? max) * RADIUS_STEP }
            : { minutes: step ?? max, direction }),
          ...(mode === "walk" && { slope, walk_speed }),
          stats: found,
        },
        source: statsSource(c.env, table, asked),
        ...(routesVersion && {
          routing_source: {
            dataset: c.env.DATASET,
            version: routesVersion,
            attribution: attributionOf(ATTRIBUTION),
          },
        }),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "private, max-age=3600" },
    );
  });

  const SaturationMesh = z
    .object({
      rank: z.number().int(),
      mesh_code: z
        .string()
        .openapi({ description: "250m メッシュ (4 分の 1 地域メッシュ) のコード (10 桁)" }),
      latitude: z.number().openapi({ description: "メッシュの中心の緯度" }),
      longitude: z.number().openapi({ description: "メッシュの中心の経度" }),
      demand: z.number().int().openapi({
        description:
          "メッシュの中心から catchment_radius 以内に中心がある 250m メッシュの需要の合計",
      }),
      stores: z
        .number()
        .int()
        .openapi({ description: "メッシュの中心から catchment_radius 以内にある、業種の店の数" }),
      per_store: z
        .number()
        .int()
        .nullable()
        .openapi({ description: "1 店あたりの需要 (demand ÷ stores)。店が無ければ null" }),
      per_store_after_entry: z.number().int().openapi({
        description:
          "もう 1 店出したときの 1 店あたりの需要 (demand ÷ (stores + 1))。この値の大きい順に並べる",
      }),
      national_ratio: z.number().nullable().openapi({
        description:
          "per_store_after_entry ÷ 全国の 1 店あたりの需要 (national.per_store)。1 より大きいほど全国より店が少ない",
      }),
    })
    .openapi("SaturationMesh");

  const Saturation = z
    .object({
      industries: z
        .array(z.object({ code: z.string(), name: z.string() }))
        .openapi({ description: "数えた業種。店は合わせて 1 つの競合として数える" }),
      demand: z.enum(DEMANDS),
      center: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
      radius: z.number().optional(),
      local_government_code: LocalGovernmentCode.optional(),
      bbox: z.array(z.number()).length(4).optional(),
      catchment_radius: z.number().int(),
      min_demand: z.number().int(),
      national: z
        .object({
          demand: z.number().int().openapi({ description: "全国の需要の合計" }),
          stores: z.number().int().openapi({ description: "全国の業種の店の数 (業種の合計)" }),
          per_store: z
            .number()
            .int()
            .nullable()
            .openapi({ description: "全国の 1 店あたりの需要" }),
        })
        .openapi({ description: "比べる基準。範囲の meshes と同じ表・同じ数え方で全国を数えた値" }),
      total: z
        .number()
        .int()
        .openapi({ description: "min_demand 以上で並べたメッシュの数。meshes は上から limit 件" }),
      meshes: z.array(SaturationMesh),
      source: Source,
    })
    .openapi("Saturation");

  const catchmentSchema = (number: z.ZodNumber) =>
    number.int().min(250).max(SATURATION_LIMITS.catchment).openapi({
      description: "客が来る範囲とみなす、メッシュの中心からの直線距離 (m)。既定は 1000",
    });
  const Demand = z.enum(DEMANDS).openapi({
    description:
      "需要に使う国勢調査 (令和2年) の値。既定は population。population: 人口、population_under_15・population_15_64・population_65_over: 年齢区分の人口、households: 世帯数。年齢区分は秘匿のメッシュを含まない",
  });
  const MinDemand = z
    .number()
    .int()
    .min(0)
    .openapi({ description: "需要がこれより少ないメッシュは外す。既定は 500" });
  const limitSchema = (number: z.ZodNumber) =>
    number
      .int()
      .min(1)
      .max(SATURATION_LIMITS.limit)
      .openapi({
        description: `既定は ${SATURATION_LIMITS.defaultLimit} 件。地図の表示範囲を一度に塗れるよう、上位 ${SATURATION_LIMITS.limit} 件まで返す`,
      });

  const saturationResponses = {
    200: {
      content: { "application/json": { schema: Saturation } },
      description: "並べたメッシュ",
    },
    400: error("問い合わせの誤り (unknown parameters を含む)"),
    401: error("API キーが無いか無効 (invalid_key)。有効期限が切れている (key_expired)"),
    403: error(
      "Origin が登録されていない (origin_not_allowed)、キーが停止している (key_suspended)、キーでこの API を許可していない (api_not_allowed)",
    ),
    404: error("業種か市区町村が見つからない"),
    429: error(
      "回数の上限を超えた (rate_limited)。アカウントの月間枠を使い切ったときは quota_exceeded。Retry-After に次に呼べるまでの秒数",
    ),
    500: error("250m メッシュの表を読めない"),
  };

  const SATURATION_DESCRIPTION = [
    "範囲の中に中心がある 250m メッシュを、需要に対して業種の店・施設が少ない順 (飽和度の低い順) に並べる。店に限らず、医療・介護・教育などの施設も業種で選べる。",
    "メッシュごとに、中心から catchment_radius 以内の需要 (国勢調査の人口・年齢区分・世帯数) と業種の店の数を数え、もう 1 店出したときの 1 店あたりの需要 (需要 ÷ (店の数 + 1)) の大きい順に返す。",
    "客も店も範囲と市区町村の境を越えて数える。需要は住む人だけで、通勤・通学の人や駅の乗降客は入らない。",
    "店は Queria の poi (自治体の台帳・公的な施設一覧・公式の店舗一覧・Overture Maps を突き合わせたもの) の閉店を除いた店舗・施設。飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み (0〜1) の合計で数え、店の数は整数に丸めて返す。1 店あたりの需要は丸める前の値で計算する。",
    `各商圏の需要と店のデータをメモリに収めるため、並べるメッシュは ${SATURATION_LIMITS.meshes.toLocaleString()} 個、catchment_radius は ${SATURATION_LIMITS.catchment.toLocaleString()} まで。`,
  ].join("");

  type SaturationQuery = {
    industry: string[];
    catchment_radius: number;
    demand: (typeof DEMANDS)[number];
    min_demand: number;
    limit: number;
  };

  const notFound = (_c: Context, message: string) => reject("not_found", message);

  /** Looks up the industries and reads the demand and stores of the given 250m meshes */
  const readSaturation = async (
    c: Context<{ Bindings: Env }>,
    q: Omit<SaturationQuery, "limit">,
    codes: string[],
  ) => {
    const table = await loadSaturation(c.env)(waitUntilOf(c)).catch(unavailable);
    const found = await table.industries(q.industry).catch(unavailable);
    const missing = q.industry.filter((code) => !found.has(code));
    if (missing.length) return notFound(c, `industry: no stores found for ${missing.join(", ")}`);
    const industries = q.industry.flatMap((code) => found.get(code) ?? []);
    // 全国の需要はどの業種の行も同じ。店は業種の合計
    const national = {
      demand: industries[0][q.demand],
      stores: industries.reduce((s, i) => s + i.facility_count, 0),
    };
    const [demand, stores] = await Promise.all([
      table.demand(codes, q.demand),
      table.stores(codes, q.industry),
    ]).catch(unavailable);
    const nationalPerStore = national.stores ? national.demand / national.stores : null;
    return {
      head: {
        industries: industries.map((i) => ({ code: i.industry_code, name: i.industry_name })),
        demand: q.demand,
      },
      national: {
        ...national,
        per_store: nationalPerStore === null ? null : Math.round(nationalPerStore),
      },
      nationalPerStore,
      demand,
      stores,
      source: {
        dataset: c.env.STATS_DATASET,
        version: table.version,
        attribution: attributionOf([...CENSUS_ATTRIBUTION, ...FACILITY_ATTRIBUTION]),
      },
    };
  };

  /** 範囲の中に中心がある 250m メッシュを並べて返す */
  const saturationIn = async (
    c: Context<{ Bindings: Env }>,
    targets: Cell[],
    q: SaturationQuery,
    properties: {
      center?: { latitude: number; longitude: number };
      radius?: number;
      local_government_code?: string;
      bbox?: [number, number, number, number];
    },
    cacheControl: string,
  ) => {
    if (targets.length > SATURATION_LIMITS.meshes)
      return bad(
        c,
        `area: select at most ${SATURATION_LIMITS.meshes.toLocaleString()} 250m meshes (about ${SATURATION_LIMITS.meshes * 0.0625} km²). The area contains ${targets.length.toLocaleString()} meshes`,
      );
    const read = await readSaturation(c, q, catchmentCodes(targets, q.catchment_radius));
    const { head, nationalPerStore, demand, stores, source } = read;
    const ranked = rankSaturation(
      { targets, catchment: q.catchment_radius, minDemand: q.min_demand, nationalPerStore },
      demand,
      stores,
    );
    return c.json(
      {
        ...head,
        ...properties,
        catchment_radius: q.catchment_radius,
        min_demand: q.min_demand,
        national: read.national,
        total: ranked.length,
        meshes: ranked.slice(0, q.limit),
        source,
      },
      200,
      { "Cache-Control": cacheControl },
    );
  };

  const Bbox = z
    .string()
    .transform((v) => v.split(","))
    .pipe(
      z
        .tuple([queryLng, queryLat, queryLng, queryLat])
        .refine(([w, s, e, n]) => w < e && s < n, "bbox needs west < east and south < north"),
    );

  const saturationGetRoute = createRoute({
    method: "get",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (円か地図の表示範囲)",
    description: `範囲は、地点から radius (${SATURATION_LIMITS.radius.toLocaleString()}m まで) の円か、bbox (地図の表示範囲など) のどちらかで渡す。メッシュの値は範囲に左右されないので、範囲はどのメッシュを返すかだけを決める。多角形や市区町村コードで範囲を渡すときは POST で呼ぶ。${SATURATION_DESCRIPTION}`,
    request: {
      query: z.object({
        latitude: queryLat.optional(),
        longitude: queryLng.optional(),
        radius: z.coerce
          .number()
          .int()
          .min(250)
          .max(SATURATION_LIMITS.radius)
          .default(2000)
          .openapi({ description: "円の半径 (m)。latitude・longitude と一緒に使う" }),
        bbox: Bbox.optional().openapi({
          example: "139.37,35.66,139.42,35.70",
          description:
            "範囲 (西端の経度,南端の緯度,東端の経度,北端の緯度。GeoJSON の bbox と同じ順)。地図の表示範囲のメッシュを塗るときに使う。latitude・longitude とは一緒に使えない",
        }),
        industry: Industry,
        catchment_radius: catchmentSchema(z.coerce.number()).default(1000),
        demand: Demand.default("population"),
        min_demand: z.coerce.number().pipe(MinDemand).default(500),
        limit: limitSchema(z.coerce.number()).default(SATURATION_LIMITS.defaultLimit),
      }),
    },
    responses: saturationResponses,
  });

  app.openapi(saturationGetRoute, async (c) => {
    const { latitude, longitude, radius, bbox, ...q } = c.req.valid("query");
    if (bbox) {
      if (latitude !== undefined || longitude !== undefined)
        return bad(c, "Pass bbox or latitude and longitude, not both");
      const [w, s, e, n] = bbox;
      const box: MultiPolygon = {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [w, s],
              [e, s],
              [e, n],
              [w, n],
              [w, s],
            ],
          ],
        ],
      };
      // 両端のセルを除いても上限を超える場合は、全セルを列挙する前に断る。
      const cell = meshCell(250);
      const interior = (lo: number, hi: number, size: number) =>
        Math.max(0, Math.floor(hi / size) - Math.floor(lo / size) - 1);
      if (interior(w, e, cell.lng) * interior(s, n, cell.lat) > SATURATION_LIMITS.meshes)
        return bad(
          c,
          `bbox: select at most ${SATURATION_LIMITS.meshes.toLocaleString()} 250m meshes`,
        );
      return saturationIn(c, cellsInside(box), q, { bbox }, "private, max-age=3600");
    }
    if (latitude === undefined || longitude === undefined)
      return bad(c, "Pass latitude and longitude (and radius), or bbox");
    return saturationIn(
      c,
      cellsWithin({ lng: longitude, lat: latitude }, radius),
      q,
      { center: { latitude, longitude }, radius },
      "private, max-age=3600",
    );
  });

  const industriesRoute = createRoute({
    method: "get",
    path: "/v1/industries",
    summary: "業種の一覧: /v1/saturation の industry に渡せる業種",
    description:
      "日本標準産業分類 (平成25年改定) の中分類 (2 桁) と細分類 (4 桁) のうち、店・施設のある業種をコードの順に返す。industry に渡せるのはこの一覧の業種だけ",
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z
              .object({
                industries: z.array(
                  z.object({
                    code: z.string().openapi({ example: "7671" }),
                    name: z.string().openapi({ example: "喫茶店" }),
                    level: z
                      .enum(["middle", "detail"])
                      .openapi({ description: "middle: 中分類、detail: 細分類" }),
                    stores: z.number().int().openapi({ description: "全国の店・施設の数" }),
                  }),
                ),
                source: Source,
              })
              .openapi("Industries"),
          },
        },
        description: "業種の一覧",
      },
      400: error("未定義のパラメータ (unknown parameters)"),
      401: error("API キーが無いか無効 (invalid_key)。有効期限が切れている (key_expired)"),
      403: error(
        "Origin が登録されていない (origin_not_allowed)、キーが停止している (key_suspended)、キーでこの API を許可していない (api_not_allowed)",
      ),
      429: error(
        "回数の上限を超えた (rate_limited)。アカウントの月間枠を使い切ったときは quota_exceeded。Retry-After に次に呼べるまでの秒数",
      ),
      500: error("業種の表を読めない"),
    },
  });

  app.openapi(industriesRoute, async (c) => {
    const table = await loadSaturation(c.env)(waitUntilOf(c)).catch(unavailable);
    const rows = await table.industries().catch(unavailable);
    return c.json(
      {
        industries: [...rows.values()]
          .sort((a, b) => a.industry_code.localeCompare(b.industry_code))
          .map((i) => ({
            code: i.industry_code,
            name: i.industry_name,
            level: i.industry_code.length === 2 ? ("middle" as const) : ("detail" as const),
            stores: i.facility_count,
          })),
        source: {
          dataset: c.env.STATS_DATASET,
          version: table.version,
          attribution: attributionOf(FACILITY_ATTRIBUTION),
        },
      },
      200,
      { "Cache-Control": "public, max-age=3600" },
    );
  });

  const SaturationRequest = AreaRequest.extend({
    points: z
      .array(StatsPoint)
      .min(1)
      .max(SATURATION_LIMITS.points)
      .optional()
      .openapi({
        description: `地点 (${SATURATION_LIMITS.points.toLocaleString()} 地点まで。町丁目の中心など)。地点ごとに商圏を集計するため、対象の数を範囲指定時のメッシュ数と同じ上限にする。メッシュを並べる代わりに、地点ごとに同じ値を求めて points と同じ順に返す。area・center・radius・local_government_code とは一緒に渡せない。limit は使わない`,
      }),
    industry: Industry,
    catchment_radius: catchmentSchema(z.number()).default(1000),
    demand: Demand.default("population"),
    min_demand: MinDemand.default(500),
    limit: limitSchema(z.number()).default(SATURATION_LIMITS.defaultLimit),
  }).openapi("SaturationRequest");

  const SaturationPoint = SaturationMesh.omit({ mesh_code: true, latitude: true, longitude: true })
    .extend({
      rank: z.number().int().nullable().openapi({
        description:
          "需要が min_demand 以上の地点の中での per_store_after_entry の大きい順の順位。min_demand 未満の地点は null",
      }),
    })
    .openapi("SaturationPoint");

  const PointsSaturation = z
    .object({
      type: z.literal("FeatureCollection"),
      features: z
        .array(
          z.object({
            type: z.literal("Feature"),
            geometry: z.object({
              type: z.literal("Point"),
              coordinates: z.tuple([z.number(), z.number()]),
            }),
            properties: z.object({ id: z.string().optional() }).extend(SaturationPoint.shape),
          }),
        )
        .openapi({ description: "地点ごとの値。geometry は地点の Point。points と同じ順" }),
      industries: Saturation.shape.industries,
      demand: Saturation.shape.demand,
      catchment_radius: Saturation.shape.catchment_radius,
      min_demand: Saturation.shape.min_demand,
      national: Saturation.shape.national,
      source: Source,
    })
    .openapi("PointsSaturation");

  const saturationPostRoute = createRoute({
    method: "post",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (多角形・円・市区町村・地点)",
    description: `範囲は POST /v1/stats と同じく、area の多角形 (到達圏の geometry など)、center と radius の円、local_government_code の市区町村のどれか 1 つで渡す。${SATURATION_DESCRIPTION}範囲の代わりに points を渡すと、メッシュの中心の代わりに地点 (町丁目の中心など) で同じ値 (地点から catchment_radius 以内の需要 ÷ (店の数 + 1)) を求め、points と同じ順の FeatureCollection で返す。範囲指定時と同程度の読み込み量に抑えるため、地点の商圏が重なる 250m メッシュは合わせて ${SATURATION_LIMITS.reads.toLocaleString()} 個まで。回数の上限は 1 回の呼び出しで 1 回と数える。`,
    request: {
      body: { content: { "application/json": { schema: SaturationRequest } }, required: true },
    },
    responses: {
      ...saturationResponses,
      200: {
        content: {
          "application/json": { schema: Saturation },
          "application/geo+json": { schema: PointsSaturation },
        },
        description: "並べたメッシュ。points のときは地点ごとの値の FeatureCollection",
      },
    },
  });

  /** Evaluates demand ÷ (stores + 1) at each point, in the order given */
  const saturationOfPoints = async (
    c: Context<{ Bindings: Env }>,
    points: z.infer<typeof StatsPoint>[],
    q: Omit<SaturationQuery, "limit">,
  ) => {
    const codes = pointCodes(points.map(lngLat), q.catchment_radius);
    if (codes.length > SATURATION_LIMITS.reads)
      return bad(
        c,
        `points: spread the points over fewer 250m meshes. Their catchments cover ${codes.length.toLocaleString()} meshes, up to ${SATURATION_LIMITS.reads.toLocaleString()} are allowed`,
      );
    const read = await readSaturation(c, q, codes);
    const { head, nationalPerStore, demand, stores, source } = read;
    const values = saturationAt(
      points.map(lngLat),
      { catchment: q.catchment_radius, minDemand: q.min_demand, nationalPerStore },
      demand,
      stores,
    );
    return c.json(
      {
        type: "FeatureCollection" as const,
        features: points.map(({ id, latitude, longitude }, i) => ({
          type: "Feature" as const,
          geometry: {
            type: "Point" as const,
            coordinates: [longitude, latitude] as [number, number],
          },
          properties: { ...(id !== undefined && { id }), ...values[i] },
        })),
        ...head,
        catchment_radius: q.catchment_radius,
        min_demand: q.min_demand,
        national: read.national,
        source,
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  };

  app.openapi(saturationPostRoute, async (c) => {
    const { area, center, radius, local_government_code, points, limit, ...q } =
      c.req.valid("json");
    if (points) {
      if (area || center || radius !== undefined || local_government_code)
        return bad(
          c,
          "points: pass points alone, without area, center, radius or local_government_code",
        );
      return saturationOfPoints(c, points, q);
    }
    const found = await areaOf(
      c.env,
      { area, center, radius, local_government_code },
      waitUntilOf(c),
    );
    if ("error" in found) return found.notFound ? notFound(c, found.error) : bad(c, found.error);
    // 市区町村はそのメッシュを、円と多角形は中心が範囲に入るメッシュを並べる
    const targets = found.cells ?? cellsInside(found.polygon);
    return saturationIn(c, targets, { ...q, limit }, found.properties, "no-store");
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyBearer: [] }, { ApiKeyQuery: [] }],
    info: {
      title: "Queria Analytics",
      version: API_VERSION,
      description: [
        "利用者が決めた範囲・候補地・業種について、人口・施設の集計や場所の順位をその場で計算する API。",
        "- `GET /v1/stats`・`POST /v1/stats`: 円・多角形・市区町村・候補地ごとの円か到達圏の中の人口・世帯・施設を返す",
        "- `GET /v1/threshold`: 人口などが目標に届く到達圏の分数か円の半径を返す (限界値商圏)",
        "- `GET /v1/saturation`・`POST /v1/saturation`: 需要に対して業種の店・施設が少ない (飽和度の低い) 250m メッシュを並べて返す",
        "到達圏は routes.queria.io と同じ npm の `@queria-io/routes` で計算する。",
        "API キーを `Authorization: Bearer` で渡す (`key` のクエリは Origin を登録したブラウザ用のキーだけ)。キーは [queria.io](https://queria.io/settings/developer-keys) でログインして発行する。ブラウザから呼ぶときは、呼び出し元の Origin をキーに登録する。",
        `呼び出しの回数の上限は、${RATE_LIMIT}。結果を公開するときは \`source.attribution\` の出典も表示する。`,
        "`info.version` はセマンティックバージョニングで付ける。1.0.0 より前は互換性を約束しない。",
      ].join("\n\n"),
    },
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyQuery", {
    type: "apiKey",
    in: "query",
    name: "key",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyBearer", {
    type: "http",
    scheme: "bearer",
  });

  const DOCS_HTML = `<!doctype html>
  <html lang="ja">
  <head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Queria Analytics API</title>
  </head>
  <body>
  <script id="api-reference" data-url="/openapi.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.74.0"></script>
  </body>
  </html>`;

  app.get("/", (c) => c.redirect("/docs", 302));
  app.get("/docs", (c) => c.html(DOCS_HTML, 200, { "Cache-Control": "public, max-age=3600" }));
  const methodNotAllowed = (allow: string) => () =>
    reject("method_not_allowed", `Use ${allow}`, { Allow: allow });
  app.all("/v1/stats", methodNotAllowed("GET, POST"));
  app.all("/v1/filter", methodNotAllowed("POST"));
  app.all("/v1/threshold", methodNotAllowed("GET"));
  app.all("/v1/industries", methodNotAllowed("GET"));
  app.all("/v1/saturation", methodNotAllowed("GET, POST"));
  return app;
};

export default makeApp(fromQueria, statsFromQueria, saturationFromQueria);
