// 範囲の端の 250m メッシュの人口を、面積でなく住宅のある位置で分ける。area_profile の building_population_share_11〜44
// (メッシュを縦横 4 つずつに分けた 16 マスごとの、建物の推計人口の割合) に、範囲がマスを覆う割合を掛けて足す
import type { MeshShare, MultiPolygon } from "@queria-io/routes";

import { CELL_SHARE_COLUMNS, CELLS } from "./columns";
import type { MeshRow } from "./stats";

/** 1 度あたりのマスの数。マスは経度 1/1280 度・緯度 1/1920 度 (約 62.5m) */
const PER_LNG = 1280;
const PER_LAT = 1920;

/** 番号 (1=南西 2=南東 3=北西 4=北東) の並びを、南西の角からの列と行にする。各桁が 1 つ前の区画を 2 つに分ける */
const offsetOf = (digits: string): [x: number, y: number] =>
  [...digits].reduce<[number, number]>(
    ([x, y], d) => [x * 2 + ((Number(d) - 1) & 1), y * 2 + ((Number(d) - 1) >> 1)],
    [0, 0],
  );

const OFFSETS = CELLS.map(offsetOf);

/** 250m メッシュの南西の角のマス。メッシュコードは 1 次 (緯度 2 桁・経度 2 桁)・2 次・3 次・500m・250m の順 */
const cornerOf = (code: string): [x: number, y: number] => {
  const [lat, lng] = [Number(code.slice(0, 2)), Number(code.slice(2, 4)) + 100];
  const [y2, x2, y3, x3] = Array.from(code.slice(4, 8), Number);
  const [x, y] = offsetOf(code.slice(8));
  return [(((lng * 8 + x2) * 10 + x3) * 4 + x) * 4, (((lat * 8 + y2) * 10 + y3) * 4 + y) * 4];
};

/**
 * マスを範囲が覆う割合 (0〜1) を返す関数。辺ごとに、マスの中で辺より西にある面積を高さの符号つきで足し、
 * 行を東から累計する。外周と穴は向きが逆なので、穴の分は引かれる
 */
const coverageOf = (area: MultiPolygon) => {
  const rings = area.coordinates
    .flat()
    .map((ring) => ring.map(([x, y]) => [x * PER_LNG, y * PER_LAT] as const));
  const bound = (axis: 0 | 1, pick: (a: number, b: number) => number) =>
    rings.reduce((m, ring) => ring.reduce((n, p) => pick(n, p[axis]), m), rings[0][0][axis]);
  // 西の端の辺は 1 つ西のマスにも足すので、1 列空ける
  const [x0, y0] = [Math.floor(bound(0, Math.min)) - 1, Math.floor(bound(1, Math.min))];
  const width = Math.floor(bound(0, Math.max)) - x0 + 1;
  const height = Math.floor(bound(1, Math.max)) - y0 + 1;
  const covered = new Float32Array(width * height);

  /** 1 つの行の中の辺の一部 */
  const addRow = (row: number, ax: number, ay: number, bx: number, by: number) => {
    const slope = (by - ay) / (bx - ax);
    const [west, east] = ax < bx ? [ax, bx] : [bx, ax];
    for (let x = Math.floor(west); x <= Math.floor(east); x++) {
      const [from, to] = [Math.max(west, x), Math.min(east, x + 1)];
      const dy = east === west ? by - ay : (to - from) * Math.abs(slope) * Math.sign(by - ay);
      const part = (from + to) / 2 - x;
      covered[row * width + x] += dy * part;
      covered[row * width + x - 1] += dy * (1 - part);
    }
  };
  for (const ring of rings) {
    for (let i = 0; i + 1 < ring.length; i++) {
      const [ax, ay, bx, by] = [
        ring[i][0] - x0,
        ring[i][1] - y0,
        ring[i + 1][0] - x0,
        ring[i + 1][1] - y0,
      ];
      if (ay === by) continue;
      const xAt = (y: number) =>
        y === ay ? ax : y === by ? bx : ax + ((y - ay) * (bx - ax)) / (by - ay);
      const [south, north] = ay < by ? [ay, by] : [by, ay];
      for (let y = Math.floor(south); y < north; y++) {
        const [from, to] = [Math.max(south, y), Math.min(north, y + 1)];
        if (ay < by) addRow(y, xAt(from), from, xAt(to), to);
        else addRow(y, xAt(to), to, xAt(from), from);
      }
    }
  }
  for (let y = 0; y < height; y++)
    for (let i = (y + 1) * width - 2; i >= y * width; i--) covered[i] += covered[i + 1];

  return (x: number, y: number) => {
    const [cx, cy] = [x - x0, y - y0];
    return cx < 0 || cy < 0 || cx >= width || cy >= height
      ? 0
      : Math.min(1, Math.max(0, covered[cy * width + cx]));
  };
};

/**
 * メッシュの人口のうち範囲に入る割合。丸ごと入るメッシュは 1、端のメッシュは建物の推計人口のある位置で決める。
 * 推計人口のある建物が無いメッシュは、重なる面積の割合 (shares) のまま返す
 */
export const populationShares = (
  shares: MeshShare[],
  rows: MeshRow[],
  area: MultiPolygon,
): MeshShare[] => {
  if (shares.every((s) => s.share >= 1)) return shares;
  const byCode = new Map(rows.map((r) => [r.mesh_code, r]));
  const coverage = coverageOf(area);
  return shares.map((mesh) => {
    const row = mesh.share < 1 ? byCode.get(mesh.code) : undefined;
    // 割合は小数第 3 位で丸めてあり、合計が 1 からわずかにずれるので、合計で割る
    const weights = CELL_SHARE_COLUMNS.map((c) => row?.[c] ?? 0).map(Number);
    const total = weights.reduce((a, b) => a + b, 0);
    if (total === 0) return mesh;
    const [x, y] = cornerOf(mesh.code);
    const inside = weights.reduce(
      (s, w, i) => (w ? s + w * coverage(x + OFFSETS[i][0], y + OFFSETS[i][1]) : s),
      0,
    );
    return { code: mesh.code, share: inside / total };
  });
};
