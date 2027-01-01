import { createRoute, z } from "@hono/zod-openapi";
import { validator } from "hono/validator";
import { describe, expect, it } from "vitest";

import { apiApp, rows, tierOf } from "../src/api/app";
import { ApiError, Unavailable } from "../src/api/errors";
import { type KeyService, keyOf } from "../src/api/keys";
import { rejectUnknown } from "../src/api/parameters";

const keys = (
  result: Awaited<ReturnType<KeyService["check"]>>,
  seen: unknown[] = [],
): KeyService => ({
  check: async (input) => {
    seen.push(input);
    return result;
  },
});

const appWith = (service?: KeyService) => {
  const app = apiApp<{ Bindings: { KEYS?: KeyService } }>("places");
  app.get("/v1/ok", (c) => c.json({ ok: true, tier: tierOf(c) }));
  app.get("/v1/own", () => {
    throw new ApiError("job_running", "A job is running", 409);
  });
  app.post(
    "/v1/json",
    validator("json", (v) => v),
    (c) => c.json(c.req.valid("json")),
  );
  app.get("/v1/down", () => {
    throw new Unavailable("x");
  });
  return (path: string, init?: RequestInit) => app.request(path, init, { KEYS: service });
};

describe("keyOf", () => {
  it("prefers the Bearer header to the key query", () => {
    const r = new Request("https://x/v1?key=qa_q", { headers: { Authorization: "Bearer qa_h" } });
    expect(keyOf(r)).toEqual({ key: "qa_h", place: "header" });
  });
  it("tells a key in the query", () => {
    expect(keyOf(new Request("https://x/v1?key=qa_q"))).toEqual({ key: "qa_q", place: "query" });
    expect(keyOf(new Request("https://x/v1"))).toBeNull();
  });
});

describe("apiApp", () => {
  it("passes the key, where it came from and the API to the check", async () => {
    const seen: unknown[] = [];
    const res = await appWith(keys({ ok: true, tier: "free" }, seen))(
      "/v1/ok?key=qa_1&session=abc-1234",
    );
    expect(await res.json()).toEqual({ ok: true, tier: "free" });
    expect(seen[0]).toMatchObject({ api: "places", key: "qa_1", place: "query" });
    expect(seen[0]).not.toHaveProperty("session");
  });
  it("answers a refused key with its code and Retry-After", async () => {
    const res = await appWith(
      keys({ ok: false, status: 429, code: "rate_limited", message: "Too many", retryAfter: 30 }),
    )("/v1/ok");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(await res.json()).toEqual({ error: { code: "rate_limited", message: "Too many" } });
  });
  it("answers own codes, unavailable data and unknown paths in the shared shape", async () => {
    const call = appWith();
    expect((await call("/v1/own")).status).toBe(409);
    const down = await call("/v1/down");
    expect(down.status).toBe(500);
    expect(await down.json()).toEqual({
      error: { code: "internal", message: "Cannot read the data" },
    });
    expect((await call("/v1/none")).status).toBe(404);
    const bad = await call("/v1/json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(bad.status).toBe(400);
  });
});

describe("a body that is not declared as JSON", () => {
  const app = apiApp("t");
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/items",
      request: {
        body: {
          required: true,
          content: { "application/json": { schema: z.object({ id: z.string() }) } },
        },
      },
      responses: { 200: { description: "ok" } },
    }),
    (c) => c.text("ok"),
  );
  it.each([undefined, "application/x-www-form-urlencoded", "text/plain"])(
    "is invalid_request with Content-Type %s",
    async (type) => {
      const response = await app.request(
        "/v1/items",
        {
          method: "POST",
          headers: type ? { "Content-Type": type } : {},
          body: JSON.stringify({ id: "a" }),
        },
        {},
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "invalid_request",
          message: "Send the body as JSON with Content-Type: application/json",
        },
      });
    },
  );
});

describe("invalidMessage", () => {
  it("words invalid input as the API says", async () => {
    const app = apiApp("t", (issues, path) => `${path}: ${issues.length} bad`);
    app.openapi(
      createRoute({
        method: "get",
        path: "/q",
        request: { query: z.object({ n: z.string().regex(/^\d+$/) }) },
        responses: { 200: { description: "ok" } },
      }),
      (c) => c.text("ok"),
    );
    const response = await app.request("/q?n=x");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_request", message: "/q: 1 bad" },
    });
  });
});

describe("unknown parameters", () => {
  const app = apiApp("t", () => "Invalid value", { sessionPaths: ["/v1/suggest"] });
  const responses = { 200: { description: "ok" } };
  const item = z.object({ id: z.string() }).openapi("Item");
  const schema = z.object({
    items: z.array(item).optional(),
    byName: z.record(z.string(), item).optional(),
    processed: z.preprocess((value) => value, item).optional(),
    tuple: z.tuple([item], item).optional(),
  });
  app.openapi(createRoute({ method: "get", path: "/v1/suggest", responses }), (c) => c.text("ok"));
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/items",
      request: { body: { required: true, content: { "application/json": { schema } } } },
      responses,
    }),
    (c) => c.text("ok"),
  );
  const post = (body: unknown, query = "") =>
    app.request(
      "/v1/items" + query,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      {},
    );

  it("allows shared queries on their routes even without a query schema", async () => {
    expect((await app.request("/v1/suggest?key=qa_q&session=abc_1234", {}, {})).status).toBe(200);
    expect((await post({}, "?key=qa_q")).status).toBe(200);
    const res = await post({}, "?session=abc_1234");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_request", message: "Unknown parameter: session" },
    });
  });

  it("keeps the browser key out of a strict query schema", async () => {
    const strict = apiApp("t");
    strict.openapi(
      createRoute({
        method: "get",
        path: "/v1/search",
        request: { query: z.strictObject({ q: z.string() }) },
        responses,
      }),
      (c) => c.json(c.req.valid("query")),
    );
    const res = await strict.request("/v1/search?q=a&key=qa_q", {}, {});
    expect(await res.json()).toEqual({ q: "a" });
  });

  it.each([
    { key: "qa_q" },
    { processed: { id: "a", key: 1 } },
    { tuple: [{ id: "a", key: 1 }] },
    { tuple: [{ id: "a" }, { id: "b", key: 1 }] },
    { items: [{ id: "a" }, { id: "b", key: 1 }] },
    { byName: { name: { id: "a", key: 1 } } },
  ])("reports the first unknown JSON key in %j", async (body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "invalid_request", message: "Unknown parameter: key" },
    });
  });

  it("accepts declared keys after preprocessing and in tuple items", async () => {
    const res = await post({ processed: { id: "a" }, tuple: [{ id: "b" }, { id: "c" }] });
    expect(res.status).toBe(200);
  });

  it("preserves named schemas and only makes the request strict", async () => {
    expect(item.parse({ id: "a", extra: true })).toEqual({ id: "a" });
    expect((await post({ byName: { name: { id: "a" } } })).status).toBe(200);
    const doc = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "1" },
    });
    expect(doc.components?.schemas?.Item).toMatchObject({ additionalProperties: false });
  });

  it("checks one level of hand-written inputs and only exempts query keys", () => {
    rejectUnknown(new URLSearchParams("key=qa_q&q=a"), ["q"]);
    rejectUnknown({ q: { nested: true } }, ["q"]);
    expect(() => rejectUnknown({ key: "qa_q" }, [])).toThrow(ApiError);
    expect(() => rejectUnknown(new URLSearchParams("limt=5"), ["limit"])).toThrow(
      "Unknown parameter: limt",
    );
  });
});

describe("units", () => {
  const seen: { units?: number }[] = [];
  const app = apiApp<{ Bindings: { KEYS?: KeyService } }>("t", undefined, {
    units: {
      "/v1/batch": (body, query) => rows(body.items ?? query.getAll("item"), 3),
    },
  });
  app.post("/v1/batch", async (c) => c.json(await c.req.json()));
  app.get("/v1/batch", (c) => c.text("ok"));
  app.get("/v1/one", (c) => c.text("ok"));
  const service = keys({ ok: true, tier: "free" }, seen);
  const post = (body: string) =>
    app.request(
      "/v1/batch",
      { method: "POST", headers: { "Content-Type": "application/json" }, body },
      { KEYS: service },
    );
  const unitsOf = async (call: () => Response | Promise<Response>) => {
    seen.length = 0;
    await call();
    return seen[0]?.units;
  };

  it("counts the rows of a batch body, and the handler still reads the body", async () => {
    seen.length = 0;
    const res = await post('{"items":["a","b","c"]}');
    expect(seen[0]?.units).toBe(3);
    expect(await res.json()).toEqual({ items: ["a", "b", "c"] });
  });

  it("counts the repeated query of a GET batch", async () => {
    expect(await unitsOf(() => app.request("/v1/batch?item=a&item=b", {}, { KEYS: service }))).toBe(
      2,
    );
  });

  it("counts 1 for a call the handler refuses", async () => {
    expect(await unitsOf(() => post('{"items":["a","b","c","d"]}'))).toBe(1);
    expect(await unitsOf(() => post('{"items":[]}'))).toBe(1);
    expect(await unitsOf(() => post("not json"))).toBe(1);
    expect(await unitsOf(() => post(`{"items":["${"a".repeat(1024 * 1024)}"]}`))).toBe(1);
  });

  it("refuses a body too large to count, whatever fills it", async () => {
    const res = await post('{"items":["a","b","c"]}' + " ".repeat(1024 * 1024));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: "payload_too_large" } });
  });

  it("passes no units on other paths", async () => {
    expect(await unitsOf(() => app.request("/v1/one", {}, { KEYS: service }))).toBeUndefined();
  });
});
