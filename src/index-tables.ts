// sdb deploy が R2 に置いた索引 (sdb.config.ts) から、/v1/stats・/v1/threshold・/v1/saturation の表を読む。
// 索引は行をメッシュコードの順に並べた 1 つのファイルで、隣り合うメッシュは 1 回の範囲読みでまとめて読む。
// 使用中のバージョンは Worker のデプロイと別に切り替わる
import { createClient, loadManifest, type Manifest } from "static-db-builder/client";

import { Unavailable } from "./api/errors";
import type { SaturationTable } from "./saturation";
import { search } from "./sdb.generated";
import type { MeshTable } from "./stats";

/** sdb deploy が R2 に置いたファイルを読む */
export type IndexFiles = {
  files: (path: string) => Promise<ArrayBuffer | null>;
  range: (path: string, offset: number, length: number) => Promise<ArrayBuffer>;
};

export const bucketFiles = (bucket: R2Bucket): IndexFiles => ({
  files: async (path) => (await bucket.get(path))?.arrayBuffer() ?? null,
  range: async (path, offset, length) => {
    const object = await bucket.get(path, { range: { offset, length } });
    if (!object) throw new Error(`missing ${path}`);
    return object.arrayBuffer();
  },
});

/** 使用中のバージョンをこの間隔 (ミリ秒) で確かめる */
const MAX_AGE = 60_000;

const connect = (io: IndexFiles, manifest: Manifest) => createClient(search, { ...io, manifest });
type Client = Awaited<ReturnType<typeof connect>>;
type Opened = Required<MeshTable> & SaturationTable;

/** データセットのバージョンの名前 (src/api/dataset.ts の versionName と同じ形) */
const versionOf = ({ sourceVersion, sourceCreatedAt }: Manifest): string =>
  `area_profile-${sourceCreatedAt?.slice(0, 10).replaceAll("-", "")}-${sourceVersion.slice(0, 8)}`;

const tablesOf = (db: Client, version: string): Opened => ({
  version,
  rows: (codes) => db.meshes.byMesh.many(codes),
  points: (codes) => db.facilities.byMesh.many(codes),
  ages: (codes) => db.small_areas.byMesh.many(codes),
  cityMeshes: async (city) => (await db.city_meshes.byCity(city)).map((r) => r.mesh_code),
  conditions: (codes) => db.conditions.byMesh.many(codes),
  smallAreaConditions: (city) => db.small_area_conditions.byCity(city),
  demand: async (codes, demand) =>
    new Map((await db.demands.byMesh.many(codes)).map((r) => [r.mesh_code, r[`census_${demand}`]])),
  stores: async (codes, industries) => {
    // 2 桁は中分類 (industry_code)、4 桁は細分類 (industry_detail_code) と比べる
    const wanted = new Set<string | null>(industries);
    return (await db.facilities.byMesh.many(codes)).filter(
      (r) => wanted.has(r.industry_code) || wanted.has(r.industry_detail_code),
    );
  },
  industries: async (codes) =>
    new Map(
      (await db.industries.all())
        .filter((r) => codes?.includes(r.industry_code) ?? true)
        .map((r) => [r.industry_code, r]),
    ),
});

/**
 * 使用中のバージョンの表を返す関数を作る。開き終えたものだけを同じ isolate のほかのリクエストと共有し、
 * 古くなったら waitUntil で開き直す (開いている途中の Promise を渡すと、始めたリクエストが先に終わったときに決着しない)
 */
export const fromIndex = (
  io: IndexFiles,
): ((waitUntil?: (p: Promise<unknown>) => void) => Promise<Opened>) => {
  let kept: { revision?: string; tables: Opened; at: number } | undefined;
  const open = async (): Promise<Opened> => {
    const at = Date.now();
    const manifest = await loadManifest(search.destination, io.files);
    const { revision } = manifest;
    if (kept && kept.revision === revision) {
      kept = { ...kept, at };
      return kept.tables;
    }
    const db = await connect(io, manifest);
    // どのキーより前にある空文字を引くと、行を読まずに、キーの位置の一覧だけを読んで覚える
    await Promise.all([
      db.meshes.byMesh(""),
      db.demands.byMesh(""),
      db.facilities.byMesh(""),
      db.small_areas.byMesh(""),
      db.city_meshes.byCity(""),
      db.conditions.byMesh(""),
      db.small_area_conditions.byCity(""),
    ]);
    const tables = tablesOf(db, versionOf(manifest));
    kept = { revision, tables, at };
    return tables;
  };
  return async (waitUntil) => {
    if (!kept)
      return open().catch((cause: unknown) => {
        throw new Unavailable("cannot read the index", { cause });
      });
    const { tables, at } = kept;
    if (Date.now() - at > MAX_AGE) {
      // 読み直しに失敗したら、今のバージョンを使い続け、次のリクエストでまた試す
      const reopened = open().catch(() => {});
      waitUntil?.(reopened);
    }
    return tables;
  };
};
