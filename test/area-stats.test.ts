import { describe, expect, it } from "vitest";
import { memoryNetwork, saturationTable, twoWay } from "./fixture";
import type { LoadEstimates } from "../src/estimates";
import { type Load, type LoadStats, makeApp } from "../src/index";

/** 東西に 100m おきの 40 個の節点を結ぶ道。徒歩で 1 区間 75 秒 (分速 80m) */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
/** ORIGIN in the API's field names */
const AT = { latitude: ORIGIN.lat, longitude: ORIGIN.lng };
const lon = Array.from(
  { length: 40 },
  (_, i) => ORIGIN.lng + ((i - 20) * 100) / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)),
);
const { network } = memoryNetwork(
  lon,
  lon.map(() => ORIGIN.lat),
  twoWay(lon.slice(1).map((_, i) => [i, i + 1, 75])),
);
const load: Load = async () => ({ version: "routes-20261202-abcdef12", network: () => network });
/** どの 250m メッシュにも 100 人・40 世帯が住む。読んだメッシュの数を数える */
let read = 0;
const loadStats: LoadStats = async () => ({
  version: "area_profile-20261202-abcdef12",
  rows: async (codes, withPercentile) => {
    read += codes.length;
    return codes.map((mesh_code) => ({
      mesh_code,
      census_population: 100n,
      census_households: 40n,
      ...(withPercentile && { census_population_pct_national: 50 }),
    }));
  },
  points: async () => [],
  // 中心の町丁目、約 900m 東の町丁目、中心にある秘匿の町丁目
  ages: async (codes) =>
    [
      {
        longitude: ORIGIN.lng,
        latitude: ORIGIN.lat,
        male_0_4: 10,
        female_75_over: 7,
        age_unknown: 2,
      },
      { longitude: ORIGIN.lng + 0.01, latitude: ORIGIN.lat, male_0_4: 100, age_unknown: 0 },
      { longitude: ORIGIN.lng, latitude: ORIGIN.lat, male_0_4: null, age_unknown: null },
    ].map((row) => ({ ...row, mesh_250m_code: codes[0] })),
});
/** 2021 年はどのメッシュにも 110 人、2022 年は 120 人が住む */
const loadEstimates: LoadEstimates = async () => ({
  version: "population_estimates-20261226-abcdef12",
  years: [2021, 2022],
  rows: async (codes, year) =>
    codes.map((mesh_code) => ({
      mesh_code,
      population: year === 2021 ? 110 : 120,
      population_under_15: 10,
      population_15_64: 70,
      population_65_over: 30,
      population_75_over: 15,
    })),
});
const app = makeApp(
  load,
  loadStats,
  () => async () => saturationTable(ORIGIN),
  () => loadEstimates,
);
const env = {
  DATASET: "queria/routes",
  STATS_DATASET: "queria/area_profile",
  ESTIMATES_DATASET: "queria/population_estimates",
};

type Body = {
  geometry: { type: string; coordinates: [number, number][][][] };
  properties: {
    stats: {
      census: Record<string, number>;
      estimates?: Record<string, unknown>;
      meshes?: unknown[];
    };
    [key: string]: unknown;
  };
  source: unknown;
  routing_source?: unknown;
  error: { code: string; message: string };
};
const json = async (res: Response) => (await res.json()) as Body;
const post = async (body: unknown) =>
  app.request(
    "/v1/stats",
    { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    env,
  );

const postSaturation = (area: unknown) =>
  app.request(
    "/v1/saturation",
    {
      method: "POST",
      body: JSON.stringify({ area, industry: "58" }),
      headers: { "Content-Type": "application/json" },
    },
    env,
  );

/** 中心から東西南北に約 1km の正方形 (時計回りで渡す) */
const square = (d: number): [number, number][] => [
  [ORIGIN.lng - d, ORIGIN.lat - d],
  [ORIGIN.lng - d, ORIGIN.lat + d],
  [ORIGIN.lng + d, ORIGIN.lat + d],
  [ORIGIN.lng + d, ORIGIN.lat - d],
  [ORIGIN.lng - d, ORIGIN.lat - d],
];

describe("GET /v1/stats", () => {
  it("rejects an unknown query parameter", async () => {
    const res = await app.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&radius=1000&limt=5`,
      {},
      env,
    );
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({
      code: "invalid_request",
      message: "Unknown parameter: limt",
    });
  });

  it.each(["91", "-90.01", "", "0x10", "abc"])("rejects latitude %s", async (latitude) => {
    const res = await app.request(`/v1/stats?latitude=${latitude}&longitude=0&radius=500`, {}, env);
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/^latitude: /),
    });
  });

  it("accepts coordinates outside Japan and requires JSON numbers", async () => {
    expect((await post({ center: { latitude: -90, longitude: 180 }, radius: 500 })).status).toBe(
      200,
    );
    for (const center of [
      { ...AT, latitude: "35" },
      { ...AT, longitude: -181 },
      { ...AT, latitude: 91 },
    ]) {
      const res = await post({ center, radius: 500 });
      expect(res.status).toBe(400);
      expect((await json(res)).error.code).toBe("invalid_request");
    }
  });

  it("returns no meshes west of the regional grid", async () => {
    const res = await app.request(
      "/v1/stats?latitude=35&longitude=0&radius=500&stats=census,meshes",
      {},
      env,
    );
    expect(res.status).toBe(200);
    expect((await json(res)).properties.stats).toMatchObject({
      census: { meshes: 0, population: 0 },
      meshes: [],
    });
  });

  it("keeps only valid 250 m codes when a circle crosses the grid boundary", async () => {
    const res = await app.request(
      "/v1/stats?latitude=35&longitude=110&radius=500&stats=meshes",
      {},
      env,
    );
    const meshes = (await json(res)).properties.stats.meshes;
    expect(meshes).toBeDefined();
    expect(meshes?.length).toBeGreaterThan(0);
    for (const mesh of meshes ?? [])
      expect(mesh).toMatchObject({ mesh_code: expect.stringMatching(/^5210\d{6}$/) });
  });

  it("apportions the census of the meshes a circle covers", async () => {
    const res = await app.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&radius=1000`,
      {},
      env,
    );
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/geo+json");
    expect(body.properties).toMatchObject({ center: AT, radius: 1000 });
    // 半径 1km の円は 250m メッシュ (約 6.5 万 m²) 約 48 個分
    expect(body.properties.stats.census.population).toBeGreaterThan(4500);
    expect(body.properties.stats.census.population).toBeLessThan(5100);
    expect(body.source).toEqual({
      dataset: "queria/area_profile",
      version: "area_profile-20261202-abcdef12",
      attribution: expect.stringContaining("国勢調査"),
    });
  });

  it("refuses a radius over 10km", async () => {
    const res = await app.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&radius=10001`,
      {},
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /v1/stats", () => {
  it("rejects an unknown JSON key", async () => {
    const res = await post({ center: AT, radius: 1000, stat: ["census"] });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({
      code: "invalid_request",
      message: "Unknown parameter: stat",
    });
  });

  it("rejects an unknown key in a GeoJSON geometry", async () => {
    const res = await post({
      area: { type: "Polygon", coordinates: [square(0.01)], typo: true },
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({
      code: "invalid_request",
      message: "Unknown parameter: typo",
    });
  });

  it("takes a GeoJSON polygon in either orientation, in a Feature", async () => {
    const polygon = { type: "Polygon", coordinates: [square(0.01)] };
    const [a, b] = await Promise.all([
      post({ area: polygon, stats: ["census", "meshes"] }).then(json),
      post({
        area: {
          type: "Feature",
          properties: { name: "square" },
          source: { dataset: "queria/routes", version: "test", attribution: "test" },
          geometry: { ...polygon, coordinates: [square(0.01).toReversed()] },
        },
        stats: ["census", "meshes"],
      }).then(json),
    ]);

    expect(a.properties.stats.census.population).toBeGreaterThan(0);
    expect(a.properties.stats.census).toEqual(b.properties.stats.census);
    expect(a.properties.stats.meshes?.length).toBe(a.properties.stats.census.meshes);
  });

  it("takes an isochrone of the routes API as it is, as a Feature or its geometry", async () => {
    // GET /v1/isochrone of the routes API answers a MultiPolygon Feature with its own properties and source
    const isochrone = {
      type: "Feature",
      geometry: { type: "MultiPolygon", coordinates: [[square(0.01)]] },
      properties: {
        mode: "walk",
        minutes: 5,
        direction: "in",
        slope: true,
        walk_speed: 80,
        spacing_m: 90,
      },
      source: {
        dataset: "queria/routes",
        version: "routes-20261202-abcdef12",
        attribution: "test",
      },
    };
    for (const area of [isochrone, isochrone.geometry]) {
      expect((await post({ area })).status).toBe(200);
    }
  });

  it.each(["district", 0])("accepts Feature id %s and 2D or 3D bounding boxes", async (id) => {
    const [west, south] = square(0.01)[0];
    const [east, north] = square(0.01)[2];
    const bbox = [west, south, east, north];
    const polygon = { type: "Polygon", coordinates: [square(0.01)], bbox };
    const feature = { type: "Feature", id, bbox, geometry: polygon, properties: null };
    expect((await post({ area: feature })).status).toBe(200);
    const ring = square(0.01).map(([x, y]) => [x, y, 10]);
    const multi = {
      type: "MultiPolygon",
      coordinates: [[ring]],
      bbox: [west, south, 10, east, north, 10],
    };
    expect((await post({ area: multi })).status).toBe(200);
    const collection = { type: "FeatureCollection", features: [feature], bbox };
    expect((await post({ area: collection })).status).toBe(200);
    expect((await post({ area: { ...collection, features: [feature, feature] } })).status).toBe(
      400,
    );
  });

  it("accepts the stats Feature and a collection with polygon geometries as area", async () => {
    const one = await post({ center: AT, radius: 500 });
    const many = await post({ points: [AT], radius: 500, geometry: true });
    const byRoad = await post({ points: [AT], isochrone: { minutes: 5 }, geometry: true });
    for (const res of [one, many, byRoad]) {
      expect(res.status).toBe(200);
      const area = await res.json();
      expect((await post({ area })).status).toBe(200);
      expect((await postSaturation(area)).status).toBe(200);
    }
  });

  it("rejects invalid GeoJSON metadata and unknown Feature members", async () => {
    const geometry = { type: "Polygon", coordinates: [square(0.01)] };
    const feature = { type: "Feature", geometry };
    for (const extra of [{ id: true }, { bbox: [1, 2] }, { routing_sorce: {} }]) {
      const res = await post({ area: { ...feature, ...extra } });
      expect(res.status).toBe(400);
      expect((await json(res)).error.code).toBe("invalid_request");
    }
  });

  it("leaves out a hole", async () => {
    const whole = await post({ area: { type: "Polygon", coordinates: [square(0.01)] } }).then(json);
    const holed = await post({
      area: { type: "Polygon", coordinates: [square(0.01), square(0.005)] },
    }).then(json);

    expect(holed.properties.stats.census.population).toBeCloseTo(
      whole.properties.stats.census.population * 0.75,
      -1,
    );
  });

  it("takes a circle", async () => {
    const res = await post({ center: AT, radius: 500 });
    expect((await json(res)).properties.stats.census.population).toBeGreaterThan(1000);
  });

  it("refuses both or neither of an area and a circle, and too large or overlapping an area", async () => {
    const both = await post({
      area: { type: "Polygon", coordinates: [square(0.01)] },
      center: AT,
      radius: 500,
    });
    const neither = await post({ center: AT });
    const large = await post({ area: { type: "Polygon", coordinates: [square(0.5)] } });
    const outside = await post({
      area: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 91],
            [0, 0],
          ],
        ],
      },
    });

    const doubled = await post({
      area: { type: "MultiPolygon", coordinates: [[square(0.01)], [square(0.01)]] },
    });

    expect([both.status, neither.status, large.status, outside.status, doubled.status]).toEqual([
      400, 400, 400, 400, 400,
    ]);
    expect((await json(large)).error.message).toContain("20,000");
  });

  it("takes a city code and counts its meshes whole", async () => {
    const cityApp = makeApp(load, async () => ({
      ...(await loadStats(env)),
      cityMeshes: async (code) => (code === "13212" ? ["5339242211", "5339242212"] : []),
    }));
    const request = (local_government_code: string) =>
      cityApp.request(
        "/v1/stats",
        {
          method: "POST",
          body: JSON.stringify({ local_government_code }),
          headers: { "Content-Type": "application/json" },
        },
        env,
      );
    const body = await json(await request("13212"));

    expect(body.properties.local_government_code).toBe("13212");
    expect(body.properties.stats.census.population).toBeCloseTo(200, 0);
    const checked = await json(await request("132128"));
    expect(checked.properties.local_government_code).toBe("132128");
    expect(checked.properties.stats).toEqual(body.properties.stats);
    const invalid = await request("132129");
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).error).toMatchObject({
      code: "invalid_request",
      message: "local_government_code: Invalid check digit",
    });
    expect((await request("99999")).status).toBe(404);
  });

  it("checks the key of a POST", async () => {
    const KEYS = {
      check: async () => ({
        ok: false as const,
        status: 401 as const,
        code: "invalid_key" as const,
        message: "Invalid API key",
      }),
    };
    const res = await app.request(
      "/v1/stats",
      { method: "POST", body: JSON.stringify({ center: AT, radius: 500 }) },
      { ...env, KEYS },
    );
    expect(res.status).toBe(401);
  });
});

describe("year of /v1/stats", () => {
  const get = (query: string, target = app) =>
    target.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&radius=1000${query}`,
      {},
      env,
    );

  it("adds the estimate of the year and leaves the census as it is", async () => {
    const [plain, dated] = await Promise.all(
      ["", "&year=2022"].map(async (q) => (await json(await get(q))).properties.stats),
    );
    expect(plain.estimates).toBeUndefined();
    expect(dated.census).toEqual(plain.census);
    expect(dated.estimates).toMatchObject({
      year: 2022,
      reference_date: "2022-01-01",
      meshes: plain.census.meshes,
      source: {
        dataset: "queria/population_estimates",
        version: "population_estimates-20261226-abcdef12",
      },
    });
    expect(Number(dated.estimates?.population) / plain.census.population).toBeCloseTo(1.2, 3);
  });

  it("returns the estimate without census and for each point", async () => {
    const one = await json(await post({ center: AT, radius: 1000, stats: ["ages"], year: 2021 }));
    expect(one.properties.stats.census).toBeUndefined();
    const res = await post({ points: [AT, AT], radius: 1000, year: 2021 });
    const { features } = (await res.json()) as { features: Body[] };
    expect(features.map((f) => f.properties.stats.estimates)).toEqual([
      one.properties.stats.estimates,
      one.properties.stats.estimates,
    ]);
  });

  it("rejects years without estimates and servers without the dataset", async () => {
    const early = await get("&year=2020");
    expect(early.status).toBe(400);
    expect((await json(early)).error.message).toBe(
      "year: estimates are available for 2021 to 2022",
    );
    expect((await get("&year=2021.5")).status).toBe(400);
    const without = makeApp(load, loadStats, undefined, () => undefined);
    expect((await get("&year=2021", without)).status).toBe(400);
  });
});

describe("GET /v1/threshold", () => {
  it("returns an empty walk outside the road network without loading route tiles", async () => {
    const withoutRoutes = makeApp(async () => {
      throw new Error("unexpected route load");
    }, loadStats);
    const res = await withoutRoutes.request(
      "/v1/threshold?latitude=35&longitude=180&mode=walk&value=100",
      {},
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      geometry: { type: "MultiPolygon", coordinates: [] },
      properties: { reached: false, minutes: 60, stats: { census: { population: 0 } } },
    });
  });

  const get = async (query: string) =>
    json(
      await app.request(
        `/v1/threshold?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&${query}`,
        {},
        env,
      ),
    );
  const statsAt = async (radius: number) => {
    const res = await app.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&radius=${radius}`,
      {},
      env,
    );
    return (await json(res)).properties.stats.census.population;
  };

  it("finds the least radius whose population reaches the value", async () => {
    const body = await get("mode=circle&value=3000");
    const radius = body.properties.radius as number;

    expect(body.properties).toMatchObject({ mode: "circle", target: "population", reached: true });
    expect(radius % 50).toBe(0);
    expect(await statsAt(radius)).toBeGreaterThanOrEqual(3000);
    expect(await statsAt(radius - 50)).toBeLessThan(3000);
    expect(body.properties.stats.census.population).toBe(await statsAt(radius));
  });

  it("reads each mesh once while widening", async () => {
    read = 0;
    const body = await get("mode=circle&value=3000");
    expect(read).toBe(body.properties.stats.census.meshes);
  });

  it("targets households, and says when the value is not reached", async () => {
    const households = await get("mode=circle&target=households&value=1200");
    const far = await get("mode=circle&value=100000000");

    expect(households.properties.stats.census.households).toBeGreaterThanOrEqual(1200);
    expect(far.properties).toMatchObject({ reached: false, radius: 10000 });
  });

  it("finds the minutes of the walk along the road", async () => {
    const body = await get("value=100&stats=meshes");
    const minutes = body.properties.minutes as number;

    expect(body.properties).toMatchObject({ mode: "walk", reached: true, slope: true });
    expect(minutes).toBeGreaterThan(0);
    expect(body.properties.stats.census.population).toBeGreaterThanOrEqual(100);
    expect(body.properties.stats.meshes?.[0]).toMatchObject({
      percentile: { population: { national: 50 } },
    });
    expect(body.routing_source).toMatchObject({ dataset: "queria/routes" });
    expect(body.geometry.coordinates.length).toBe(1);
    // 道は東西に 2km ずつ (徒歩 25 分) なので、それより遠くは広がらない
    const far = await get("value=100000000");
    expect(far.properties).toMatchObject({ reached: false, minutes: 60 });
  });

  it.each(["walk", "car"])(
    "accepts the entire %s threshold Feature in stats and saturation",
    async (mode) => {
      const area = await get(`mode=${mode}&value=100`);
      expect(area.routing_source).toMatchObject({ dataset: "queria/routes" });

      const stats = await post({ area });
      const saturation = await postSaturation(area);
      expect(stats.status).toBe(200);
      expect((await json(stats)).properties.stats.census).toEqual(area.properties.stats.census);
      expect(saturation.status).toBe(200);
    },
  );

  it("refuses an unknown target", async () => {
    const res = await app.request(
      `/v1/threshold?latitude=${ORIGIN.lat}&longitude=${ORIGIN.lng}&target=income&value=1`,
      {},
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /v1/stats with points", () => {
  type Compared = {
    type: string;
    features: {
      geometry: unknown;
      properties: { id?: string; stats: { census: Record<string, number> } };
    }[];
    isochrone?: Record<string, unknown>;
    radius?: number;
    routing_source?: unknown;
    error: { code: string; message: string };
  };
  const compare = async (body: unknown) => {
    const res = await post(body);
    return { status: res.status, body: (await res.json()) as Compared };
  };
  const statsAt = async (lng: number, radius: number) => {
    const res = await app.request(
      `/v1/stats?latitude=${ORIGIN.lat}&longitude=${lng}&radius=${radius}`,
      {},
      env,
    );
    return (await json(res)).properties.stats.census;
  };

  it("lines up the same circle around each point, in order", async () => {
    const points = [
      { id: "a", ...AT },
      { id: "b", latitude: ORIGIN.lat, longitude: ORIGIN.lng + 0.01 },
    ];
    const { status, body } = await compare({ points, radius: 800 });

    expect(status).toBe(200);
    expect(body).toMatchObject({ type: "FeatureCollection", radius: 800 });
    expect(body.features.map((f) => f.properties.id)).toEqual(["a", "b"]);
    expect(body.features[0]?.geometry).toBeNull();
    expect(body.features[0]?.properties.stats.census).toEqual(await statsAt(ORIGIN.lng, 800));
    expect(body.features[1]?.properties.stats.census).toEqual(
      await statsAt(ORIGIN.lng + 0.01, 800),
    );
    expect(body.routing_source).toBeUndefined();
  });

  it("returns an empty isochrone without a route source when every point is outside", async () => {
    const { status, body } = await compare({
      points: [{ latitude: 35, longitude: 180 }],
      isochrone: { minutes: 10 },
      geometry: true,
    });
    expect(status).toBe(200);
    expect(body.routing_source).toBeUndefined();
    expect(body.features).toMatchObject([
      {
        geometry: { type: "MultiPolygon", coordinates: [] },
        properties: { stats: { census: { population: 0 } } },
      },
    ]);
  });

  it("keeps an empty isochrone alongside points within the road network", async () => {
    const { status, body } = await compare({
      points: [{ latitude: 35, longitude: 180 }, AT, { latitude: -90, longitude: 139 }],
      isochrone: { minutes: 10 },
      geometry: true,
    });
    expect(status).toBe(200);
    for (const i of [0, 2]) {
      expect(body.features[i]).toMatchObject({
        geometry: { type: "MultiPolygon", coordinates: [] },
        properties: { stats: { census: { population: 0 } } },
      });
    }
    expect(body.features[1]?.properties.stats.census.population).toBeGreaterThan(0);
  });

  it("takes the walk along the road, and returns the areas when asked", async () => {
    const { status, body } = await compare({
      points: [AT],
      isochrone: { minutes: 10 },
      geometry: true,
    });

    expect(status).toBe(200);
    expect(body.isochrone).toMatchObject({ mode: "walk", minutes: 10, slope: true });
    expect(body.features[0]?.geometry).toMatchObject({ type: "MultiPolygon" });
    expect(body.features[0]?.properties.stats.census.population).toBeGreaterThan(0);
    expect(body.routing_source).toMatchObject({ dataset: "queria/routes" });
  });

  it("refuses too many points, too much driving, meshes and a mixed request", async () => {
    const many = await compare({
      points: Array.from({ length: 21 }, () => AT),
      radius: 500,
    });
    const driving = await compare({
      points: Array.from({ length: 6 }, () => AT),
      isochrone: { mode: "car", minutes: 30 },
    });
    const fifteen = await compare({
      points: Array.from({ length: 20 }, () => AT),
      isochrone: { mode: "car", minutes: 15 },
    });
    const long = await compare({ points: [AT], isochrone: { mode: "car", minutes: 31 } });
    const meshes = await compare({ points: [AT], radius: 500, stats: ["meshes"] });
    const both = await compare({ points: [AT], radius: 500, isochrone: { minutes: 5 } });
    const neither = await compare({ points: [AT] });
    const center = await compare({ center: AT, isochrone: { minutes: 5 } });

    expect(
      [many, driving, fifteen, long, meshes, both, neither, center].map((r) => r.status),
    ).toEqual([400, 400, 200, 400, 400, 400, 400, 400]);
    expect(driving.body.error.message).toContain("5 points");
  });
});

describe("POST /v1/stats with ages", () => {
  const ages = async (radius: number) => {
    const res = await post({ points: [AT], radius, stats: ["ages"] });
    const { features, source } = (await res.json()) as {
      features: { properties: { stats: Record<string, Record<string, unknown>> } }[];
      source: { attribution: string };
    };
    return { stats: features[0].properties.stats, source };
  };

  it("sums the small areas whose point is inside, and only counts the suppressed ones", async () => {
    const { stats, source } = await ages(500);
    expect(Object.keys(stats)).toEqual(["ages"]);
    expect(stats.ages).toMatchObject({ age_unknown: 2, small_areas: 1, suppressed_small_areas: 1 });
    const groups = stats.ages.groups as unknown[];
    expect(groups).toHaveLength(16);
    expect(groups[0]).toEqual({ age_from: 0, age_to: 4, male: 10, female: 0 });
    expect(groups[15]).toEqual({ age_from: 75, age_to: null, male: 0, female: 7 });
    expect(source.attribution).toContain("小地域集計");
    expect(source.attribution).not.toContain("250m メッシュ統計");
  });

  it("takes in more small areas as the area grows", async () => {
    const { stats } = await ages(1500);
    expect(stats.ages).toMatchObject({ small_areas: 2 });
    expect((stats.ages.groups as { male: number }[])[0].male).toBe(110);
  });
});

describe("POST /v1/stats with industry", () => {
  const stores = async (body: Record<string, unknown>) => {
    const res = await post(body);
    const { features, properties } = (await res.json()) as {
      features?: { properties: { stats: { stores?: { count: number; industry: string[] } } } }[];
      properties?: { stats: { stores?: { count: number; industry: string[] } } };
    };
    return {
      status: res.status,
      counts: (features?.map((f) => f.properties) ?? [properties]).map((p) => p?.stats.stores),
    };
  };
  const EAST = { ...AT, longitude: ORIGIN.lng + 0.03 };

  it("counts the stores located inside each area, not those in the same mesh", async () => {
    const { counts } = await stores({ points: [AT, EAST], radius: 500, industry: "58,7671" });
    expect(counts).toMatchObject([{ count: 2, industry: ["58", "7671"] }, { count: 0 }]);
    // The store is about 11m north of the center, outside a 5m circle in the same mesh
    const near = { ...AT, latitude: ORIGIN.lat - 0.0001 };
    expect((await stores({ points: [near], radius: 5, industry: "7671" })).counts).toMatchObject([
      { count: 0 },
    ]);
  });

  it("counts within an isochrone and a single area", async () => {
    const walk = await stores({ points: [AT], isochrone: { minutes: 5 }, industry: "7671" });
    expect(walk.counts).toMatchObject([{ count: 1 }]);
    const circle = await stores({ center: AT, radius: 500, industry: "7671" });
    expect(circle.counts).toMatchObject([{ count: 1 }]);
  });

  it("leaves stores out without industry, and refuses an industry with no store", async () => {
    expect((await stores({ center: AT, radius: 500 })).counts).toEqual([undefined]);
    expect((await stores({ center: AT, radius: 500, industry: "9999" })).status).toBe(404);
    expect((await stores({ center: AT, radius: 500, industry: "x" })).status).toBe(400);
  });
});
