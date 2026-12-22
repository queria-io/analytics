import { type RouteConfig, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { ApiError } from "./errors";

/** Check one level of input. Only URL queries accept the shared browser key. */
export function rejectUnknown(
  params: URLSearchParams | Record<string, unknown>,
  allowed: readonly string[],
) {
  const query = params instanceof URLSearchParams;
  for (const name of query ? params.keys() : Object.keys(params)) {
    if (query && name === "key") continue;
    if (!allowed.includes(name))
      throw new ApiError("invalid_request", `Unknown parameter: ${name}`);
  }
}

// Clone request schemas once at registration. Keep checks, transforms and OpenAPI
// metadata, and leave shared response schemas and explicit catchalls alone.
function strictInput(schema: z.core.$ZodType): z.core.$ZodType {
  const parent = { parent: true };
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(
      Object.entries(schema.shape).map(([key, value]) => [key, strictInput(value)]),
    );
    return z.clone(
      schema,
      { ...schema.def, shape, catchall: schema.def.catchall ?? z.never() },
      parent,
    );
  }
  if (schema instanceof z.ZodArray)
    return z.clone(schema, { ...schema.def, element: strictInput(schema.element) }, parent);
  if (schema instanceof z.ZodTuple) {
    const { items, rest } = schema.def;
    return z.clone(
      schema,
      { ...schema.def, items: items.map(strictInput), rest: rest && strictInput(rest) },
      parent,
    );
  }
  if (schema instanceof z.ZodRecord)
    return z.clone(schema, { ...schema.def, valueType: strictInput(schema.valueType) }, parent);
  if (schema instanceof z.ZodUnion)
    return z.clone(schema, { ...schema.def, options: schema.options.map(strictInput) }, parent);
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  )
    return z.clone(schema, { ...schema.def, innerType: strictInput(schema.unwrap()) }, parent);
  if (schema instanceof z.ZodPipe)
    return z.clone(
      schema,
      { ...schema.def, in: strictInput(schema.in), out: strictInput(schema.out) },
      parent,
    );
  return schema;
}

export function checkParameters<R extends RouteConfig>(
  route: R,
  sessionPaths: readonly string[],
): R {
  const { query, body } = route.request ?? {};
  const input = query instanceof z.ZodPipe ? query.in : query;
  const allowed = input instanceof z.ZodObject ? Object.keys(input.shape) : [];
  const checkQuery: MiddlewareHandler = (c, next) => {
    const session = c.req.method === "GET" && sessionPaths.includes(c.req.path);
    rejectUnknown(new URL(c.req.url).searchParams, session ? [...allowed, "session"] : allowed);
    return next();
  };
  const handlers = route.middleware ?? [];
  const middleware = [checkQuery, ...(Array.isArray(handlers) ? handlers : [handlers])];
  // The middleware has already checked every query name. Let Zod drop shared
  // names that the handler did not declare, even for a strict query object.
  const request =
    query instanceof z.ZodObject && query.def.catchall instanceof z.ZodNever
      ? { ...route.request, query: query.strip() }
      : route.request;
  if (!body) return { ...route, middleware, request };
  const content = Object.fromEntries(
    Object.entries(body.content).map(([type, media]) => [
      type,
      /[/+]json$/.test(type) && media && "schema" in media && media.schema instanceof z.ZodType
        ? { ...media, schema: strictInput(media.schema) }
        : media,
    ]),
  );
  return { ...route, middleware, request: { ...request, body: { ...body, content } } };
}
