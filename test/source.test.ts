import type { Store } from "@queria-io/fdl-js";
import { describe, expect, it } from "vitest";
import { assetSource, dataOptionsOf, datasetStore, type RangeCache } from "../src/source";

const bytes = new Uint8Array(Array.from({ length: 100 }, (_, i) => i)).buffer;

/** 読んだ回数を数える置き場 */
const countingStore = () => {
  const reads: string[] = [];
  const store: Store = {
    text: async () => null,
    size: async () => bytes.byteLength,
    range: async (key, offset, length) => {
      reads.push(`${key}:${offset}+${length}`);
      return bytes.slice(offset, offset + length);
    },
  };
  return { store, reads };
};

/** Cache API の match と put だけを持つ偽物 */
const memoryCache = (): RangeCache => {
  const kept = new Map<string, ArrayBuffer>();
  return {
    match: async (url) => {
      const hit = kept.get(String(url));
      return hit ? new Response(hit) : undefined;
    },
    put: async (url, res) => {
      kept.set(String(url), await res.arrayBuffer());
    },
  };
};

describe("assetSource", () => {
  it("reads a range of the asset by its sha256", async () => {
    const { store, reads } = countingStore();
    const { data } = await assetSource(store, "ab".repeat(32)).getBytes(10, 5);

    expect([...new Uint8Array(data)]).toEqual([10, 11, 12, 13, 14]);
    expect(reads).toEqual([`assets/${"ab".repeat(32)}:10+5`]);
  });

  it("reads a range once and then from the cache", async () => {
    const { store, reads } = countingStore();
    const source = assetSource(store, "cd".repeat(32), memoryCache());
    await source.getBytes(0, 4);
    const { data } = await source.getBytes(0, 4);

    expect([...new Uint8Array(data)]).toEqual([0, 1, 2, 3]);
    expect(reads).toHaveLength(1);
  });
});

describe("dataOptionsOf", () => {
  it("サービスバインディングで読むときは名乗らず、公開の URL を読むときだけトークンで名乗る", () => {
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    const through = dataOptionsOf({ DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" });
    expect(through.headers).toBeUndefined();
    expect(through.fetch).toBeTypeOf("function");
    expect(dataOptionsOf({ QUERIA_TOKEN: "qk_x" }).headers).toEqual({
      Authorization: "Bearer qk_x",
    });
    expect(dataOptionsOf({}).headers).toEqual({});
  });

  it("自分の R2 バケットがあれば、それだけを読む", () => {
    const bucket = {} as R2Bucket;
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    expect(dataOptionsOf({ DATA: bucket, DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" })).toEqual({
      bucket,
    });
  });
});

describe("datasetStore", () => {
  it("バケットは datasets/<データセット>/ の下を読み、data.queria.io は読まない", async () => {
    const keys: string[] = [];
    const bucket = {
      head: async () => null,
      get: async (key: string) => {
        keys.push(key);
        return { text: async () => "01a22a7f" };
      },
    } as unknown as R2Bucket;
    expect(await datasetStore("queria/routes", { bucket }).text("refs/heads/main")).toBe(
      "01a22a7f",
    );
    expect(keys).toEqual(["datasets/queria/routes/refs/heads/main"]);
  });
});
