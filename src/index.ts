// 分析の API。利用者が決めた範囲・候補地・業種について、その場で計算して返す (README.md)。円・多角形・市区町村・
// 到達圏の中の人口・世帯・施設 (/v1/stats)、人口などが目標に届く分数か半径 (/v1/threshold)、需要に対して店が少ない
// 250m メッシュの順位 (/v1/saturation)。到達圏は routes.queria.io と同じ @queria-io/routes で計算する。
// この Worker は入口として、キーの照合と読み先を持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  type Cell,
  isochrone,
  isochroneLevels,
  meshShares,
  type MultiPolygon,
} from "@queria-io/routes";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import {
  boundingMeshes,
  cellOfCode,
  circle,
  meshSquares,
  shapeError,
  toMultiPolygon,
  vertices,
} from "./area";
import { memoryBudget } from "./budget";
import {
  catchmentCodes,
  cellsInside,
  cellsWithin,
  DEMANDS,
  fromSaturationDataset,
  type LoadSaturation,
  pointCodes,
  rankSaturation,
  saturationAt,
} from "./saturation";
import { checkKey, type KeyService } from "./keys";
import { dataOptionsOf, fromDataset, type Loaded, Unavailable } from "./source";
import {
  CENSUS_COLUMNS,
  censusOf,
  edgeMeshes,
  FACILITY_COLUMNS,
  facilitiesOf,
  fromMeshDataset,
  type MeshRow,
  type MeshTable,
  meshValuesOf,
} from "./stats";
import { cachedRows, firstReaching } from "./threshold";

export type Env = {
  /** 経路タイルのデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
  DATASET: string;
  /** stats の 250m メッシュのデータセット (handle/name)。profile.indicators_by_mesh_250m と profile.facilities を読む (src/stats.ts) */
  STATS_DATASET: string;
  /** データを写した自分の R2 バケット (セルフホスト)。datasets/<データセット>/ の下に置く。あれば data.queria.io を読まない */
  DATA?: R2Bucket;
  /** Queria の API トークン (任意、secret)。DATA も DATA_GATEWAY も無いときに名乗り、data.queria.io の上限をトークンごとにする */
  QUERIA_TOKEN?: string;
  /** data.queria.io (Queria の data-gateway)。無ければふつうの fetch で読む */
  DATA_GATEWAY?: Fetcher;
  /** API キーの照合と回数の上限 (src/keys.ts)。無ければ照合しない (セルフホスト・テスト・手元) */
  KEYS?: KeyService;
};

const API_VERSION = "0.1.0";
const RATE_LIMIT =
  "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回、キーなしは IP アドレスごとに 1 分に 10 回・1 日 100 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"];
const CENSUS_ATTRIBUTION = [
  "出典: 政府統計の総合窓口 (e-Stat)、総務省統計局「令和2年国勢調査」250m メッシュ統計",
];
const FACILITY_ATTRIBUTION = [
  "出典: Queria の poi (自治体の営業許可の台帳・公的な施設一覧・AllThePlaces を突き合わせたもの)",
  "© Overture Maps Foundation",
  "© OpenStreetMap contributors",
];

/** stats に指定できるもの。カンマで区切って複数指定できる */
const STATS = ["census", "facilities", "meshes"] as const;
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

type ErrorCode =
  | "invalid_request"
  | "invalid_key"
  | "key_suspended"
  | "origin_not_allowed"
  | "not_found"
  | "method_not_allowed"
  | "rate_limited"
  | "internal";

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 405 | 429 | 502> = {
  invalid_request: 400,
  invalid_key: 401,
  key_suspended: 403,
  origin_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  rate_limited: 429,
  internal: 502,
};

const fail = (c: Context, code: ErrorCode, message: string) =>
  c.json({ error: { code, message } }, STATUS[code], { "Cache-Control": "no-store" });

/** 経路タイルを読む。テストでは手元の道路網を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>;

/** stats のメッシュの表を読む。テストでは手元の行を渡す */
export type LoadStats = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

const openedSaturation = new Map<string, LoadSaturation>();
const saturationFromQueria = (env: Env): LoadSaturation => {
  const { STATS_DATASET } = env;
  const open =
    openedSaturation.get(STATS_DATASET) ?? fromSaturationDataset(STATS_DATASET, dataOptionsOf(env));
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
  const { STATS_DATASET } = env;
  const open = openedStats.get(STATS_DATASET) ?? fromMeshDataset(STATS_DATASET, dataOptionsOf(env));
  openedStats.set(STATS_DATASET, open);
  return open(waitUntil);
};

/** データセットごとに開いたものを isolate の中で使い回す */
const opened = new Map<string, ReturnType<typeof fromDataset>>();
const fromQueria: Load = (env, waitUntil) => {
  const { DATASET } = env;
  const open =
    opened.get(DATASET) ??
    fromDataset(DATASET, {
      ...dataOptionsOf(env),
      cache: caches.default,
    });
  opened.set(DATASET, open);
  return open(waitUntil);
};

export const makeApp = (
  load: Load,
  loadStats: LoadStats = statsFromQueria,
  loadSaturation: (env: Env) => LoadSaturation = saturationFromQueria,
) => {
  const waitUntilOf = (c: Context) => {
    try {
      const ctx = c.executionCtx;
      return (p: Promise<unknown>) => ctx.waitUntil(p);
    } catch {
      return undefined;
    }
  };
  const app = new OpenAPIHono<{ Bindings: Env }>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const issue = result.error.issues[0];
      return fail(c, "invalid_request", `${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
    },
  });

  app.onError((err, c) => {
    // 本文を JSON として読めないとき、検査の前に hono が 400 の HTTPException を投げる
    if (err instanceof HTTPException && err.status === 400)
      return fail(c, "invalid_request", "リクエストの本文を JSON として読めません");
    console.error(err);
    if (err instanceof Unavailable || err.cause instanceof Unavailable)
      return fail(c, "internal", err.message);
    return fail(c, "internal", "サーバーで問題が起きました");
  });

  app.use("*", cors({ origin: "*", allowMethods: ["GET", "POST"] }));

  // API キーと Origin を照合し、回数の上限を数える (src/keys.ts)。経路タイルを読む前に断る。
  // 道ごとの受けるメソッド以外は 405、無い道は 404 で返すので、照合せず回数にも数えない
  const ACCEPTED: Record<string, string[] | undefined> = {
    "/v1/stats": ["GET", "HEAD", "POST"],
    "/v1/threshold": ["GET", "HEAD"],
    "/v1/saturation": ["GET", "HEAD", "POST"],
    "/v1/industries": ["GET", "HEAD"],
  };
  app.use("/v1/*", async (c, next) => {
    if (!ACCEPTED[c.req.path]?.includes(c.req.method)) return next();
    const checked = await checkKey(c.env.KEYS, "analytics", c.req.raw);
    if (!checked.ok) return fail(c, checked.code, checked.message);
    return next();
  });

  const ErrorSchema = z
    .object({ error: z.object({ code: z.string(), message: z.string() }) })
    .openapi("Error");

  const Source = z
    .object({
      dataset: z.string(),
      version: z.string().openapi({ description: "答えに使ったデータセットのバージョン" }),
      attribution: z
        .array(z.string())
        .openapi({ description: "出典の表示。結果を公開するときは一緒に表示する" }),
    })
    .openapi("Source");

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
            "令和2年国勢調査の 250m メッシュ統計を、範囲が重なる面積の割合で按分した合計 (メッシュの中では一様に住むと仮定)。年齢・世帯の種類・外国人の内訳は秘匿のメッシュを含まないので、合計が population・households に届かないことがある。年齢は 0〜14 歳・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上 (65 歳以上は 75 歳以上を含む) で、それぞれ男女別の値がある",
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
            "範囲の中の閉店を除いた店舗・施設の件数 (Queria の poi)。範囲に丸ごと入る 250m メッシュはメッシュの件数を足し、端のメッシュは施設の位置が範囲に入るかで数える。facility_count は全体、ほかは飲食・食料品・買い物・医療・教育",
        }),
      meshes: z
        .array(
          z.object({
            mesh_code: z.string(),
            share: z.number().openapi({ description: "メッシュのうち範囲が覆う面積の割合 (0〜1)" }),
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
    throw new Unavailable("250m メッシュの表を読めません", { cause: e });
  };

  /**
   * 範囲が重なる 250m メッシュの値を按分して合計する (施設は端のメッシュの点を数える)。指定された stats だけを返す。
   * rowsOf は限界値商圏で読んだ行を使い回すときに渡す
   */
  const statsIn = async (
    env: Env,
    table: MeshTable,
    area: MultiPolygon,
    asked: Stat[],
    rowsOf: (codes: string[], withPercentile: boolean) => Promise<MeshRow[]> = table.rows,
  ) => {
    const shares = meshShares(area, 250);
    const [rows, points] = await Promise.all([
      rowsOf(
        shares.map((s) => s.code),
        asked.includes("meshes"),
      ),
      asked.includes("facilities") ? table.points(edgeMeshes(shares)) : [],
    ]).catch(unavailable);
    const source = (attribution: string[]) => ({
      dataset: env.STATS_DATASET,
      version: table.version,
      attribution,
    });
    return {
      ...(asked.includes("census") && {
        census: { ...censusOf(shares, rows), source: source(CENSUS_ATTRIBUTION) },
      }),
      ...(asked.includes("facilities") && {
        facilities: {
          ...facilitiesOf(shares, rows, points, area),
          source: source(FACILITY_ATTRIBUTION),
        },
      }),
      ...(asked.includes("meshes") && { meshes: meshValuesOf(shares, rows) }),
    };
  };

  /** stats の出典をまとめたもの (応答の最上位の source) */
  const statsSource = (env: Env, table: MeshTable, asked: Stat[]) => ({
    dataset: env.STATS_DATASET,
    version: table.version,
    attribution: [
      ...(asked.some((a) => a !== "facilities") ? CENSUS_ATTRIBUTION : []),
      // meshes もメッシュごとの施設の件数を返すので、施設の出典を入れる
      ...(asked.some((a) => a !== "census") ? FACILITY_ATTRIBUTION : []),
    ],
  });

  const Point = z
    .object({
      lng: z.number().min(122).max(154),
      lat: z.number().min(20).max(46),
    })
    .openapi("Point");

  const bad = (c: Context, message: string) =>
    c.json({ error: { code: "invalid_request" as const, message } }, 400, {
      "Cache-Control": "no-store",
    });

  /** stats のクエリ (カンマ区切り)。指定が無ければ fallback */
  const statsQuery = (fallback: Stat[], description: string) =>
    z
      .string()
      .optional()
      .transform((v, ctx) => {
        const asked = v ? [...new Set(v.split(","))] : fallback;
        const unknown = asked.filter((x) => !(STATS as readonly string[]).includes(x));
        if (unknown.length) {
          ctx.addIssue({ code: "custom", message: `${unknown.join(",")} は指定できません` });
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
        radius_m: z.number().optional().openapi({ description: "円のときだけ。半径 (m)" }),
        city_code: z.string().optional().openapi({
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
    400: error("問い合わせの誤り"),
    401: error("API キーが無効"),
    403: error("Origin が登録されていない、またはキーが停止している"),
    404: error("市区町村が見つからない"),
    429: error("回数の上限を超えた"),
    502: error("250m メッシュの表を読めない"),
  };

  const STATS_DESCRIPTION = `カンマ区切りで指定する。既定は census。census: 範囲の中の人口・男女・年齢区分・世帯の人員と種類 (令和2年国勢調査の 250m メッシュを重なる面積で按分)。facilities: 範囲の中の施設の件数。meshes: 重なる 250m メッシュごとの割合と値。指定しても 1 回と数える`;

  /** 渡された範囲の大きさと形を確かめる。受けられなければその理由 */
  const areaError = (area: MultiPolygon) =>
    vertices(area) > AREA_LIMITS.vertices
      ? `area: 頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個までにしてください`
      : boundingMeshes(area) > AREA_LIMITS.meshes
        ? `area: 範囲の外接矩形を 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) までにしてください`
        : shapeError(area);

  /** 範囲の中の値を Feature にして返す */
  const statsFeature = async (
    c: Context<{ Bindings: Env }>,
    area: MultiPolygon,
    asked: Stat[],
    properties: { center?: { lng: number; lat: number }; radius_m?: number },
    cacheControl: string,
  ) => {
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    const found = await statsIn(c.env, table, area, asked);
    return c.json(
      {
        type: "Feature" as const,
        geometry: area,
        properties: { ...properties, stats: found },
        source: statsSource(c.env, table, asked),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": cacheControl },
    );
  };

  const Lng = z.number().min(122).max(154);
  const Lat = z.number().min(20).max(46);
  const Radius = z.number().positive().max(AREA_LIMITS.radiusM);

  const statsGetRoute = createRoute({
    method: "get",
    path: "/v1/stats",
    summary: "円の中の人口・施設",
    description: [
      `中心から半径 radius_m (${AREA_LIMITS.radiusM.toLocaleString()}m まで) の円の中の値を返す。`,
      "円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形。人口と世帯は到達圏の stats と同じく 250m メッシュを重なる面積で按分する。",
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).openapi({ example: 35.6713 }),
        radius_m: z.coerce.number().pipe(Radius).openapi({ example: 1000 }),
        stats: statsQuery(["census"], STATS_DESCRIPTION),
      }),
    },
    responses: statsResponses,
  });

  app.openapi(statsGetRoute, async (c) => {
    const { lng, lat, radius_m, stats } = c.req.valid("query");
    return statsFeature(
      c,
      circle(lng, lat, radius_m),
      stats,
      { center: { lng, lat }, radius_m },
      "private, max-age=3600",
    );
  });

  const Position = z
    .array(z.number())
    .min(2)
    .max(3)
    .refine(([x, y]) => x >= 122 && x <= 154 && y >= 20 && y <= 46, {
      message: "経度 122〜154・緯度 20〜46 の範囲で渡してください",
    })
    .transform(([x, y]): [number, number] => [x, y]);
  const Ring = z.array(Position).min(4);
  const Geometry = z.discriminatedUnion("type", [
    z.object({ type: z.literal("Polygon"), coordinates: z.array(Ring).min(1) }),
    z.object({
      type: z.literal("MultiPolygon"),
      coordinates: z.array(z.array(Ring).min(1)).min(1),
    }),
  ]);

  const StatsPoint = z
    .object({
      id: z.string().max(200).optional().openapi({
        description: "地点を見分ける名前。応答にそのまま返す",
      }),
      lng: Lng,
      lat: Lat,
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

  /** 範囲。POST /v1/stats と POST /v1/saturation で同じ形で受ける */
  const AreaRequest = z.object({
    area: z
      .union([Geometry, z.object({ type: z.literal("Feature"), geometry: Geometry })])
      .optional()
      .openapi({
        description:
          "GeoJSON の Polygon か MultiPolygon (Feature に包んでもよい。到達圏の応答もそのまま渡せる)。各多角形の最初の環を外周、残りを穴とする。環の向きは問わない。辺が交わる多角形、重なる多角形、外周の外の穴は受けない",
      }),
    center: z.object({ lng: Lng, lat: Lat }).optional().openapi({ description: "円の中心" }),
    radius_m: Radius.optional().openapi({ description: "円の半径 (m)" }),
    city_code: z
      .string()
      .regex(/^\d{5}$/, "5 桁の市区町村コードで指定してください")
      .optional()
      .openapi({
        example: "13212",
        description:
          "市区町村コード (5 桁の標準地域コード)。中心がその市区町村の町丁目に入る 250m メッシュを範囲にする (境にかかるメッシュは中心のある側にまるごと入れる)。政令指定都市と特別区部 (13100) は区のメッシュを合わせた範囲",
      }),
  });

  const StatsRequest = AreaRequest.extend({
    radius_m: Radius.optional().openapi({
      description: "円の半径 (m)。center か points と一緒に渡す",
    }),
    points: z
      .array(StatsPoint)
      .min(1)
      .max(POINTS_LIMITS.points)
      .optional()
      .openapi({
        description: `地点 (${POINTS_LIMITS.points} 地点まで)。それぞれに radius_m の円か isochrone の到達圏を取り、地点ごとの値を並べて返す`,
      }),
    isochrone: IsochroneArea.optional().openapi({
      description: "points と一緒に渡す。各地点の到達圏の条件",
    }),
    stats: z.array(z.enum(STATS)).min(1).default(["census"]).openapi({
      description:
        "census・facilities・meshes から選ぶ。既定は census。中身は GET /v1/stats・到達圏の stats と同じ。points のときは meshes を指定できない",
    }),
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
        properties: {
          center?: { lng: number; lat: number };
          radius_m?: number;
          city_code?: string;
        };
      }
    | { error: string; notFound?: boolean };

  /** 渡された範囲 (多角形・円・市区町村のどれか 1 つ) を MultiPolygon にする */
  const areaOf = async (
    env: Env,
    { area, center, radius_m, city_code }: z.infer<typeof AreaRequest>,
    waitUntil?: (p: Promise<unknown>) => void,
  ): Promise<AreaFound> => {
    const given = [
      area !== undefined,
      center !== undefined || radius_m !== undefined,
      city_code !== undefined,
    ];
    if (given.filter(Boolean).length !== 1 || (given[1] && (!center || radius_m === undefined)))
      return { error: "area、center と radius_m、city_code のどれか 1 つを渡してください" };
    if (center && radius_m !== undefined)
      return {
        polygon: circle(center.lng, center.lat, radius_m),
        properties: { center, radius_m },
      };
    if (area) {
      const polygon = toMultiPolygon(area);
      const reason = areaError(polygon);
      return reason ? { error: reason } : { polygon, properties: {} };
    }
    const table = await loadStats(env, waitUntil).catch(unavailable);
    if (!table.cityMeshes) throw new Unavailable("市区町村のメッシュの表を読めません");
    const codes = await table.cityMeshes(city_code!).catch(unavailable);
    if (!codes.length)
      return { error: `city_code: ${city_code} の 250m メッシュはありません`, notFound: true };
    if (codes.length > AREA_LIMITS.meshes)
      return {
        error: `city_code: 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個までの市区町村にしてください (${city_code} は ${codes.length.toLocaleString()} 個)`,
      };
    return {
      polygon: meshSquares(codes),
      cells: codes.map(cellOfCode),
      properties: { city_code: city_code! },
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
      radius_m: z.number().optional().openapi({ description: "円のとき。半径 (m)" }),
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
      "次のどれかで渡す。area: 多角形 (手で描いた範囲、到達圏の geometry など) の中の値。center と radius_m: 円の中の値。city_code: 市区町村の中の値。",
      "市区町村は、中心がその市区町村に入る 250m メッシュを丸ごと数える (按分しない)。人口は公表値と 1% ほど違うことがある。",
      `points と radius_m か isochrone: 地点 (${POINTS_LIMITS.points} 地点まで) のそれぞれに同じ条件の円か到達圏を取り、地点ごとの値を並べた FeatureCollection を返す (候補地の比較)。どの値をどれだけ重く見るかは使う側で決める。`,
      `多角形は外接矩形が 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) まで、頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個まで。`,
      `到達圏は、地点ごとの (分数 ÷ 分数の上限)² の合計を徒歩 ${POINTS_LIMITS.walk}、車 ${POINTS_LIMITS.car} までにする (車 ${MODES.car.maxMinutes} 分なら ${POINTS_LIMITS.car} 地点、${MODES.car.maxMinutes / 2} 分なら ${POINTS_LIMITS.car * 4} 地点)。道に寄せられない地点は範囲が空で、値は 0 になる。`,
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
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
    shape: { radius_m: number } | { isochrone: z.infer<typeof IsochroneArea> },
    stats: Stat[],
    geometry: boolean,
  ) => {
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    // 地点の周りの範囲を作って use に渡す。到達圏は範囲を作って数えるまでを枠の中で行い、格子も読んだ行も
    // 枠を返す前に手放す
    type Around = <T>(
      center: { lng: number; lat: number },
      use: (area: MultiPolygon) => Promise<T>,
    ) => Promise<T>;
    const around = async (): Promise<{ around: Around; version?: string }> => {
      if ("radius_m" in shape)
        return { around: ({ lng, lat }, use) => use(circle(lng, lat, shape.radius_m)) };
      const { mode, minutes, direction, slope, walk_speed } = shape.isochrone;
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("経路タイルを読めません", { cause: e });
      });
      const tileMinutes = minutes * scaleOf(mode, walk_speed);
      return {
        version: loaded.version,
        around: (center, use) =>
          budget(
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
          ),
      };
    };
    const { around: aroundOf, version } = await around();
    const featureOf = ({ id, lng, lat }: z.infer<typeof StatsPoint>) =>
      aroundOf({ lng, lat }, async (polygon) => ({
        type: "Feature" as const,
        geometry: geometry ? polygon : null,
        properties: {
          ...(id !== undefined && { id }),
          center: { lng, lat },
          stats: await statsIn(c.env, table, polygon, stats),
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
        source: statsSource(c.env, table, stats),
        ...(version !== undefined && {
          routing_source: { dataset: c.env.DATASET, version, attribution: ATTRIBUTION },
        }),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  };

  const COMBINATIONS =
    "area、center と radius_m、city_code、points と radius_m、points と isochrone のどれか 1 つの組で渡してください";

  app.openapi(statsPostRoute, async (c) => {
    const { stats, points, isochrone: iso, geometry, ...input } = c.req.valid("json");
    if (!points) {
      if (iso) return bad(c, COMBINATIONS);
      const found = await areaOf(c.env, input, waitUntilOf(c));
      if ("error" in found)
        return found.notFound
          ? c.json({ error: { code: "not_found" as const, message: found.error } }, 404, {
              "Cache-Control": "no-store",
            })
          : bad(c, found.error);
      return statsFeature(c, found.polygon, stats, found.properties, "no-store");
    }
    const { area, center, radius_m, city_code } = input;
    if (area || center || city_code || (radius_m === undefined) === (iso === undefined))
      return bad(c, COMBINATIONS);
    if (stats.includes("meshes"))
      return bad(
        c,
        "stats: points のときは meshes を指定できません。地図に塗るときは地点ごとに呼んでください",
      );
    if (radius_m !== undefined) return pointsStats(c, points, { radius_m }, stats, geometry);
    if (!iso) return bad(c, COMBINATIONS);
    const scale = scaleOf(iso.mode, iso.walk_speed);
    const { maxMinutes } = MODES[iso.mode];
    if (iso.minutes * scale > maxMinutes)
      return bad(
        c,
        `isochrone.minutes: ${iso.mode} は ${Math.floor((maxMinutes / scale) * 10) / 10} 分までです`,
      );
    const share = ((iso.minutes * scale) / maxMinutes) ** 2;
    if (points.length * share > POINTS_LIMITS[iso.mode])
      return bad(
        c,
        `points: ${iso.mode} ${iso.minutes} 分の到達圏は ${Math.floor(POINTS_LIMITS[iso.mode] / share)} 地点までにしてください`,
      );
    return pointsStats(c, points, { isochrone: iso }, stats, geometry);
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
            "上限の分数・半径までに目標に届いたか。届かなければ minutes・radius_m は上限で、stats はその範囲の値",
        }),
        minutes: z.number().int().optional().openapi({
          description: "walk・car のとき。target が value 以上になる最小の分数 (1 分刻み)",
        }),
        radius_m: z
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
      "値は stats の census と同じく 250m メッシュを重なる面積で按分した合計で、範囲を広げても減らない。",
      `徒歩・車は 1 分刻みで、上限は到達圏と同じ (徒歩 ${MODES.walk.maxMinutes} 分、車 ${MODES.car.maxMinutes} 分)。円は ${RADIUS_STEP}m 刻みで ${AREA_LIMITS.radiusM.toLocaleString()}m まで。`,
      "到達圏の分数は、上限の分数で 1 回探索した結果から輪郭を引き直して比べるので、同じ分数の routes.queria.io の /v1/isochrone と格子の間隔ほどずれることがある。",
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).openapi({ example: 35.6713 }),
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
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルか 250m メッシュの表を読めない"),
    },
  });

  app.openapi(thresholdRoute, async (c) => {
    const { lng, lat, target, value, mode, direction, slope, walk_speed, stats } =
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
        const shares = meshShares(areaAt(step), 250);
        const rows = await rowsOf(shares.map((s) => s.code)).catch(unavailable);
        return censusOf(shares, rows)[target];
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
        throw new Unavailable("経路タイルを読めません", { cause: e });
      });
      routesVersion = loaded.version;
      return budget(
        memoryOf(travel, searchMinutes),
        async () => {
          const drawAt = await isochroneLevels(loaded.network(profileOf(travel, slope)), {
            center: { lng, lat },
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
          (step) => circle(lng, lat, step * RADIUS_STEP),
          0,
          true,
        );
      const maxMinutes = MODES[mode].maxMinutes;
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
    if (!result) throw new Error("範囲を決められませんでした");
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
            ? { radius_m: (step ?? max) * RADIUS_STEP }
            : { minutes: step ?? max, direction }),
          ...(mode === "walk" && { slope, walk_speed }),
          stats: found,
        },
        source: statsSource(c.env, table, asked),
        ...(routesVersion && {
          routing_source: {
            dataset: c.env.DATASET,
            version: routesVersion,
            attribution: ATTRIBUTION,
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
      lng: z.number().openapi({ description: "メッシュの中心の経度" }),
      lat: z.number().openapi({ description: "メッシュの中心の緯度" }),
      demand: z.number().int().openapi({
        description: "メッシュの中心から catchment_m 以内に中心がある 250m メッシュの需要の合計",
      }),
      stores: z
        .number()
        .int()
        .openapi({ description: "メッシュの中心から catchment_m 以内にある、業種の店の数" }),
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
      center: z.object({ lng: z.number(), lat: z.number() }).optional(),
      radius_m: z.number().optional(),
      city_code: z.string().optional(),
      bbox: z.array(z.number()).length(4).optional(),
      catchment_m: z.number().int(),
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

  const Industry = z
    .string()
    .regex(
      /^(\d{2}|\d{4})(,(\d{2}|\d{4}))*$/,
      "日本標準産業分類の中分類 (2 桁) か細分類 (4 桁) をカンマ区切りで指定してください",
    )
    .transform((v) => v.split(","))
    .refine((codes) => codes.length <= SATURATION_LIMITS.industries, {
      message: `業種は ${SATURATION_LIMITS.industries} 個までにしてください`,
    })
    .refine((codes) => new Set(codes).size === codes.length, {
      message: "同じ業種を 2 回指定しないでください",
    })
    .refine((codes) => !codes.some((c) => c.length === 4 && codes.includes(c.slice(0, 2))), {
      message: "中分類とその中の細分類を一緒に指定しないでください (店を 2 回数えるため)",
    })
    .openapi({
      type: "string",
      example: "7671,7691,7611",
      description: `カンマ区切りで ${SATURATION_LIMITS.industries} 個まで。複数の業種は、店を合わせて 1 つの競合として数える (喫茶店 7671・ハンバーガー店 7691・食堂, レストラン 7611 など)。日本標準産業分類の中分類 (2 桁) か細分類 (4 桁、平成25年改定)。例: 58 飲食料品小売業、76 飲食店、7671 喫茶店、5891 コンビニエンスストア、7841 一般公衆浴場業、8231 学習塾、83 医療業、85 社会保険・社会福祉・介護事業。細分類は店名や台帳の業種から決まる店だけを数えるので、中分類より少なく数える`,
    });
  const Catchment = z.number().int().min(250).max(SATURATION_LIMITS.catchment).openapi({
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
  const Limit = z
    .number()
    .int()
    .min(1)
    .max(SATURATION_LIMITS.limit)
    .openapi({ description: "既定は 50" });

  const saturationResponses = {
    200: {
      content: { "application/json": { schema: Saturation } },
      description: "並べたメッシュ",
    },
    400: error("問い合わせの誤り"),
    401: error("API キーが無効"),
    403: error("Origin が登録されていない、またはキーが停止している"),
    404: error("業種か市区町村が見つからない"),
    429: error("回数の上限を超えた"),
    502: error("250m メッシュの表を読めない"),
  };

  const SATURATION_DESCRIPTION = [
    "範囲の中に中心がある 250m メッシュを、需要に対して業種の店・施設が少ない順 (飽和度の低い順) に並べる。店に限らず、医療・介護・教育などの施設も業種で選べる。",
    "メッシュごとに、中心から catchment_m 以内の需要 (国勢調査の人口・年齢区分・世帯数) と業種の店の数を数え、もう 1 店出したときの 1 店あたりの需要 (需要 ÷ (店の数 + 1)) の大きい順に返す。",
    "客も店も範囲と市区町村の境を越えて数える。需要は住む人だけで、通勤・通学の人や駅の乗降客は入らない。",
    "店は Queria の poi (自治体の台帳・公的な施設一覧・公式の店舗一覧・Overture Maps を突き合わせたもの) の閉店を除いた店舗・施設。",
    `並べるメッシュは ${SATURATION_LIMITS.meshes.toLocaleString()} 個、catchment_m は ${SATURATION_LIMITS.catchment.toLocaleString()} まで。`,
  ].join("");

  type SaturationQuery = {
    industry: string[];
    catchment_m: number;
    demand: (typeof DEMANDS)[number];
    min_demand: number;
    limit: number;
  };

  const notFound = (c: Context, message: string) =>
    c.json({ error: { code: "not_found" as const, message } }, 404, {
      "Cache-Control": "no-store",
    });

  /** Looks up the industries and reads the demand and stores of the given 250m meshes */
  const readSaturation = async (
    c: Context<{ Bindings: Env }>,
    q: Omit<SaturationQuery, "limit">,
    codes: string[],
  ) => {
    const table = await loadSaturation(c.env)(waitUntilOf(c)).catch(unavailable);
    const found = await table.industries(q.industry).catch(unavailable);
    const missing = q.industry.filter((code) => !found.has(code));
    if (missing.length) return notFound(c, `industry: ${missing.join(",")} の店はありません`);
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
        attribution: [...CENSUS_ATTRIBUTION, ...FACILITY_ATTRIBUTION],
      },
    };
  };

  /** 範囲の中に中心がある 250m メッシュを並べて返す */
  const saturationIn = async (
    c: Context<{ Bindings: Env }>,
    targets: Cell[],
    q: SaturationQuery,
    properties: {
      center?: { lng: number; lat: number };
      radius_m?: number;
      city_code?: string;
      bbox?: [number, number, number, number];
    },
    cacheControl: string,
  ) => {
    if (targets.length > SATURATION_LIMITS.meshes)
      return bad(
        c,
        `area: 並べる 250m メッシュを ${SATURATION_LIMITS.meshes.toLocaleString()} 個 (約 ${SATURATION_LIMITS.meshes * 0.0625}km²) までにしてください (いまは ${targets.length.toLocaleString()} 個)`,
      );
    const read = await readSaturation(c, q, catchmentCodes(targets, q.catchment_m));
    if (read instanceof Response) return read;
    const { head, nationalPerStore, demand, stores, source } = read;
    const ranked = rankSaturation(
      { targets, catchment: q.catchment_m, minDemand: q.min_demand, nationalPerStore },
      demand,
      stores,
    );
    return c.json(
      {
        ...head,
        ...properties,
        catchment_m: q.catchment_m,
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
    .transform((v) => v.split(",").map((x) => (x.trim() === "" ? Number.NaN : Number(x))))
    .pipe(
      z
        .tuple([Lng, Lat, Lng, Lat])
        .refine(([w, s, e, n]) => w < e && s < n, "bbox: 西端 < 東端、南端 < 北端にしてください"),
    );

  const saturationGetRoute = createRoute({
    method: "get",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (円か地図の表示範囲)",
    description: `範囲は、地点から radius_m (${SATURATION_LIMITS.radius.toLocaleString()}m まで) の円か、bbox (地図の表示範囲など) のどちらかで渡す。メッシュの値は範囲に左右されないので、範囲はどのメッシュを返すかだけを決める。多角形や市区町村コードで範囲を渡すときは POST で呼ぶ。${SATURATION_DESCRIPTION}`,
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).optional().openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).optional().openapi({ example: 35.6713 }),
        radius_m: z.coerce
          .number()
          .int()
          .min(250)
          .max(SATURATION_LIMITS.radius)
          .default(2000)
          .openapi({ description: "円の半径 (m)。lng・lat と一緒に使う" }),
        bbox: Bbox.optional().openapi({
          example: "139.37,35.66,139.42,35.70",
          description:
            "範囲 (西端の経度,南端の緯度,東端の経度,北端の緯度。GeoJSON の bbox と同じ順)。地図の表示範囲のメッシュを塗るときに使う。lng・lat とは一緒に使えない",
        }),
        industry: Industry,
        catchment_m: z.coerce.number().pipe(Catchment).default(1000),
        demand: Demand.default("population"),
        min_demand: z.coerce.number().pipe(MinDemand).default(500),
        limit: z.coerce.number().pipe(Limit).default(50),
      }),
    },
    responses: saturationResponses,
  });

  app.openapi(saturationGetRoute, async (c) => {
    const { lng, lat, radius_m, bbox, ...q } = c.req.valid("query");
    if (bbox) {
      if (lng !== undefined || lat !== undefined)
        return bad(c, "bbox と lng・lat はどちらか一方で渡してください");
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
      return saturationIn(c, cellsInside(box), q, { bbox }, "private, max-age=3600");
    }
    if (lng === undefined || lat === undefined)
      return bad(c, "lng と lat (と radius_m) か、bbox を渡してください");
    return saturationIn(
      c,
      cellsWithin({ lng, lat }, radius_m),
      q,
      { center: { lng, lat }, radius_m },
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
      401: error("API キーが無効"),
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("業種の表を読めない"),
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
          attribution: FACILITY_ATTRIBUTION,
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
        description: `地点 (${SATURATION_LIMITS.points.toLocaleString()} 地点まで。町丁目の中心など)。メッシュを並べる代わりに、地点ごとに同じ値を求めて points と同じ順に返す。area・center・radius_m・city_code とは一緒に渡せない。limit は使わない`,
      }),
    industry: Industry,
    catchment_m: Catchment.default(1000),
    demand: Demand.default("population"),
    min_demand: MinDemand.default(500),
    limit: Limit.default(50),
  }).openapi("SaturationRequest");

  const SaturationPoint = SaturationMesh.omit({ mesh_code: true, lng: true, lat: true })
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
      catchment_m: Saturation.shape.catchment_m,
      min_demand: Saturation.shape.min_demand,
      national: Saturation.shape.national,
      source: Source,
    })
    .openapi("PointsSaturation");

  const saturationPostRoute = createRoute({
    method: "post",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (多角形・円・市区町村・地点)",
    description: `範囲は POST /v1/stats と同じく、area の多角形 (到達圏の geometry など)、center と radius_m の円、city_code の市区町村のどれか 1 つで渡す。${SATURATION_DESCRIPTION}範囲の代わりに points を渡すと、メッシュの中心の代わりに地点 (町丁目の中心など) で同じ値 (地点から catchment_m 以内の需要 ÷ (店の数 + 1)) を求め、points と同じ順の FeatureCollection で返す。地点の商圏が重なる 250m メッシュは合わせて ${SATURATION_LIMITS.reads.toLocaleString()} 個まで。回数の上限は 1 回の呼び出しで 1 回と数える。`,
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
    const codes = pointCodes(points, q.catchment_m);
    if (codes.length > SATURATION_LIMITS.reads)
      return bad(
        c,
        `points: spread the points over fewer 250m meshes. Their catchments cover ${codes.length.toLocaleString()} meshes, up to ${SATURATION_LIMITS.reads.toLocaleString()} are allowed`,
      );
    const read = await readSaturation(c, q, codes);
    if (read instanceof Response) return read;
    const { head, nationalPerStore, demand, stores, source } = read;
    const values = saturationAt(
      points,
      { catchment: q.catchment_m, minDemand: q.min_demand, nationalPerStore },
      demand,
      stores,
    );
    return c.json(
      {
        type: "FeatureCollection" as const,
        features: points.map(({ id, lng, lat }, i) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [lng, lat] as [number, number] },
          properties: { ...(id !== undefined && { id }), ...values[i] },
        })),
        ...head,
        catchment_m: q.catchment_m,
        min_demand: q.min_demand,
        national: read.national,
        source,
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  };

  app.openapi(saturationPostRoute, async (c) => {
    const { area, center, radius_m, city_code, points, limit, ...q } = c.req.valid("json");
    if (points) {
      if (area || center || radius_m !== undefined || city_code)
        return bad(c, "points: pass points alone, without area, center, radius_m or city_code");
      return saturationOfPoints(c, points, q);
    }
    const found = await areaOf(c.env, { area, center, radius_m, city_code }, waitUntilOf(c));
    if ("error" in found) return found.notFound ? notFound(c, found.error) : bad(c, found.error);
    // 市区町村はそのメッシュを、円と多角形は中心が範囲に入るメッシュを並べる
    const targets = found.cells ?? cellsInside(found.polygon);
    return saturationIn(c, targets, { ...q, limit }, found.properties, "no-store");
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyQuery: [] }, { ApiKeyBearer: [] }, {}],
    info: {
      title: "Queria Analytics",
      version: API_VERSION,
      description: [
        "利用者が決めた範囲・候補地・業種について、人口・施設の集計や場所の順位をその場で計算する API。",
        "- `GET /v1/stats`・`POST /v1/stats`: 円・多角形・市区町村・候補地ごとの円か到達圏の中の人口・世帯・施設を返す",
        "- `GET /v1/threshold`: 人口などが目標に届く到達圏の分数か円の半径を返す (限界値商圏)",
        "- `GET /v1/saturation`・`POST /v1/saturation`: 需要に対して業種の店・施設が少ない (飽和度の低い) 250m メッシュを並べて返す",
        "到達圏は routes.queria.io と同じ npm の `@queria-io/routes` で計算する。",
        "API キーを `key` のクエリか `Authorization: Bearer` で渡す。キーは [queria.io](https://queria.io/settings/developer-keys) でログインして発行する。ブラウザから呼ぶときは、呼び出し元の Origin をキーに登録する。",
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
  app.all("/v1/stats", (c) => {
    c.header("Allow", "GET, POST");
    return fail(c, "method_not_allowed", "GET か POST で呼んでください");
  });
  app.all("/v1/threshold", (c) => {
    c.header("Allow", "GET");
    return fail(c, "method_not_allowed", "GET で呼んでください");
  });
  app.all("/v1/industries", (c) => {
    c.header("Allow", "GET");
    return fail(c, "method_not_allowed", "GET で呼んでください");
  });
  app.all("/v1/saturation", (c) => {
    c.header("Allow", "GET, POST");
    return fail(c, "method_not_allowed", "GET か POST で呼んでください");
  });
  app.notFound((c) => fail(c, "not_found", "見つかりません"));
  return app;
};

export default makeApp(fromQueria, statsFromQueria, saturationFromQueria);
