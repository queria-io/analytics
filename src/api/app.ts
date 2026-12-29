// The Hono app every API starts from: the error shape, CORS, the key check on /v1/* and the shared schemas.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, Env } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { ApiError, ERROR_STATUS, type ErrorCode, errorResponse, Unavailable } from "./errors";
import { checkKey, type KeyCheck, type KeyService } from "./keys";
import { checkParameters } from "./parameters";

export const ErrorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string() }) })
  .openapi("Error");

export const SessionSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/)
  .optional();

export const SourceSchema = z
  .object({
    dataset: z.string().openapi({ example: "queria/places" }),
    version: z.string().openapi({ description: "Version of the data the answer used" }),
    attribution: z
      .string()
      .openapi({ description: "Show this with the results when you publish them" }),
  })
  .openapi("Source");

export const fail = (code: ErrorCode, message: string): Response =>
  errorResponse(new ApiError(code, message, ERROR_STATUS[code]));

/** Throws the error for the app's onError to answer. For handlers whose responses are typed (app.openapi) */
export const reject = (
  code: ErrorCode,
  message: string,
  headers?: Record<string, string>,
): never => {
  throw new ApiError(code, message, ERROR_STATUS[code], headers);
};

/** The request's waitUntil. app.request in tests has no ExecutionContext */
export const waitUntilOf = (c: Context): ((p: Promise<unknown>) => void) | undefined => {
  try {
    const ctx = c.executionCtx;
    return (p) => ctx.waitUntil(p);
  } catch {
    return undefined;
  }
};

export type ApiBindings = { KEYS?: KeyService };

/** A validation issue: where in the input, and what is wrong */
export type Issue = { path: readonly PropertyKey[]; message: string };

const tiers = new WeakMap<Request, string>();

/** The tier of the key the request passed (free, pro, ...). "unchecked" without KEYS, undefined outside /v1/* */
export const tierOf = (c: Context): string | undefined => tiers.get(c.req.raw);

/**
 * The rows a batch call carries, from its JSON body ({} when there is none) and its query.
 * Return undefined for a call the handler will refuse: it counts as 1
 */
export type UnitsOf = (body: Record<string, unknown>, query: URLSearchParams) => number | undefined;

/** The length of `list` when it has 1 to `max` rows, for UnitsOf */
export const rows = (list: unknown, max: number): number | undefined =>
  Array.isArray(list) && list.length >= 1 && list.length <= max ? list.length : undefined;

/** Larger bodies are refused on the paths in `units`: their rows are not counted */
const UNITS_BODY_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body as JSON, read from a copy so the handler can read it again. {} if it is not a JSON object, undefined if it is too large */
const bodyIn = async (request: Request): Promise<Record<string, unknown> | undefined> => {
  if (request.method !== "POST" || !request.body) return {};
  const reader = request.clone().body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > UNITS_BODY_BYTES) {
      // Not awaited: a copy's cancel settles only when the handler's side is done too
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  try {
    const body: unknown = JSON.parse(await new Blob(chunks).text());
    return isRecord(body) ? body : {};
  } catch {
    return {};
  }
};

/** The units of a batch call, or undefined when its body is too large to count */
const unitsIn = async (request: Request, unitsOf: UnitsOf): Promise<number | undefined> => {
  const body = await bodyIn(request);
  if (!body) return undefined;
  const units = unitsOf(body, new URL(request.url).searchParams);
  return units !== undefined && Number.isInteger(units) && units >= 1 ? units : 1;
};

/**
 * A new app for the API `api` (the name in queria-api-keys). Invalid input is invalid_request,
 * ApiError is answered with its code, Unavailable and anything else with internal
 */
export const apiApp = <E extends Env & { Bindings: ApiBindings }>(
  api: string,
  /** The message for invalid input, if the API words it itself. Defaults to "<path>: <message>" of the first issue */
  invalidMessage?: (issues: readonly Issue[], path: string) => string,
  options?: { sessionPaths?: readonly string[]; units?: Readonly<Record<string, UnitsOf>> },
) => {
  const app = new OpenAPIHono<E>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const { issues } = result.error;
      const unknown = issues.find((issue) => issue.code === "unrecognized_keys");
      if (unknown) return fail("invalid_request", `Unknown parameter: ${unknown.keys[0]}`);
      const issue = issues[0];
      return fail(
        "invalid_request",
        invalidMessage?.(issues, c.req.path) ??
          `${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`,
      );
    },
  });
  const register = app.openapi;
  app.openapi = (route, handler, hook) =>
    register(checkParameters(route, options?.sessionPaths ?? []), handler, hook);
  app.onError((err) => {
    if (err instanceof ApiError) return errorResponse(err);
    // Hono throws 400 when the body is not JSON, before validation
    if (err instanceof HTTPException && err.status === 400)
      return fail("invalid_request", "Cannot read the request body as JSON");
    // and 415 when the Content-Type is missing or is not JSON
    if (err instanceof HTTPException && err.status === 415)
      return fail("invalid_request", "Send the body as JSON with Content-Type: application/json");
    console.error(err);
    return fail("internal", err instanceof Unavailable ? "Cannot read the data" : "Server error");
  });
  app.notFound(() => fail("not_found", "No such endpoint"));
  app.use(
    "*",
    cors({ origin: "*", allowMethods: ["GET", "POST"], exposeHeaders: ["Retry-After"] }),
  );
  app.use("/v1/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const count: Pick<KeyCheck, "session" | "units"> = {};
    const unitsOf = options?.units?.[c.req.path];
    const units = unitsOf ? await unitsIn(c.req.raw, unitsOf) : undefined;
    const tooLarge = unitsOf !== undefined && units === undefined;
    if (unitsOf) count.units = units ?? 1;
    if (c.req.method === "GET" && options?.sessionPaths?.includes(c.req.path)) {
      const values = c.req.queries("session");
      if (values) {
        const session = SessionSchema.safeParse(values.length === 1 ? values[0] : values);
        if (!session.success) {
          return fail(
            "invalid_request",
            "session must be a single value matching ^[A-Za-z0-9_-]{8,64}$",
          );
        }
        count.session = session.data;
      }
    }
    const checked = await checkKey(c.env.KEYS, api, c.req.raw, count);
    if (checked.ok) {
      if (tooLarge) return fail("payload_too_large", "The body must be 1 MiB or smaller");
      tiers.set(c.req.raw, checked.tier);
      await next();
      const { accountId } = checked;
      const keys = c.env.KEYS;
      if (!accountId || !keys || c.req.method === "HEAD" || !c.res.ok || !c.res.body) return;
      // Count the outgoing body, including cache hits. Do not buffer or clone the response.
      const wait = waitUntilOf(c);
      const reader = c.res.body.getReader();
      let bytes = 0;
      const finish = () => {
        if (!bytes) return;
        const event = { accountId, channel: "api" as const, bytes };
        bytes = 0;
        const send = async () => {
          try {
            await keys.recordDataUsage?.(event);
          } catch {
            console.warn("data usage recording failed");
          }
        };
        const sent = send();
        wait?.(sent);
      };
      c.res = new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              try {
                const part = await reader.read();
                if (part.done) {
                  finish();
                  controller.close();
                } else {
                  controller.enqueue(part.value);
                  bytes += part.value.byteLength;
                }
              } catch (error) {
                finish();
                controller.error(error);
              }
            },
            cancel(reason) {
              finish();
              return reader.cancel(reason);
            },
          },
          { highWaterMark: 0 },
        ),
        c.res,
      );
      return;
    }
    const headers: Record<string, string> =
      checked.retryAfter === undefined ? {} : { "Retry-After": String(checked.retryAfter) };
    return errorResponse(new ApiError(checked.code, checked.message, checked.status, headers));
  });
  app.openAPIRegistry.register("Error", ErrorSchema);
  return app;
};
