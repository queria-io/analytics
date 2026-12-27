// stats を数える範囲。円 (中心と半径) と、利用者が渡す GeoJSON の多角形を、到達圏と同じ MultiPolygon
// (外周は反時計回り、穴は時計回り) にする
import { type Cell, meshCell, type MultiPolygon } from "@queria-io/routes";

// routes の meshCode は 1 次メッシュの緯度 (40 分単位) と経度 (東経 − 100) を
// ゼロ埋めせずに連結する。どちらも 2 桁になるセルだけが 10 桁の 250m コードを持つ。
const WEST = 110;
const EAST = 180;
const SOUTH = (10 * 40) / 60;
const NORTH = (100 * 40) / 60;

export const outsideMeshLatitudes = (south: number, north: number) =>
  north < SOUTH || south >= NORTH;

export const inMeshGrid = ({ lng, lat }: { lng: number; lat: number }) =>
  lng >= WEST && lng < EAST && lat >= SOUTH && lat < NORTH;

export const outsideMeshGrid = (area: MultiPolygon) => {
  const points = area.coordinates.flat(2);
  return (
    points.every(([lng]) => lng < WEST) ||
    points.every(([lng]) => lng >= EAST) ||
    points.every(([, lat]) => lat < SOUTH) ||
    points.every(([, lat]) => lat >= NORTH)
  );
};

type Ring = [number, number][];

/** 地球半径 (m)。queria.io の SQL の関数 trade_area_* (DuckDB の ST_Distance_Sphere) と同じ値 */
const EARTH_RADIUS_M = 6371000;
/** 円の頂点の数。trade_area_* と同じ */
const CIRCLE_VERTICES = 64;

const round7 = (x: number) => Math.round(x * 1e7) / 1e7;

/** 環の符号つき面積の 2 倍。反時計回りなら正 */
const area2 = (ring: Ring) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

/** 環を閉じ、向きを外周は反時計回り・穴は時計回りにそろえる */
const orient = (ring: Ring, outer: boolean): Ring => {
  const [first, last] = [ring[0], ring.at(-1)!];
  const closed: Ring = first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
  return area2(closed) > 0 === outer ? closed : closed.toReversed();
};

/**
 * 中心から半径 radiusM の円。球面上で中心から 64 方位に radiusM 進んだ点を結び、1e-7 度に丸める。
 * queria.io の trade_area_* の円と同じ頂点になる
 */
export const circle = (lng: number, lat: number, radiusM: number): MultiPolygon => {
  const [lat1, lng1, d] = [(lat * Math.PI) / 180, (lng * Math.PI) / 180, radiusM / EARTH_RADIUS_M];
  const ring = Array.from({ length: CIRCLE_VERTICES + 1 }, (_, i): [number, number] => {
    const b = (2 * Math.PI * (i % CIRCLE_VERTICES)) / CIRCLE_VERTICES;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b),
    );
    const lng2 =
      lng1 +
      Math.atan2(
        Math.sin(b) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
      );
    return [round7((lng2 * 180) / Math.PI), round7((lat2 * 180) / Math.PI)];
  });
  return { type: "MultiPolygon", coordinates: [[orient(ring, true)]] };
};

type Geometry =
  | { type: "Polygon"; coordinates: Ring[] }
  | { type: "MultiPolygon"; coordinates: Ring[][] };
type Feature = { type: "Feature"; geometry: Geometry };
export type AreaInput = Geometry | Feature | { type: "FeatureCollection"; features: Feature[] };

/** 渡された多角形を MultiPolygon にする。各多角形の最初の環を外周、残りを穴とする */
export const toMultiPolygon = (input: AreaInput): MultiPolygon => {
  if (input.type === "FeatureCollection")
    return {
      type: "MultiPolygon",
      coordinates: input.features.flatMap(({ geometry }) => toMultiPolygon(geometry).coordinates),
    };
  if (input.type === "Feature") return toMultiPolygon(input.geometry);
  const polygons = input.type === "Polygon" ? [input.coordinates] : input.coordinates;
  return {
    type: "MultiPolygon",
    coordinates: polygons.map((rings) => rings.map((ring, i) => orient(ring, i === 0))),
  };
};

/** 範囲の外接矩形に入る 250m メッシュの数。読む行の上限をこれで見る */
export const boundingMeshes = (area: MultiPolygon): number => {
  const points = area.coordinates.flat(2);
  if (!points.length) return 0;
  const { lng, lat } = meshCell(250);
  const span = (i: 0 | 1, size: number) => {
    const [min, max] = points.reduce(
      ([lo, hi], p) => [Math.min(lo, p[i]), Math.max(hi, p[i])],
      [Infinity, -Infinity],
    );
    return Math.floor(max / size) - Math.floor(min / size) + 1;
  };
  return span(0, lng) * span(1, lat);
};

/** 範囲の頂点の数 */
export const vertices = (area: MultiPolygon): number => area.coordinates.flat(2).length;

/** 辺の交差を調べる組の数の上限。南北に長い辺ばかりの多角形などで、調べる手間が膨らむのを止める */
const CHECK_LIMIT = 2e7;

type Seg = { ring: number; i: number; n: number; a: [number, number]; b: [number, number] };

const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
  Math.sign((a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]));

/** 2 本の辺が交わるか、一直線上で長さを持って重なるか。端の点が触れるだけなら交わらないとする */
const intersects = (p: Seg, q: Seg) => {
  const [d1, d2, d3, d4] = [
    cross(q.a, q.b, p.a),
    cross(q.a, q.b, p.b),
    cross(p.a, p.b, q.a),
    cross(p.a, p.b, q.b),
  ];
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  if (d1 !== 0 || d2 !== 0) return false;
  // 一直線上: 長いほうの軸に射影して、重なりが長さを持つか
  const axis = Math.abs(p.b[0] - p.a[0]) >= Math.abs(p.b[1] - p.a[1]) ? 0 : 1;
  const [p0, p1] = [p.a[axis], p.b[axis]].sort((x, y) => x - y);
  const [q0, q1] = [q.a[axis], q.b[axis]].sort((x, y) => x - y);
  return Math.min(p1, q1) - Math.max(p0, q0) > 0;
};

/** 同じ環の隣り合う辺 (端の点を共有するのが当たり前の組) */
const adjacent = (p: Seg, q: Seg) =>
  p.ring === q.ring && ((p.i + 1) % p.n === q.i || (q.i + 1) % q.n === p.i);

/** 環の偶奇で点が環の中にあるか */
const inRing = (ring: Ring, [px, py]: [number, number]) =>
  ring.reduce((o, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return y > py !== ny > py && px < ((nx - x) * (py - y)) / (ny - y) + x ? !o : o;
  }, false);

/** 点が環の辺の上にあるか */
const onRing = (ring: Ring, [px, py]: [number, number]) =>
  ring.some((a, i) => {
    const b = ring[(i + 1) % ring.length];
    return (
      cross(a, b, [px, py]) === 0 &&
      px >= Math.min(a[0], b[0]) &&
      px <= Math.max(a[0], b[0]) &&
      py >= Math.min(a[1], b[1]) &&
      py <= Math.max(a[1], b[1])
    );
  });

/**
 * 範囲の形の誤り。按分 (meshShares) は環の符号つき面積を足し、施設は偶奇で数えるので、多角形どうしの重なり・
 * 自己交差・外周の外の穴があると 2 つの数え方が食い違う。辺どうしが交わらないことを、外接矩形の格子に辺を振り分けて
 * 同じマスの組だけで調べ、交わらなければ穴が外周の中にあり、多角形どうしが含み合わないことを、相手の辺の上に無い点 1 つで調べる
 */
export const shapeError = (area: MultiPolygon): string | undefined => {
  const rings = area.coordinates.flatMap((polygon, p) =>
    polygon.map((ring, k) => ({ ring: ring.slice(0, -1), polygon: p, outer: k === 0 })),
  );
  const segs: Seg[] = rings.flatMap(({ ring }, r) =>
    ring.map((a, i) => ({ ring: r, i, n: ring.length, a, b: ring[(i + 1) % ring.length] })),
  );
  if (!segs.length) return undefined;
  const xs = segs.map((s) => s.a[0]);
  const ys = segs.map((s) => s.a[1]);
  const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
  const side = Math.max(1, Math.ceil(Math.sqrt(segs.length)));
  const [w, h] = [(Math.max(...xs) - x0) / side || 1, (Math.max(...ys) - y0) / side || 1];
  const cellOf = (v: number, o: number, size: number) =>
    Math.min(side - 1, Math.floor((v - o) / size));
  const cells = new Map<number, Seg[]>();
  let work = 0;
  for (const s of segs) {
    const [cx0, cx1] = [s.a[0], s.b[0]].map((v) => cellOf(v, x0, w)).sort((a, b) => a - b);
    const [cy0, cy1] = [s.a[1], s.b[1]].map((v) => cellOf(v, y0, h)).sort((a, b) => a - b);
    work += (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
    if (work > CHECK_LIMIT) return "area: the polygon is too complex. Use fewer vertices";
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cy = cy0; cy <= cy1; cy++) {
        const list = cells.get(cx * side + cy);
        if (list) list.push(s);
        else cells.set(cx * side + cy, [s]);
      }
  }
  for (const list of cells.values()) {
    work += (list.length * (list.length - 1)) / 2;
    if (work > CHECK_LIMIT) return "area: the polygon is too complex. Use fewer vertices";
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++)
        if (!adjacent(list[i], list[j]) && intersects(list[i], list[j]))
          return "area: edges intersect or overlap. Avoid overlapping polygons and self-intersecting rings";
  }
  // 辺が交わらないので、環どうしは含むか離れているかのどちらか。点 1 つで調べる。角や辺で触れるだけの環もあるので、
  // 相手の辺の上に無い頂点を選び、頂点がどれも相手の辺の上にあるときは辺の中点から選ぶ
  const boxes = rings.map(({ ring }) =>
    ring.reduce(
      ([a, b, c, d], [x, y]) => [Math.min(a, x), Math.min(b, y), Math.max(c, x), Math.max(d, y)],
      [Infinity, Infinity, -Infinity, -Infinity],
    ),
  );
  const middles = (ring: Ring): Ring =>
    ring.map(([x, y], i) => {
      const [nx, ny] = ring[(i + 1) % ring.length];
      return [(x + nx) / 2, (y + ny) / 2];
    });
  const contains = (r: number, s: number) => {
    const [a, b, c, d] = boxes[r];
    const [e, f, g, h] = boxes[s];
    if (e > c || g < a || f > d || h < b) return false;
    const [outer, inner] = [rings[r].ring, rings[s].ring];
    const off = (p: [number, number]) => !onRing(outer, p);
    const at = inner.find(off) ?? middles(inner).find(off);
    return at !== undefined && inRing(outer, at);
  };
  for (let s = 0; s < rings.length; s++) {
    const { polygon, outer } = rings[s];
    const outerOf = rings.findIndex((x) => x.polygon === polygon && x.outer);
    if (!outer && !contains(outerOf, s)) return "area: a hole lies outside its outer ring";
    // 外周は、ほかの多角形の塗られた部分 (外周の中で、穴の外) に入ってはいけない
    const covered = rings.reduce(
      (odd, x, r) => (x.polygon !== polygon && contains(r, s) ? !odd : odd),
      false,
    );
    if (outer && covered) return "area: polygons overlap";
  }
  return undefined;
};

/**
 * 250m メッシュ (4 分の 1 地域メッシュ) のコード (10 桁) の南西の端。緯度は 1 次 40 分・2 次 5 分・3 次 30 秒・500m 15 秒・
 * 250m 7.5 秒、経度は 1 次 1 度・2 次 7 分 30 秒・3 次 45 秒・500m 22.5 秒・250m 11.25 秒の和。
 * 500m・250m の位置は 1=南西 2=南東 3=北西 4=北東
 */
const southWest = (code: string): [number, number] => {
  const d = (i: number, n = 1) => Number(code.slice(i, i + n));
  const lat =
    d(0, 2) / 1.5 + d(4) / 12 + d(6) / 120 + (d(8) > 2 ? 1 / 240 : 0) + (d(9) > 2 ? 1 / 480 : 0);
  const lng =
    100 +
    d(2, 2) +
    d(5) / 8 +
    d(7) / 80 +
    (d(8) % 2 === 0 ? 1 / 160 : 0) +
    (d(9) % 2 === 0 ? 1 / 320 : 0);
  return [lng, lat];
};

/** 250m メッシュのコードの、meshCell(250) の格子での位置 (meshCode の逆) */
export const cellOfCode = (code: string): Cell => {
  const [lng, lat] = southWest(code);
  const { lng: w, lat: h } = meshCell(250);
  return [Math.round(lng / w), Math.round(lat / h)];
};

/** 250m メッシュのコードの四角を並べた MultiPolygon。市区町村のメッシュを範囲にするときに使う */
export const meshSquares = (codes: string[]): MultiPolygon => ({
  type: "MultiPolygon",
  coordinates: codes.map((code) => {
    const [w, s] = southWest(code);
    const [e, n] = [w + 1 / 320, s + 1 / 480];
    return [
      [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ],
    ];
  }),
});
