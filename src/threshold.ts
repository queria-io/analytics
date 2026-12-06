// 限界値商圏。範囲を広げると増える値 (人口など) が目標に届く、最小の分数か半径を探す
import type { MeshRow, MeshTable } from "./stats";

/**
 * from より後ろ (from+1〜max) の段のうち、valueAt が target に届く最小の段。範囲は段とともに広がり、値は減らないので、
 * 1・2・4・8… と倍にして届く段を見つけてから、その手前との間を二分探索する。from は届かないと分かっている段で、
 * その倍から始める。max でも届かなければ undefined
 */
export const firstReaching = async (
  max: number,
  target: number,
  valueAt: (step: number) => Promise<number>,
  from = 0,
): Promise<number | undefined> => {
  const up = async (lo: number, step: number): Promise<[number, number] | undefined> => {
    if ((await valueAt(step)) >= target) return [lo, step];
    return step >= max ? undefined : up(step, Math.min(max, step * 2));
  };
  const found = from >= max ? undefined : await up(from, Math.min(max, Math.max(1, from * 2)));
  if (!found) return undefined;
  const narrow = async (lo: number, hi: number): Promise<number> => {
    if (hi - lo <= 1) return hi;
    const mid = Math.floor((lo + hi) / 2);
    return (await valueAt(mid)) >= target ? narrow(lo, mid) : narrow(mid, hi);
  };
  return narrow(...found);
};

/**
 * 読んだメッシュの行を覚えておき、まだ読んでいないメッシュだけを読む。広げた範囲は前の範囲を含むので、読み直しが無い。
 * withPercentile が true ならパーセンタイルの列も読む (最後に meshes を返すとき)
 */
export const cachedRows = (table: MeshTable, withPercentile = false) => {
  const read = new Map<string, MeshRow | undefined>();
  return async (codes: string[]): Promise<MeshRow[]> => {
    const missing = codes.filter((c) => !read.has(c));
    const rows = await table.rows(missing, withPercentile);
    for (const c of missing) read.set(c, undefined);
    for (const r of rows) read.set(r.mesh_code, r);
    return codes.flatMap((c) => read.get(c) ?? []);
  };
};
