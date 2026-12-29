// API key check. Calls the queria.io key Worker (queria-api-keys) over the service binding KEYS
// and refuses invalid keys, unregistered Origins and calls over the limit before any data is read.
// Without KEYS (pnpm dev, tests, self-hosting) nothing is checked.

/** Where the key came from. The key Worker accepts `query` only for browser keys (with registered Origins) */
export type KeyPlace = "header" | "query";

export type KeyCheck = {
  api: string;
  key: string | null;
  place: KeyPlace | null;
  origin: string | null;
  /** Referer. The caller's site when Origin is absent (img loads) */
  referer: string | null;
  ip: string | null;
  /** Units to count. Batch endpoints pass the number of rows. 1 if absent */
  units?: number;
  /** Autocomplete session used to group calls for counting */
  session?: string | null;
};

export type KeyCheckResult =
  | { ok: true; accountId?: string; tier: string; usedRatio?: number | null }
  | {
      ok: false;
      status: 400 | 401 | 403 | 429;
      code:
        | "invalid_request"
        | "invalid_key"
        | "key_expired"
        | "origin_not_allowed"
        | "api_not_allowed"
        | "key_suspended"
        | "rate_limited"
        | "quota_exceeded";
      message: string;
      /** Seconds until the next call is accepted, for Retry-After */
      retryAfter?: number;
    };

/** RPC of queria-api-keys */
export interface KeyService {
  recordDataUsage?(event: { accountId: string; channel: "api"; bytes: number }): Promise<void>;
  check(input: KeyCheck): Promise<KeyCheckResult>;
}

/**
 * The key and where it came from: `Authorization: Bearer` first, then the `key` query.
 * A non-Bearer Authorization is passed as is so the check answers invalid_key
 */
export const keyOf = (request: Request): { key: string; place: KeyPlace } | null => {
  const auth = request.headers.get("authorization");
  if (auth) return { key: /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? auth, place: "header" };
  const query = new URL(request.url).searchParams.get("key");
  return query ? { key: query, place: "query" } : null;
};

export const checkKey = async (
  keys: KeyService | undefined,
  api: string,
  request: Request,
  count: Pick<KeyCheck, "units" | "session"> = {},
): Promise<KeyCheckResult> => {
  if (!keys) return { ok: true, tier: "unchecked" };
  const found = keyOf(request);
  return keys.check({
    api,
    key: found?.key ?? null,
    place: found?.place ?? null,
    origin: request.headers.get("origin"),
    referer: request.headers.get("referer"),
    ip: request.headers.get("cf-connecting-ip"),
    ...count,
  });
};

/** The URL without `key`, for cache keys. One answer is kept once, not once per key */
export const withoutKey = (url: URL): URL => {
  const copy = new URL(url);
  copy.searchParams.delete("key");
  return copy;
};
