import { resolve, ExpiredError, type MetadataStore as Store } from "@queria-io/fdl";
import { parseIcebergJson } from "icebird/src/json.js";

import {
  rowIndex,
  type ParquetQueryFilter,
  parquetReadObjects,
  parquetSchema,
  parquetMetadataAsync,
  type AsyncBuffer,
} from "hyparquet";
import { decompress } from "fzstd";
export type { Store };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid dataset snapshot");
}
function safe(key: string) {
  check(
    typeof key === "string" &&
      key.startsWith("tables/") &&
      key.split("/").every((s) => /^[\w.=-]+$/.test(s) && s !== "." && s !== ".."),
  );
  return key;
}
// Newer manifests omit fdl:id. The Iceberg schema always holds the column IDs.
type Field = { name: string; "fdl:id"?: number };
type Legacy = { path: string; bytes: number; rows: number; deletes?: Legacy };
type Table = { name: string; schema?: { fields: Field[] }; "fdl:files"?: Legacy[] };
type FileRef = {
  key: string;
  rows: number;
  bytes: number;
  deletes?: { key: string; rows: number; bytes: number };
  deleted?: Set<number>;
  fields?: Field[];
};

// Storage without a version list still serves a commit it was pinned to. The SDK needs a list, so give it that one release.
async function pinnedList(store: Store, commit: string) {
  const text =
    (await store.text("datapackage-" + commit + ".json")) ??
    (await store.text("commits/" + commit + ".json"));
  if (text === null) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hash =
    "sha256:" + Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("");
  const path = "datapackage-" + commit + ".json";
  const release = { path, hash, "fdl:version": "0.0.0", "fdl:commit": commit };
  const doc = JSON.parse(text);
  if (doc["fdl:withdrawn"] !== undefined || doc["fdl:expired"] !== undefined)
    throw new ExpiredError("version unavailable");
  return JSON.stringify({
    id: doc.id ?? doc["fdl:id"],
    name: doc.name ?? "pinned",
    resources: [release],
  });
}

// The SDK reports a withdrawn version as a plain error. Callers drop what they hold only on ExpiredError.
function withdrawn(error: unknown): never {
  if (error instanceof Error && error.message.startsWith("version withdrawn"))
    throw new ExpiredError(error.message);
  throw error;
}

// SDK selects the version and enforces withdrawal. Keep legacy commit paths local to the store.
async function release(store: Store, version: string) {
  const list = await store.text("datapackage.json");
  if (!list && !/^[a-f0-9-]{36}$/i.test(version)) throw new NotFoundError("datapackage.json");
  const root = "https://snapshot.invalid/";
  const selected = await resolve(root, {
    version,
    fetch: async (url) => {
      if (url === root + "datapackage.json") {
        const releases = list ?? (await pinnedList(store, version));
        return new Response(releases, { status: releases ? 200 : 404 });
      }
      const key = url.slice(root.length);
      // An old list has no dataset ID, so the SDK reads it from the manifest at the listed path.
      check(/^(datapackage-|commits\/)[a-f0-9-]+\.json$/i.test(key));
      const body = await store.text(key);
      return new Response(body, { status: body ? 200 : 404 });
    },
  }).catch(withdrawn);
  const { commit, hash, id } = selected;
  const entry =
    list &&
    JSON.parse(list).resources.find((r: Record<string, string>) => r["fdl:commit"] === commit);
  const current = "datapackage-" + commit + ".json",
    old = "commits/" + commit + ".json";
  const key = entry?.path ?? current;
  check(key === current || key === old);
  return {
    commit,
    async load() {
      const text = (await store.text(key)) ?? (!entry ? await store.text(old) : null);
      if (!text) throw new NotFoundError(key);
      if (hash) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        check(
          hash ===
            "sha256:" +
              Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join(""),
        );
      }
      const doc = JSON.parse(text);
      if (doc["fdl:withdrawn"] !== undefined || doc["fdl:expired"] !== undefined)
        throw new ExpiredError("version unavailable");
      check(
        /\/(schemas\/v2\/manifest|profiles\/2\/datapackage)\.json$/.test(doc.$schema) &&
          doc["fdl:commit"] === commit &&
          (!id || id === (doc.id ?? doc["fdl:id"])) &&
          Array.isArray(doc.resources),
      );
      return { created: doc.created as string, tables: doc.resources as Table[] };
    },
  };
}

// Resolve only the requested table. Never fetch a URL supplied by table metadata.
async function snapshot(store: Store, commit: string, name: string, table: Table) {
  const [ns, t] = name.split(".");
  check(/^\w+\.\w+$/.test(name));
  const body = await store.text("rest/" + commit + "/v1/namespaces/" + ns + "/tables/" + t);
  const listed = table.schema?.fields;
  if (body === null) {
    // Before catalog mirrors, a descriptor carried data and position-delete Parquet paths.
    const legacy = table["fdl:files"];
    check(Array.isArray(legacy));
    const ref = (f: Legacy) => ({ key: safe(f.path), rows: f.rows, bytes: f.bytes });
    return legacy.map((f) => ({ ...ref(f), fields: listed, deletes: f.deletes && ref(f.deletes) }));
  }
  const response = parseIcebergJson(body);
  const metadata = response.metadata as Parameters<
    typeof import("icebird").icebergManifests
  >[0]["metadata"];
  const scope = "catalog/" + commit + "/" + name;
  const base = metadata.location;
  check(
    new URL(base).href === base &&
      /^https?:/.test(base) &&
      base.endsWith("/" + scope) &&
      response["metadata-location"] === base + "/metadata/v1.metadata.json",
  );
  const root = base.slice(0, -scope.length);
  const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
  check(
    listed &&
      schema &&
      listed.length === schema.fields.length &&
      listed.every((f) =>
        schema.fields.some((c) => c.name === f.name && (f["fdl:id"] ?? c.id) === c.id),
      ),
  );
  const fields = schema.fields.map((c) => ({ name: c.name, "fdl:id": c.id }));
  let budget = 32 * 1024 * 1024;
  let puffin: ArrayBuffer | undefined;
  const reader = async (url: string, length?: number) => {
    check(
      (url.startsWith(base + "/metadata/") &&
        /^[\w.-]+\.avro$/.test(url.slice(base.length + 10))) ||
        url === base + "/data/deletes.puffin",
    );
    if (puffin && url === base + "/data/deletes.puffin") {
      check(puffin.byteLength === length);
      return puffin;
    }
    const key = url.slice(root.length),
      size = length ?? (await store.size(key));
    check(size && Number.isSafeInteger(size) && size > 0 && (budget -= size) >= 0);
    const bytes = await store.range(key, 0, size);
    check(bytes.byteLength === size);
    if (url === base + "/data/deletes.puffin") puffin = bytes;
    return bytes;
  };
  const { icebergManifestList, fetchManifestEntries } = await import("icebird/src/manifest.js");
  const { manifests, snapshot } = await icebergManifestList({ metadata, resolver: { reader } });
  const entries = [];
  // Keep manifest requests bounded, and reject a delete recorded in a data manifest.
  for (const m of manifests) {
    check(m.content === 0 || m.content === 1);
    for (const entry of await fetchManifestEntries(m, { reader })) {
      if (entry.status === 2) continue;
      check(entry.data_file.content === m.content);
      entries.push(entry);
    }
  }
  const files = new Map<string, FileRef>();
  let rows = 0,
    deleted = 0;
  for (const { data_file: f, status } of entries) {
    check((status === 0 || status === 1) && (f.content === 0 || f.content === 1));
    if (f.content === 1) continue;
    const bytes = Number(f.file_size_in_bytes),
      count = Number(f.record_count);
    check(
      Number.isSafeInteger(bytes) &&
        bytes > 0 &&
        Number.isSafeInteger(count) &&
        count >= 0 &&
        f.file_path.startsWith(root) &&
        !files.has(f.file_path) &&
        f.file_format.toLowerCase() === "parquet",
    );
    files.set(f.file_path, {
      key: safe(f.file_path.slice(root.length)),
      fields,
      bytes,
      rows: count,
    });
    rows += count;
  }
  const vectors = entries.filter((e) => e.data_file.content === 1);
  if (vectors.length) {
    const { fetchDeleteMaps } = await import("icebird/src/fetch.js");
    for (const { data_file: f } of vectors) {
      check(
        f.file_format.toLowerCase() === "puffin" &&
          f.file_path === base + "/data/deletes.puffin" &&
          f.referenced_data_file &&
          files.has(f.referenced_data_file),
      );
    }
    // All vectors in an FDL snapshot share the same Puffin file.
    await reader(base + "/data/deletes.puffin", Number(vectors[0].data_file.file_size_in_bytes));
    const { positionDeletesMap } = await fetchDeleteMaps(vectors, { reader });
    check(positionDeletesMap.size === vectors.length);
    for (const [key, groups] of positionDeletesMap) {
      const file = files.get(key);
      check(file && groups.length === 1);
      const { positions, deleteEntry } = groups[0];
      check(positions.size === Number(deleteEntry.data_file.record_count));
      file.deleted = new Set();
      for (const pos of positions) {
        check(pos >= 0 && pos < file.rows);
        file.deleted.add(Number(pos));
      }
      deleted += positions.size;
    }
  }
  const summary = snapshot.summary;
  check(
    summary &&
      summary["total-records"] === String(rows) &&
      summary["total-data-files"] === String(files.size) &&
      (summary["total-position-deletes"] ?? "0") === String(deleted) &&
      (summary["total-delete-files"] ?? "0") === String(vectors.length),
  );
  const legacy = table["fdl:files"];
  if (legacy) {
    check(legacy.length === files.size);
    for (const f of legacy) {
      const match = files.get(root + safe(f.path));
      check(
        match &&
          f.bytes === match.bytes &&
          f.rows === match.rows &&
          (f.deletes?.rows ?? 0) === (match.deleted?.size ?? 0),
      );
    }
  }
  return [...files.values()];
}
export type Version = { commit: string; created: string; files: Map<string, FileRef[]> };
export function tableFiles(version: Version, name: string) {
  return version.files.get(name);
}
async function loadTables(
  store: Store,
  selected: Awaited<ReturnType<typeof release>>,
  names: readonly string[],
) {
  const { created, tables } = await selected.load();
  const files = new Map<string, FileRef[]>();
  for (const name of names) {
    const table = tables.find((t) => t.name === name || "main." + t.name === name);
    if (table) files.set(name, await snapshot(store, selected.commit, name, table));
  }
  return { commit: selected.commit, created, files };
}

export class NotFoundError extends Error {
  constructor(readonly key: string) {
    super("not found: " + key);
  }
}
async function retry<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    return read();
  }
}
export type HttpOptions = { fetch?: typeof fetch; headers?: Record<string, string> };
export function httpStore(root: string, options: HttpOptions = {}): Store {
  const base = new URL(root);
  async function request(key: string, init: RequestInit = {}) {
    const url = new URL(root + key);
    check(url.href.startsWith(base.href) && url.origin === base.origin && !url.hash && !url.search);
    const response = await retry(async () => {
      const res = await (options.fetch ?? fetch)(url.href, {
        ...init,
        headers: { ...options.headers, ...init.headers },
      });
      if (res.status >= 500) throw Error(res.status + " " + url.href);
      return res;
    });
    if (!response.ok && response.status !== 404) throw Error(response.status + " " + url.href);
    return response;
  }
  return {
    id: base.href,
    async text(key) {
      const r = await request(key, key === "datapackage.json" ? { cache: "no-store" } : {});
      return r.ok ? r.text() : null;
    },
    async size(key) {
      const r = await request(key, { method: "HEAD" });
      if (!r.ok) return null;
      const n = r.headers.get("content-length");
      check(n && /^\d+$/.test(n));
      return Number(n);
    },
    async range(key, offset, length) {
      const r = await request(key, {
        headers: { range: "bytes=" + offset + "-" + (offset + length - 1) },
      });
      if (!r.ok) throw new NotFoundError(root + key);
      const b = await r.arrayBuffer();
      return r.status === 206 ? b : b.slice(offset, offset + length);
    },
  };
}

export const compressors = {
  ZSTD(input: Uint8Array, length: number) {
    check(Number.isSafeInteger(length) && length >= 0 && length <= 256 * 1024 * 1024);
    return decompress(input, new Uint8Array(length));
  },
};
export type DataFile = FileRef;
export type OnRead = (bytes: number, ms: number) => void;
export type OpenOptions = {
  onRead?: OnRead;
  cache?: {
    get: (key: string) => Promise<ArrayBuffer | undefined>;
    put: (key: string, data: ArrayBuffer) => Promise<void>;
  };
};
export async function openParquet(store: Store, ref: FileRef, options: OpenOptions = {}) {
  const file: AsyncBuffer = {
    byteLength: ref.bytes,
    async slice(start, end = ref.bytes) {
      const before = Date.now();
      const data = await store.range(ref.key, start, end - start);
      options.onRead?.(data.byteLength, Date.now() - before);
      check(data.byteLength === end - start);
      return data;
    },
  };
  const key = [store.id, ref.key, ref.bytes].join(":");
  const metadata = await parquetMetadataAsync(
    {
      ...file,
      async slice(start, end = ref.bytes) {
        const at = key + ":" + start + ":" + end;
        const hit = await options.cache?.get(at);
        if (hit && hit.byteLength === end - start) return hit;
        const bytes = await file.slice(start, end);
        await options.cache?.put(at, bytes);
        return bytes;
      },
    },
    { initialFetchSize: 65536 },
  );
  const physical = parquetSchema(metadata).children.map((c) => c.element);
  const columns = ref.fields?.map((f) => ({
    name: f.name,
    physical: (
      physical.find((c) => c.field_id === f["fdl:id"]) ??
      physical.find((c) => c.field_id == null && c.name === f.name)
    )?.name,
  }));
  const deleted = ref.deleted ?? new Set<number>();
  if (ref.deletes) {
    const d = ref.deletes;
    const { file, metadata } = await openDelete(store, d, options);
    const rows = await parquetReadObjects({ file, metadata, columns: ["pos"], compressors });
    for (const { pos } of rows) {
      const n = Number(pos);
      check(
        (typeof pos === "number" || typeof pos === "bigint") &&
          Number.isSafeInteger(n) &&
          n >= 0 &&
          n < ref.rows,
      );
      deleted.add(n);
    }
    check(deleted.size === d.rows && rows.length === d.rows);
  }
  if (ref.rows && ref.rows !== Number(metadata.num_rows))
    throw Error("Row count mismatch: " + ref.key);
  return { file, metadata, columns, deleted };
}
// Legacy position deletes use original Parquet row indices, before any predicate.
async function openDelete(store: Store, d: NonNullable<FileRef["deletes"]>, options: OpenOptions) {
  const before = Date.now();
  const file = await store.range(d.key, 0, d.bytes);
  options.onRead?.(file.byteLength, Date.now() - before);
  check(file.byteLength === d.bytes);
  const metadata = await parquetMetadataAsync(file);
  check(Number(metadata.num_rows) === d.rows);
  return { file, metadata };
}
type Opened = Awaited<ReturnType<typeof openParquet>>;
export async function readRows<T>(
  p: Opened,
  options: {
    columns?: string[];
    rowStart?: number;
    rowEnd?: number;
    filter?: ParquetQueryFilter;
  } = {},
): Promise<T[]> {
  const { file, metadata, columns, deleted } = p;
  const names = columns?.length
    ? columns.filter((c) => !options.columns || options.columns.includes(c.name))
    : undefined;
  const projected = names?.flatMap((c) => (c.physical ? [c.physical] : [])) ?? options.columns;
  if (projected?.length === 0) throw Error("None of the requested columns exist");
  const rows = await parquetReadObjects({
    file,
    metadata,
    compressors,
    ...options,
    columns: projected,
    includeRowIndex: deleted.size > 0,
  });
  return rows
    .filter((r) => {
      if (!deleted.size) return true;
      const pos = r[rowIndex];
      check(pos !== undefined);
      return !deleted.has(pos);
    })
    .map((r) =>
      names ? Object.fromEntries(names.map((c) => [c.name, c.physical ? r[c.physical] : null])) : r,
    ) as T[];
}

// Keep only completed loads across Worker requests. Revalidate the selected version once a minute.
export type Followed<T> = (
  waitUntil?: (p: Promise<unknown>) => void,
) => Promise<{ version: Version; value: T }>;
export function follow<T>(
  store: Store,
  load: (v: Version) => T | Promise<T>,
  rev: string,
  tables: readonly string[],
): Followed<T> {
  let cached: { version: Version; value: T } | undefined;
  let next = 0;
  async function refresh() {
    const selected = await release(store, rev);
    if (cached?.version.commit === selected.commit) return cached;
    const version = await loadTables(store, selected, tables);
    const value = await load(version);
    return (cached = { version, value });
  }
  return async (wait) => {
    if (!cached) {
      const first = await refresh();
      next = Date.now() + 60000;
      return first;
    }
    if (wait && Date.now() >= next) {
      next = Date.now() + 60000;
      wait(
        refresh().catch((err) => {
          if (err instanceof ExpiredError) cached = undefined;
          throw err;
        }),
      );
    }
    return cached;
  };
}

export function r2Store(bucket: Pick<R2Bucket, "get" | "head">, prefix = ""): Store {
  return {
    id: "r2:" + prefix,
    async text(key) {
      const object = await retry(() => bucket.get(prefix + key));
      return object ? object.text() : null;
    },
    async size(key) {
      return (await retry(() => bucket.head(prefix + key)))?.size ?? null;
    },
    async range(key, offset, length) {
      const o = await retry(() => bucket.get(prefix + key, { range: { offset, length } }));
      if (!o) throw new NotFoundError(prefix + key);
      return o.arrayBuffer();
    },
  };
}

export function cacheApiFooterCache(cache: Cache, root = "https://footer.invalid/") {
  return {
    async get(key: string) {
      return (await cache.match(root + encodeURIComponent(key)))?.arrayBuffer();
    },
    async put(key: string, data: ArrayBuffer) {
      await cache.put(
        root + encodeURIComponent(key),
        new Response(data, { headers: { "Cache-Control": "public, max-age=86400" } }),
      );
    },
  };
}

export type RowRange = { rowStart: number; rowEnd: number };
export type Condition = string | { in: string[] } | { gte: string; lte: string };
export function rowRangesFor(metadata: Opened["metadata"], column: string, condition: Condition) {
  const keys =
    typeof condition === "string" ? [condition] : "in" in condition ? condition.in : null;
  const ranges: RowRange[] = [];
  let rowStart = 0;
  for (const group of metadata.row_groups) {
    const rowEnd = rowStart + Number(group.num_rows);
    const stats = group.columns.find((c) => c.meta_data?.path_in_schema.join(".") === column)
      ?.meta_data?.statistics;
    const lo = stats?.min_value ?? stats?.min,
      hi = stats?.max_value ?? stats?.max;
    if (
      typeof lo !== "string" ||
      typeof hi !== "string" ||
      (keys
        ? keys.some((k) => lo <= k && k <= hi)
        : typeof condition === "object" &&
          "gte" in condition &&
          condition.gte <= hi &&
          condition.lte >= lo)
    ) {
      const last = ranges.at(-1);
      if (last?.rowEnd === rowStart) last.rowEnd = rowEnd;
      else ranges.push({ rowStart, rowEnd });
    }
    rowStart = rowEnd;
  }
  return ranges;
}
export async function readWhere<T>(
  p: Opened,
  key: string,
  condition: Condition,
  columns: string[],
) {
  const column = p.columns?.find((c) => c.name === key)?.physical ?? key;
  if (p.columns?.length && !p.columns.some((c) => c.name === key && c.physical))
    throw Error("Unknown column " + key);
  const predicate =
    typeof condition === "string"
      ? { $eq: condition }
      : "in" in condition
        ? { $in: condition.in }
        : { $gte: condition.gte, $lte: condition.lte };
  return readRows<T>(p, {
    columns: [...new Set([key, ...columns])],
    filter: { [column]: predicate },
  });
}
