// The error shape shared by every Queria API: {"error": {"code", "message"}}.
// Callers branch on `code` only; `message` is an English sentence for people.

/** Codes every API uses, with their HTTP status */
export const ERROR_STATUS = {
  invalid_request: 400,
  invalid_key: 401,
  key_expired: 401,
  origin_not_allowed: 403,
  key_suspended: 403,
  api_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  payload_too_large: 413,
  rate_limited: 429,
  quota_exceeded: 429,
  internal: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;
export type ErrorStatus = 400 | 401 | 403 | 404 | 405 | 409 | 413 | 422 | 429 | 500 | 502 | 503;

/** An error an API throws to answer with its own code. Codes outside ERROR_STATUS go in the API's openapi.json */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: ErrorStatus = ERROR_STATUS[code as ErrorCode] ?? 400,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** Data could not be read (data.queria.io is down, the dataset is frozen, a file is missing). Answered as `internal` */
export class Unavailable extends Error {}

export const errorBody = (code: string, message: string) => ({ error: { code, message } });

export const errorResponse = (e: ApiError): Response =>
  Response.json(errorBody(e.code, e.message), {
    status: e.status,
    headers: { "Cache-Control": "no-store", ...e.headers },
  });
