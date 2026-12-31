// 需要に対して店が少ない地域 (/v1/saturation)。範囲の中の 250m メッシュごとに、メッシュの中心から catchment_radius 以内の
// 需要 (国勢調査の人口など) と同じ業種の店の数を数え、「もう 1 店出したときの 1 店あたりの需要」で並べる。
// 客も店も市区町村の境を越えて数える。需要は Queria の area_profile データセットの profile.indicators_by_mesh_250m、
// 店は profile.facilities、全国の 1 店あたりの需要は profile.indicators_by_industry を読む
import {
  follow,
  openParquet,
  readRows as readParquetRows,
  tableFiles,
  type Version,
} from "@queria-io/fdl-files";
import { type Cell, meshCell, meshCode, type MultiPolygon } from "@queria-io/routes";

import { type DataOrigin, datasetStore, versionName } from "./api/dataset";
import { Unavailable } from "./api/errors";
import { cellOfCode, inMeshGrid, outsideMeshGrid, outsideMeshLatitudes } from "./area";
import { type Demand, DEMANDS } from "./columns";
import { FACILITY_TABLE, insideOf, MESH_TABLE, readRows } from "./stats";

export const INDUSTRY_TABLE = "profile.indicators_by_industry";

/** 店 1 件。count_weight は店の数を数えるときに合計する値 (0〜1)。飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み。ほかは 1 */
export type Store = {
  mesh_code: string;
  longitude: number;
  latitude: number;
  count_weight: number;
};

const weightOf = (stores: Store[]) => stores.reduce((s, p) => s + p.count_weight, 0);

/** 業種ごとの全国の店の数と、全国の需要の合計 (profile.indicators_by_industry の 1 行) */
export type Industry = {
  industry_code: string;
  industry_name: string;
  facility_count: number;
} & Record<Demand, number>;

export type SaturationTable = {
  version: string;
  /** メッシュコードの需要。行の無いメッシュは返さない */
  demand: (codes: string[], demand: Demand) => Promise<Map<string, number | null>>;
  /** メッシュコードの、業種 (産業分類の中分類 2 桁か細分類 4 桁) のどれかに当たる店 */
  stores: (codes: string[], industries: string[]) => Promise<Store[]>;
  /** 業種の全国の値。表に無い業種は入らない。codes を渡さないときは表の全部 */
  industries: (codes?: string[]) => Promise<Map<string, Industry>>;
};

export type LoadSaturation = (
  waitUntil?: (p: Promise<unknown>) => void,
) => Promise<SaturationTable>;

/** 250m メッシュの格子 (経度・緯度を大きさで割って切り捨てたもの) */
const CELL = meshCell(250);
const M_PER_DEG_LAT = 110_574;
const mPerDegLng = (lat: number) => 111_320 * Math.cos((lat * Math.PI) / 180);

const cellOf = (lng: number, lat: number): Cell => [
  Math.floor(lng / CELL.lng),
  Math.floor(lat / CELL.lat),
];
const centerOf = ([cx, cy]: Cell) => ({ lng: (cx + 0.5) * CELL.lng, lat: (cy + 0.5) * CELL.lat });

/** 地点を原点にした平面の距離 (m)。数 km の範囲なので正距円筒で近似する */
const distance = (a: { lng: number; lat: number }, b: { lng: number; lat: number }) =>
  Math.hypot((a.lng - b.lng) * mPerDegLng(a.lat), (a.lat - b.lat) * M_PER_DEG_LAT);

/**
 * 250m メッシュの中心から隅までの距離 (m) の上限。南の端 (北緯 20 度) で 200m。位置が地点から r m 以内の店は、
 * 中心が r + この値以内のメッシュにある
 */
export const HALF_DIAGONAL_M = 200;

/** 中心が地点から radius m 以内にある 250m メッシュ */
export const cellsWithin = (center: { lng: number; lat: number }, radius: number): Cell[] => {
  const span = radius / M_PER_DEG_LAT;
  if (outsideMeshLatitudes(center.lat - span, center.lat + span)) return [];
  const [cx, cy] = cellOf(center.lng, center.lat);
  const nx = Math.ceil(radius / (CELL.lng * mPerDegLng(center.lat))) + 1;
  const ny = Math.ceil(radius / (CELL.lat * M_PER_DEG_LAT)) + 1;
  return Array.from({ length: 2 * ny + 1 }, (_, j) =>
    Array.from({ length: 2 * nx + 1 }, (_, i): Cell => [cx + i - nx, cy + j - ny]),
  )
    .flat()
    .filter((c) => {
      const at = centerOf(c);
      return inMeshGrid(at) && distance(at, center) <= radius;
    });
};

/**
 * The rows of meshes within radius m of the center of a mesh in row cy: the meshes in row y whose centers are within
 * the radius are those up to `half` columns to either side
 */
const reachOf = (cy: number, radius: number): { y: number; half: number }[] => {
  const at = centerOf([0, cy]);
  const n = Math.ceil(radius / (CELL.lat * M_PER_DEG_LAT));
  return Array.from({ length: 2 * n + 1 }, (_, j) => cy + j - n).flatMap((y) => {
    const center = centerOf([0, y]);
    const dy = distance(center, at);
    if (dy > radius) return [];
    return [{ y, half: Math.floor(halfWidth(radius, dy) / (CELL.lng * mPerDegLng(center.lat))) }];
  });
};

/** Half the width (m) of a circle at dy m from its center */
const halfWidth = (radius: number, dy: number) => Math.sqrt(radius ** 2 - dy ** 2);

/** The number of values below x in an ascending list */
const countBelow = (sorted: number[], x: number): number => {
  let [lo, hi] = [0, sorted.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Running totals, starting from 0 */
const runningTotals = (values: number[]): number[] => {
  const totals = [0];
  for (const v of values) totals.push(totals[totals.length - 1] + v);
  return totals;
};

export type SaturationMesh = {
  rank: number;
  mesh_code: string;
  latitude: number;
  longitude: number;
  demand: number;
  stores: number;
  per_store: number | null;
  per_store_after_entry: number;
  national_ratio: number | null;
};

export type SaturationOptions = {
  /** 並べる 250m メッシュ (範囲の中に中心があるもの) */
  targets: Cell[];
  catchment: number;
  minDemand: number;
  /** 全国の 1 店あたりの需要。業種の店が全国に無ければ null */
  nationalPerStore: number | null;
};

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;

/** 範囲の中に中心がある 250m メッシュ。範囲の外接矩形のメッシュから、中心が範囲に入るものを残す */
export const cellsInside = (area: MultiPolygon): Cell[] => {
  if (outsideMeshGrid(area)) return [];
  const points = area.coordinates.flat(2);
  const [x0, x1] = [Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[0]))];
  const [y0, y1] = [Math.min(...points.map((p) => p[1])), Math.max(...points.map((p) => p[1]))];
  const [cx0, cy0] = cellOf(x0, y0);
  const [cx1, cy1] = cellOf(x1, y1);
  const inside = insideOf(area);
  return Array.from({ length: cy1 - cy0 + 1 }, (_, j) =>
    Array.from({ length: cx1 - cx0 + 1 }, (_, i): Cell => [cx0 + i, cy0 + j]),
  )
    .flat()
    .filter((c) => {
      const { lng, lat } = centerOf(c);
      return inMeshGrid({ lng, lat }) && inside([lng, lat]);
    });
};

/** 範囲の中に位置がある店の数 (count_weight の合計を整数に丸めたもの) */
export const storesIn = (stores: Store[], area: MultiPolygon): number => {
  const inside = insideOf(area);
  return Math.round(weightOf(stores.filter((s) => inside([s.longitude, s.latitude]))));
};

/**
 * 並べるメッシュの商圏にかかる 250m メッシュのコード (需要と店を読むメッシュ)。位置が catchment m 以内の店は、
 * 中心が catchment + 対角線の半分以内のメッシュにある
 */
export const catchmentCodes = (targets: Cell[], catchment: number): string[] => {
  // The columns to read, by row. A Set per row merges the overlaps of neighboring targets
  const columns = new Map<number, Set<number>>();
  for (const [cy, row] of Map.groupBy(targets, ([, y]) => y))
    for (const { y, half } of reachOf(cy, catchment + HALF_DIAGONAL_M)) {
      const read = columns.get(y) ?? new Set<number>();
      columns.set(y, read);
      // Neighbors in a row share most columns, so start after the last one added
      let next = -Infinity;
      for (const cx of row.map(([x]) => x).toSorted((p, q) => p - q)) {
        for (let x = Math.max(next, cx - half); x <= cx + half; x++) read.add(x);
        next = cx + half + 1;
      }
    }
  return [...columns].flatMap(([y, xs]) =>
    [...xs].flatMap((x): string[] => (inMeshGrid(centerOf([x, y])) ? [meshCode([x, y], 250)] : [])),
  );
};

/** Demand within catchment m of a point, its stores, and the demand per store with and without one more store */
export type SaturationValue = {
  demand: number;
  stores: number;
  per_store: number | null;
  per_store_after_entry: number;
  national_ratio: number | null;
};

type Measure = (at: { lng: number; lat: number }) => SaturationValue;

/** The ratios use the sum of count_weight as is; only the returned number of stores is rounded */
const valueOf = (
  demand: number,
  weight: number,
  nationalPerStore: number | null,
): SaturationValue => {
  // Running totals leave tiny floating-point errors, so drop them before dividing
  const stores = round(weight, 6);
  const after = demand / (stores + 1);
  const count = Math.round(stores);
  return {
    demand: Math.round(demand),
    stores: count,
    per_store: count ? Math.round(demand / stores) : null,
    per_store_after_entry: Math.round(after),
    national_ratio: nationalPerStore ? round(after / nationalPerStore, 2) : null,
  };
};

/** Larger demand per store after entry first, then larger demand */
const byNeed = (a: SaturationValue, b: SaturationValue) =>
  b.per_store_after_entry - a.per_store_after_entry || b.demand - a.demand;

/**
 * Evaluates demand ÷ (stores + 1) at any point. Demand is the sum over the 250m meshes whose centers are within
 * catchment m of the point; stores are those located within catchment m
 */
const measureOf = (
  catchment: number,
  nationalPerStore: number | null,
  demand: Map<string, number | null>,
  stores: Store[],
): Measure => {
  const key = ([cx, cy]: Cell) => `${cx},${cy}`;
  const storesByCell = Map.groupBy(stores, (s) => key(cellOf(s.longitude, s.latitude)));
  return (at) => {
    // Meshes the catchment circle touches. Stores in a mesh lie within half its diagonal of its center
    const around = cellsWithin(at, catchment + HALF_DIAGONAL_M);
    const d = around
      .filter((n) => distance(centerOf(n), at) <= catchment)
      .reduce((s, n) => s + (demand.get(meshCode(n, 250)) ?? 0), 0);
    const s = weightOf(
      around
        .flatMap((n) => storesByCell.get(key(n)) ?? [])
        .filter((p) => distance({ lng: p.longitude, lat: p.latitude }, at) <= catchment),
    );
    return valueOf(d, s, nationalPerStore);
  };
};

/**
 * Demand within catchment m of the center of a mesh. The meshes within the radius are one run of columns per row, so
 * each run is the difference of two running totals instead of a sum over its meshes
 */
const demandAround = (catchment: number, demand: Map<string, number | null>) => {
  const cells = [...demand].map(([code, value]) => ({ cell: cellOfCode(code), value: value ?? 0 }));
  const rows = new Map(
    [...Map.groupBy(cells, ({ cell }) => cell[1])].map(([y, row]) => {
      const sorted = row.toSorted((a, b) => a.cell[0] - b.cell[0]);
      return [
        y,
        { xs: sorted.map((r) => r.cell[0]), totals: runningTotals(sorted.map((r) => r.value)) },
      ] as const;
    }),
  );
  const reaches = new Map<number, ReturnType<typeof reachOf>>();
  return ([cx, cy]: Cell): number => {
    const reach = reaches.get(cy) ?? reachOf(cy, catchment);
    reaches.set(cy, reach);
    return reach.reduce((sum, { y, half }) => {
      const row = rows.get(y);
      if (!row) return sum;
      const upTo = (x: number) => row.totals[countBelow(row.xs, x)];
      return sum + upTo(cx + half + 1) - upTo(cx - half);
    }, 0);
  };
};

/**
 * The sum of count_weight of the stores within catchment m of the center of each target. A store reaches one run of columns per row, so
 * it is added where the run starts and taken off where it ends, and the running totals of the row are the counts
 */
const storesAround = (catchment: number, targets: Cell[], stores: Store[]) => {
  const rows = [...Map.groupBy(targets, ([, y]) => y)].map(([y, row]) => {
    const xs = row.map(([x]) => x).toSorted((a, b) => a - b);
    return [y, { xs, changes: xs.map(() => 0) }] as const;
  });
  const byRow = new Map(rows);
  const n = Math.ceil(catchment / (CELL.lat * M_PER_DEG_LAT));
  for (const { longitude: lng, latitude: lat, count_weight: weight } of stores) {
    const cy = cellOf(lng, lat)[1];
    for (let y = cy - n; y <= cy + n; y++) {
      const row = byRow.get(y);
      const dy = Math.abs(centerOf([0, y]).lat - lat) * M_PER_DEG_LAT;
      if (!row || dy > catchment) continue;
      const dLng = halfWidth(catchment, dy) / mPerDegLng(lat);
      const start = countBelow(row.xs, Math.ceil((lng - dLng) / CELL.lng - 0.5));
      const end = countBelow(row.xs, Math.floor((lng + dLng) / CELL.lng - 0.5) + 1);
      if (start >= end) continue;
      row.changes[start] += weight;
      if (end < row.changes.length) row.changes[end] -= weight;
    }
  }
  const counts = new Map(
    rows.map(([y, { xs, changes }]) => {
      const totals = runningTotals(changes);
      return [y, new Map(xs.map((x, i) => [x, totals[i + 1]]))];
    }),
  );
  return ([cx, cy]: Cell): number => counts.get(cy)?.get(cx) ?? 0;
};

/**
 * targets の 250m メッシュを、中心から catchment m 以内の需要 ÷ (店の数 + 1) の大きい順に並べる。
 * 需要は中心が catchment m 以内にあるメッシュの値の合計、店は位置が catchment m 以内にある数。
 * 並べるのは profile.indicators_by_mesh_250m に行のある (人か店のある) メッシュで、需要が minDemand 未満のものは外す
 */
export const rankSaturation = (
  { targets, catchment, minDemand, nationalPerStore }: SaturationOptions,
  demand: Map<string, number | null>,
  stores: Store[],
): SaturationMesh[] => {
  const listed = targets.filter((c) => demand.has(meshCode(c, 250)));
  const demandOf = demandAround(catchment, demand);
  const storesOf = storesAround(catchment, listed, stores);
  return listed
    .map((c) => {
      const at = centerOf(c);
      return {
        rank: 0,
        mesh_code: meshCode(c, 250),
        latitude: round(at.lat, 6),
        longitude: round(at.lng, 6),
        ...valueOf(demandOf(c), storesOf(c), nationalPerStore),
      };
    })
    .filter((m) => m.demand >= minDemand)
    .toSorted((a, b) => byNeed(a, b) || a.mesh_code.localeCompare(b.mesh_code))
    .map((m, i) => ({ ...m, rank: i + 1 }));
};

/** The 250m meshes to read for points: those whose centers are within catchment + half a diagonal of a point */
export const pointCodes = (points: { lng: number; lat: number }[], catchment: number): string[] => [
  ...new Set(
    points.flatMap((p) => cellsWithin(p, catchment + HALF_DIAGONAL_M).map((n) => meshCode(n, 250))),
  ),
];

export type PointSaturation = SaturationValue & {
  /** Rank among the points with demand of at least minDemand, by per_store_after_entry. null below minDemand */
  rank: number | null;
};

/**
 * Evaluates the same value as rankSaturation at each point (a town's center, a candidate site...), in the order given.
 * Points below minDemand stay in the list with rank null, so the result lines up with the input
 */
export const saturationAt = (
  points: { lng: number; lat: number }[],
  { catchment, minDemand, nationalPerStore }: Omit<SaturationOptions, "targets">,
  demand: Map<string, number | null>,
  stores: Store[],
): PointSaturation[] => {
  const measure = measureOf(catchment, nationalPerStore, demand, stores);
  const values = points.map((p) => measure(p));
  const ranks = new Map(
    values
      .map((v, i) => ({ v, i }))
      .filter(({ v }) => v.demand >= minDemand)
      .toSorted((a, b) => byNeed(a.v, b.v) || a.i - b.i)
      .map(({ i }, r) => [i, r + 1]),
  );
  return values.map((v, i) => ({ rank: ranks.get(i) ?? null, ...v }));
};

const num = (v: unknown) => (v == null ? null : Number(v));

/** Queria のデータセットの最新のバージョンの、/v1/saturation が読む 3 つの表 */
export const fromSaturationDataset = (dataset: string, origin: DataOrigin = {}): LoadSaturation => {
  const store = datasetStore(dataset, origin);
  const load = (v: Version): SaturationTable => {
    const files = (table: string) => {
      const found = tableFiles(v, table);
      if (!found) throw new Unavailable(`${table} is missing`);
      return found;
    };
    return {
      version: versionName(dataset.split("/").at(-1)!, v),
      demand: async (codes, demand) => {
        const column = `census_${demand}`;
        const rows = await readRows<{ mesh_code: string } & Record<string, unknown>>(
          store,
          files(MESH_TABLE),
          codes,
          ["mesh_code", column],
          "span",
        );
        return new Map(rows.map((r) => [r.mesh_code, num(r[column])]));
      },
      stores: async (codes, industries) => {
        // 2 桁は中分類 (industry_code)、4 桁は細分類 (industry_detail_code) と比べる
        const wanted = new Set(industries);
        const rows = await readRows<Store & Record<string, unknown>>(
          store,
          files(FACILITY_TABLE),
          codes,
          [
            "mesh_code",
            "longitude",
            "latitude",
            "industry_code",
            "industry_detail_code",
            "count_weight",
          ],
          "span",
          (r) => wanted.has(String(r.industry_code)) || wanted.has(String(r.industry_detail_code)),
        );
        return rows.map(({ mesh_code, longitude, latitude, count_weight }) => ({
          mesh_code,
          longitude,
          latitude,
          count_weight,
        }));
      },
      industries: async (codes) => {
        const rows = (
          await Promise.all(
            files(INDUSTRY_TABLE).map(async (f) =>
              readParquetRows<Record<string, unknown>>(await openParquet(store, f)),
            ),
          )
        ).flat();
        return new Map(
          rows
            .filter((r) => codes?.includes(String(r.industry_code)) ?? true)
            .map((row): [string, Industry] => [
              String(row.industry_code),
              {
                industry_code: String(row.industry_code),
                industry_name: String(row.industry_name),
                facility_count: Number(row.facility_count),
                ...(Object.fromEntries(DEMANDS.map((d) => [d, Number(row[d])])) as Record<
                  Demand,
                  number
                >),
              },
            ]),
        );
      },
    };
  };
  const followed = follow(store, load, "latest", [MESH_TABLE, FACILITY_TABLE, INDUSTRY_TABLE]);
  return async (waitUntil) => (await followed(waitUntil)).value;
};
