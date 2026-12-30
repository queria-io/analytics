// 1 タイルの道路網。経路タイルの形式 (queria-io/routes の docs/spec.md) で書いて、@queria-io/routes の読み方で読み戻す。
// queria-io/routes の js/test/fixture.ts と同じ
import type { SaturationTable } from "../src/saturation";
import {
  meshCell,
  meshCode,
  type Network,
  parseNodeTile,
  parseProfileTile,
  tileAt,
} from "@queria-io/routes";

export interface Arc {
  from: number;
  to: number;
  seconds: number;
  startable?: boolean;
}

const bytes = (parts: ArrayBufferView[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  parts.reduce(
    (at, p) => (
      out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at),
      at + p.byteLength
    ),
    0,
  );
  return out.buffer;
};
const magic = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
const u32 = (...xs: number[]) => new Uint32Array(xs);

export const encodeNodeTile = (lon: number[], lat: number[]) =>
  bytes([
    magic("QRN1"),
    u32(lon.length),
    Int32Array.from(lon, (x) => Math.round(x * 1e7)),
    Int32Array.from(lat, (x) => Math.round(x * 1e7)),
  ]);

const section = (
  n: number,
  arcs: { tail: number; head: number; seconds: number; startable: boolean }[],
) => {
  const sorted = [...arcs].sort((a, b) => a.tail - b.tail);
  const first = Uint32Array.from(
    { length: n + 1 },
    (_, v) => sorted.filter((a) => a.tail < v).length,
  );
  return [
    u32(sorted.length),
    first,
    Uint32Array.from(sorted, (a) => a.head),
    Uint16Array.from(sorted, (a) => a.seconds * 10),
    Uint8Array.from(sorted, (a) => (a.startable ? 1 : 0)),
  ];
};

export const encodeProfileTile = (n: number, arcs: Arc[]) => {
  const all = arcs.map((a) => ({ ...a, startable: a.startable ?? true }));
  return bytes([
    magic("QRP1"),
    u32(0, n, 0),
    ...section(
      n,
      all.map((a) => ({ tail: a.from, head: a.to, seconds: a.seconds, startable: a.startable })),
    ),
    ...section(
      n,
      all.map((a) => ({ tail: a.to, head: a.from, seconds: a.seconds, startable: a.startable })),
    ),
  ]);
};

/** Roads both ways */
export const twoWay = (roads: [number, number, number][]): Arc[] =>
  roads.flatMap(([a, b, seconds]) => [
    { from: a, to: b, seconds },
    { from: b, to: a, seconds },
  ]);

export function memoryNetwork(
  lon: number[],
  lat: number[],
  arcs: Arc[],
): { network: Network; tile: number } {
  const tile = tileAt(lon[0], lat[0]);
  if (lon.some((x, i) => tileAt(x, lat[i]) !== tile))
    throw new Error("fixture nodes must share one tile");
  const nodes = parseNodeTile(encodeNodeTile(lon, lat));
  const profile = parseProfileTile(encodeProfileTile(lon.length, arcs));
  return {
    tile,
    network: {
      nodes: async (t) => (t === tile ? nodes : undefined),
      profile: async (t) => (t === tile ? profile : undefined),
    },
  };
}

export const saturationTable = (center: { lng: number; lat: number }): SaturationTable => {
  const cell = meshCell(250);
  const centerCode = meshCode(
    [Math.floor(center.lng / cell.lng), Math.floor(center.lat / cell.lat)],
    250,
  );
  return {
    version: "area_profile-20261202-abcdef12",
    demand: async (codes) => new Map(codes.includes(centerCode) ? [[centerCode, 1200]] : []),
    // 58 の店が中心に 1 件、7671 の店が中心に 1 件
    stores: async (_codes, industries) =>
      ["58", "7671"]
        .filter((code) => industries.includes(code))
        .map(() => ({
          mesh_code: centerCode,
          longitude: center.lng,
          latitude: center.lat,
          count_weight: 1,
        })),
    industries: async (codes) =>
      new Map(
        [
          ["58", "飲食料品小売業", 300],
          ["7671", "喫茶店", 100],
        ]
          .filter(([code]) => codes?.includes(String(code)) ?? true)
          .map(([code, name, count]) => [
            String(code),
            {
              industry_code: String(code),
              industry_name: String(name),
              facility_count: Number(count),
              population: 120_000,
              population_under_15: 15_000,
              population_15_64: 70_000,
              population_65_over: 35_000,
              households: 55_000,
            },
          ]),
      ),
  };
};
