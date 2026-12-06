// API キーの照合。queria.io の照合の Worker (queria-api-keys) を service binding (KEYS) で呼び、
// 無効なキー・登録していない Origin・上限は、データを読む前に断る。
// geocoder・places-search・company-resolver・profile・routes・analytics に同じファイルを置く
//
// キーは `key` の問い合わせか `Authorization: Bearer` で受ける。キーなしの呼び出しは試用として
// IP ごとに数える。KEYS が無いとき (pnpm dev・試験) は照合しない

export type KeyCheck = {
  api: string;
  key: string | null;
  origin: string | null;
  ip: string | null;
};

export type KeyCheckResult =
  | { ok: true; tier: "trial" | "free" | "pro" }
  | {
      ok: false;
      status: 401 | 403 | 429;
      code: "invalid_key" | "origin_not_allowed" | "key_suspended" | "rate_limited";
      message: string;
    };

/** queria-api-keys の RPC */
export interface KeyService {
  check(input: KeyCheck): Promise<KeyCheckResult>;
}

/**
 * `key` の問い合わせを先に見て、無ければ `Authorization: Bearer` を見る。
 * Bearer でない Authorization はそのまま渡し、照合で無効なキー (401) にする。キーなしの試用には落とさない
 */
export const keyOf = (request: Request): string | null => {
  const query = new URL(request.url).searchParams.get("key");
  if (query) return query;
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  return /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? auth;
};

export const checkKey = async (
  keys: KeyService | undefined,
  api: string,
  request: Request,
): Promise<KeyCheckResult> => {
  if (!keys) return { ok: true, tier: "trial" };
  // ここで待って、照合の失敗を呼び手の catch まで同じ Promise で届ける
  const result = await keys.check({
    api,
    key: keyOf(request),
    origin: request.headers.get("origin"),
    ip: request.headers.get("cf-connecting-ip"),
  });
  return result;
};

/** 応答のキャッシュの鍵から外す問い合わせ。キーごとに同じ答えを別々に持たない */
export const withoutKey = (url: URL): URL => {
  const copy = new URL(url);
  copy.searchParams.delete("key");
  return copy;
};
