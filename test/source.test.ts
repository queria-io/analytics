import type { Store } from "@queria-io/fdl-js";
import { describe, expect, it } from "vitest";
import { assetSource, httpOptionsOf, type RangeCache } from "../src/source";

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

describe("httpOptionsOf", () => {
  it("サービスバインディングで読むときは名乗らず、公開の URL を読むときだけトークンで名乗る", () => {
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    expect(httpOptionsOf(gateway, "qk_x").headers).toBeUndefined();
    expect(httpOptionsOf(gateway, "qk_x").fetch).toBeTypeOf("function");
    expect(httpOptionsOf(undefined, "qk_x").headers).toEqual({ Authorization: "Bearer qk_x" });
    expect(httpOptionsOf(undefined, undefined).headers).toEqual({});
  });
});
