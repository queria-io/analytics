// Reading a Queria dataset (an FDL repository) by name. Workers never read R2 with the dataset's storage key:
// in production they read data.queria.io through the data-gateway service binding (entrypoint Internal),
// in pnpm dev the public URL, and when self-hosted a copy in their own R2 bucket under datasets/<dataset>/.
import { type HttpOptions, httpStore, r2Store, type Store, type Version } from "@queria-io/fdl";

import { Unavailable } from "./errors";

/** Bindings every API that reads a dataset has */
export type DataEnv = {
  /** Own R2 bucket with the dataset copied under datasets/<dataset>/ (self-hosting). If set, data.queria.io is not read */
  DATA?: R2Bucket;
  /** data.queria.io (Queria's data-gateway, entrypoint Internal) */
  DATA_GATEWAY?: Fetcher;
  /** Queria API token (optional secret). Sent when DATA_GATEWAY is absent */
  QUERIA_TOKEN?: string;
};

export type DataOrigin = { bucket: R2Bucket } | HttpOptions;

export const dataOriginOf = ({ DATA, DATA_GATEWAY, QUERIA_TOKEN }: DataEnv): DataOrigin =>
  DATA
    ? { bucket: DATA }
    : DATA_GATEWAY
      ? { fetch: (input, init) => DATA_GATEWAY.fetch(input, init) }
      : { headers: QUERIA_TOKEN ? { Authorization: `Bearer ${QUERIA_TOKEN}` } : {} };

export const datasetUrl = (dataset: string): string =>
  `https://data.queria.io/datasets/${dataset}/`;

/** The dataset's store. Read failures become Unavailable, so they are answered as `internal` */
export const datasetStore = (dataset: string, origin: DataOrigin): Store => {
  const store =
    "bucket" in origin
      ? r2Store(origin.bucket, `datasets/${dataset}/`)
      : httpStore(datasetUrl(dataset), origin);
  const unavailable = (cause: unknown): never => {
    throw new Unavailable(`cannot read the dataset ${dataset}`, { cause });
  };
  return {
    text: (key) => store.text(key).catch(unavailable),
    size: (key) => store.size(key).catch(unavailable),
    range: (key, offset, length) => store.range(key, offset, length).catch(unavailable),
  };
};

/** Objects that never change once written: data files and version files. refs and expired.json change */
export const immutable = (key: string): boolean =>
  key.endsWith(".parquet") ||
  key.startsWith("assets/") ||
  (key.startsWith("versions/") && !key.endsWith("/expired.json"));

/** How long immutable objects stay in the colo: one day, as on data.queria.io (freezing or making a dataset private reaches readers within it) */
const IMMUTABLE_TTL = 86_400;
/** How long objects that change (refs, fdl.json, expired.json) stay: a moved ref is read at most this late */
const MUTABLE_TTL = 60;
/** Marks a kept answer that the object does not exist (expired.json usually does not) */
const MISSING = "x-fdl-missing";
/** Bytes that were put, so that a body cut short while it was written is told apart */
const SIZE = "x-size";

/** What the cache keeps: null if marked missing, undefined if not kept or cut short */
const matched = async (
  cache: Pick<Cache, "match"> | undefined,
  at: string,
): Promise<ArrayBuffer | null | undefined> => {
  const hit = await cache?.match(at).catch(() => undefined);
  if (hit?.headers.has(MISSING)) return null;
  const bytes = await hit?.arrayBuffer().catch(() => undefined);
  return bytes && hit?.headers.get(SIZE) === String(bytes.byteLength) ? bytes : undefined;
};

/**
 * Keeps what the store reads in the colo's Cache API, so cold isolates do not fetch it again.
 * Immutable objects stay a day; objects that change, and the fact that one is missing, stay 60 seconds.
 * The cache only saves reads: a failed match reads the store, a failed put is ignored. Sizes are not kept
 */
export const cachedStore = (
  store: Store,
  cache: Pick<Cache, "match" | "put">,
  base: string,
): Store => {
  const url = (kind: string, key: string, suffix = "") =>
    `${base}${kind}/${encodeURI(key)}${suffix}`;
  const put = (at: string, ttl: number, body: Uint8Array | ArrayBuffer | null) =>
    cache
      .put(
        at,
        new Response(body ?? "", {
          headers: {
            "cache-control": `public, max-age=${ttl}`,
            ...(body === null ? { [MISSING]: "1" } : { [SIZE]: String(body.byteLength) }),
          },
        }),
      )
      .catch(() => {});
  return {
    text: async (key) => {
      const at = url("text", key);
      const hit = await matched(cache, at);
      if (hit !== undefined) return hit && new TextDecoder().decode(hit);
      const text = await store.text(key);
      const body = text === null ? null : new TextEncoder().encode(text);
      // A missing immutable object is not written yet or a wrong key: do not keep it, read again next time
      if (immutable(key)) {
        if (body !== null) await put(at, IMMUTABLE_TTL, body);
      } else await put(at, MUTABLE_TTL, body);
      return text;
    },
    size: (key) => store.size(key),
    range: async (key, offset, length) => {
      if (!immutable(key)) return store.range(key, offset, length);
      const at = url("range", key, `?offset=${offset}&length=${length}`);
      const hit = await matched(cache, at);
      if (hit) return hit;
      const bytes = await store.range(key, offset, length);
      await put(at, IMMUTABLE_TTL, bytes);
      return bytes;
    },
  };
};

/** The colo's Cache API, or the part of it assetSource uses */
export type RangeCache = Pick<Cache, "match" | "put">;

/** How long a range of an asset stays in the colo: 30 days. Assets are named by the sha256 of their content */
const ASSET_TTL = 2_592_000;

/**
 * Reads assets/<sha256> by range, as a PMTiles source. Assets never change, so every range read is kept
 * in the colo's cache under `base` and other isolates do not read it again
 */
export const assetSource = (
  store: Store,
  sha256: string,
  cache?: RangeCache,
  base = "https://assets.invalid/",
): {
  getKey: () => string;
  getBytes: (offset: number, length: number) => Promise<{ data: ArrayBuffer }>;
} => ({
  getKey: () => sha256,
  getBytes: async (offset, length) => {
    const url = `${base}assets/${sha256}/${offset}-${length}`;
    const hit = await matched(cache, url);
    if (hit) return { data: hit };
    const data = await store.range(`assets/${sha256}`, offset, length);
    await cache
      ?.put(
        url,
        new Response(data.slice(0), {
          headers: {
            "Cache-Control": `public, max-age=${ASSET_TTL}`,
            [SIZE]: String(data.byteLength),
          },
        }),
      )
      .catch(() => {});
    return { data };
  },
});

/** The version name in answers: <name>-<date>-<first 8 of the id> */
export const versionName = (name: string, v: Version): string =>
  `${name}-${v.record.created_at.slice(0, 10).replaceAll("-", "")}-${v.record.id.slice(0, 8)}`;

/** The version to read, from the API's DATA_VERSION setting. Unset follows refs/heads/main */
export const revOf = (env: { DATA_VERSION?: string }): string =>
  env.DATA_VERSION || "refs/heads/main";
