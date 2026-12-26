import type { Store } from "@queria-io/fdl";
import { describe, expect, it } from "vitest";

import { assetSource, cachedStore, dataOriginOf, datasetStore } from "../src/api/dataset";
import { Unavailable } from "../src/api/errors";

const memoryCache = () => {
  const kept = new Map<string, Response>();
  return {
    kept,
    match: async (at: RequestInfo | URL) => kept.get(String(at))?.clone(),
    put: async (at: RequestInfo | URL, res: Response) => {
      kept.set(String(at), res.clone());
    },
  };
};

const countingStore = (objects: Record<string, string>) => {
  const reads: string[] = [];
  const store: Store = {
    text: async (key) => {
      reads.push(key);
      return objects[key] ?? null;
    },
    size: async () => null,
    range: async () => new ArrayBuffer(0),
  };
  return { store, reads };
};

describe("cachedStore", () => {
  it("keeps refs for 60 seconds and version files for a day", async () => {
    const cache = memoryCache();
    const { store, reads } = countingStore({
      "refs/heads/main": "v1",
      "versions/v1/tables.json": "{}",
    });
    const cached = cachedStore(store, cache, "https://fdl.invalid/");
    await cached.text("refs/heads/main");
    await cached.text("refs/heads/main");
    await cached.text("versions/v1/tables.json");
    await cached.text("versions/v1/tables.json");
    expect(reads).toEqual(["refs/heads/main", "versions/v1/tables.json"]);
    const ttl = (key: string) =>
      cache.kept.get(`https://fdl.invalid/text/${key}`)?.headers.get("cache-control");
    expect(ttl("refs/heads/main")).toBe("public, max-age=60");
    expect(ttl("versions/v1/tables.json")).toBe("public, max-age=86400");
  });

  it("keeps that a changing object is missing, but not a missing immutable one", async () => {
    const { store, reads } = countingStore({});
    const cached = cachedStore(store, memoryCache(), "https://fdl.invalid/");
    expect(await cached.text("versions/v1/expired.json")).toBeNull();
    expect(await cached.text("versions/v1/expired.json")).toBeNull();
    expect(await cached.text("versions/v1/tables.json")).toBeNull();
    expect(await cached.text("versions/v1/tables.json")).toBeNull();
    expect(reads).toEqual([
      "versions/v1/expired.json",
      "versions/v1/tables.json",
      "versions/v1/tables.json",
    ]);
  });
});

/** 呼ばれた URL とヘッダーを覚え、status を返す fetch */
const recording = (status: number) => {
  const calls: { url: string; headers: Headers }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(status === 200 ? "01a22a7f" : null, { status });
  };
  return { calls, fetch };
};

describe("datasetStore", () => {
  it("data.queria.io のデータセットの URL を、渡したヘッダーを付けて読む", async () => {
    const { calls, fetch } = recording(200);
    const store = datasetStore("queria/places", {
      fetch,
      headers: { Authorization: "Bearer qk_test" },
    });
    expect(await store.text("refs/heads/main")).toBe("01a22a7f");
    expect(calls[0]?.url).toBe("https://data.queria.io/datasets/queria/places/refs/heads/main");
    expect(calls[0]?.headers.get("Authorization")).toBe("Bearer qk_test");
  });

  it("自分の R2 バケットを渡すと、datasets/<データセット>/ の下を読み、data.queria.io は読まない", async () => {
    const keys: string[] = [];
    const bucket = {
      head: async () => null,
      get: async (key: string) => {
        keys.push(key);
        return { text: async () => "01a22a7f" };
      },
    } as unknown as R2Bucket;
    const store = datasetStore("queria/places", { bucket });
    expect(await store.text("refs/heads/main")).toBe("01a22a7f");
    expect(keys).toEqual(["datasets/queria/places/refs/heads/main"]);
  });

  it.each([401, 403, 429, 503])("%i は Unavailable にする", async (status) => {
    const { fetch } = recording(status);
    const store = datasetStore("queria/places", { fetch });
    await expect(store.range("data/a.parquet", 0, 8)).rejects.toBeInstanceOf(Unavailable);
  });
});

describe("dataOriginOf", () => {
  it("サービスバインディングで読むときは名乗らず、公開の URL を読むときだけトークンで名乗る", () => {
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    const through = dataOriginOf({ DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" });
    expect("headers" in through && through.headers).toBe(false);
    expect("fetch" in through && through.fetch).toBeTypeOf("function");
    expect(dataOriginOf({ QUERIA_TOKEN: "qk_x" })).toEqual({
      headers: { Authorization: "Bearer qk_x" },
    });
    expect(dataOriginOf({})).toEqual({ headers: {} });
  });

  it("自分の R2 バケットがあれば、それだけを読む", () => {
    const bucket = {} as R2Bucket;
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    expect(dataOriginOf({ DATA: bucket, DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" })).toEqual({
      bucket,
    });
  });
});

describe("a body cut short in the cache", () => {
  it("is read again from the store and replaced", async () => {
    const cache = memoryCache();
    const reads: string[] = [];
    const store: Store = {
      text: async (key) => (reads.push(key), "v1"),
      size: async () => null,
      range: async (key) => (reads.push(key), new Uint8Array([1, 2]).buffer),
    };
    const cached = cachedStore(store, cache, "https://fdl.invalid/");
    const assets = assetSource(store, "abc", cache);
    const read = async () => [
      await cached.text("refs/heads/main"),
      [...new Uint8Array(await cached.range("data/a.parquet", 0, 2))],
      [...new Uint8Array((await assets.getBytes(0, 2)).data)],
    ];
    const whole = await read();
    for (const [url, res] of cache.kept)
      cache.kept.set(url, new Response("", { headers: res.headers }));
    expect(await read()).toEqual(whole);
    expect(await read()).toEqual(whole);
    expect(reads).toHaveLength(6);
  });
});

describe("assetSource", () => {
  const bytes = new Uint8Array(Array.from({ length: 100 }, (_, i) => i)).buffer;
  const rangeStore = () => {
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

  it("アセットを sha256 の名前で範囲読みする", async () => {
    const { store, reads } = rangeStore();
    const { data } = await assetSource(store, "ab".repeat(32)).getBytes(10, 5);
    expect([...new Uint8Array(data)]).toEqual([10, 11, 12, 13, 14]);
    expect(reads).toEqual([`assets/${"ab".repeat(32)}:10+5`]);
  });

  it("一度読んだ範囲は base の下のキャッシュから返す", async () => {
    const { store, reads } = rangeStore();
    const cache = memoryCache();
    const source = assetSource(store, "cd".repeat(32), cache, "https://maps.invalid/");
    await source.getBytes(0, 4);
    const { data } = await source.getBytes(0, 4);
    expect([...new Uint8Array(data)]).toEqual([0, 1, 2, 3]);
    expect(reads).toHaveLength(1);
    expect([...cache.kept.keys()]).toEqual([`https://maps.invalid/assets/${"cd".repeat(32)}/0-4`]);
  });
});
