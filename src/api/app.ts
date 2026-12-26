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
 * A new app for the API `api` (the name in queria-api-keys). Invalid input is invalid_request,
 * ApiError is answered with its code, Unavailable and anything else with internal
 */
export const apiApp = <E extends Env & { Bindings: ApiBindings }>(
  api: string,
  /** The message for invalid input, if the API words it itself. Defaults to "<path>: <message>" of the first issue */
  invalidMessage?: (issues: readonly Issue[], path: string) => string,
  options?: { sessionPaths?: readonly string[] },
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
    const count: Pick<KeyCheck, "session"> = {};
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
      tiers.set(c.req.raw, checked.tier);
      return next();
    }
    const headers: Record<string, string> =
      checked.retryAfter === undefined ? {} : { "Retry-After": String(checked.retryAfter) };
    return errorResponse(new ApiError(checked.code, checked.message, checked.status, headers));
  });
  app.openAPIRegistry.register("Error", ErrorSchema);
  return app;
};
