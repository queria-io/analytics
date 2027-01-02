import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { fromDataset } from "../src/source";
import iceberg from "./iceberg.json";
import { modern } from "./modern";

// FDL bcc0182。必要な表だけを保存し、経路タイル3行のうち old を削除した。
const data = new Map(
  Object.entries(iceberg).map(([key, value]) => [
    key,
    Uint8Array.from(atob(value), (c) => c.charCodeAt(0)).buffer,
  ]),
);
const dataset = "queria/routes";
const base = `https://data.queria.io/datasets/${dataset}/`;
const load = (files: Map<string, ArrayBuffer>) =>
  fromDataset(dataset, {
    fetch: async (input, init) => {
      const url = String(input);
      if (!url.startsWith(base)) throw new Error(url);
      const file = files.get(url.slice(base.length));
      if (!file) return new Response(null, { status: 404 });
      return new Response(init?.method === "HEAD" ? null : file, {
        headers: { "content-length": String(file.byteLength) },
      });
    },
  })();

it.each(["fdl:id のある目録", "今の新形式の目録"])(
  "%s: Iceberg の経路タイルで削除済みの移動手段を除く",
  async (kind) => {
    const now = await modern(
      new Map([...data].map(([key, value]) => [key, new Uint8Array(value)])),
    );
    const files = new Map([...now].map(([key, value]) => [key, new Uint8Array(value).buffer]));
    const { network } = await load(kind === "今の新形式の目録" ? files : data);
    expect(network("walk")).toBeDefined();
    expect(() => network("old")).toThrow("no archive old");
  },
);

it("旧形式の経路タイルは Iceberg を読まずに開く", async () => {
  const id = "01a2a7cb-b16d-7c09-b116-bf63421c36b1";
  const path = `commits/${id}.json`;
  const key = "tables/tilesets/tilesets/a.parquet";
  const file = [...data].find(([k]) => k.endsWith(".parquet"))?.[1];
  if (!file) throw Error("Missing fixture");
  const json = (o: unknown) => Uint8Array.from(new TextEncoder().encode(JSON.stringify(o))).buffer;
  const manifest = json({
    $schema: "https://fdl.queria.io/profiles/2/datapackage.json",
    "fdl:id": "01900000-0000-7000-8000-000000000001",
    name: "routes",
    "fdl:commit": id,
    created: "2026-12-24T00:00:00Z",
    resources: [
      {
        name: "tilesets.tilesets",
        "fdl:files": [{ path: key, rows: 3, bytes: file.byteLength }],
        schema: {
          fields: [
            { name: "name", "fdl:id": 1, "fdl:type": "varchar" },
            { name: "sha256", "fdl:id": 2, "fdl:type": "varchar" },
          ],
        },
      },
    ],
  });
  const hash = "sha256:" + createHash("sha256").update(new Uint8Array(manifest)).digest("hex");
  const { network } = await load(
    new Map([
      [
        "datapackage.json",
        json({
          name: "routes",
          resources: [{ path, hash, "fdl:version": "1.0.0", "fdl:commit": id }],
        }),
      ],
      [path, manifest],
      [key, file],
    ]),
  );
  expect(network("walk")).toBeDefined();
  expect(network("old")).toBeDefined();
});
