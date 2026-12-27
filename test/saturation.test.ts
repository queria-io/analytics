import { meshCell, meshCode } from "@queria-io/routes";
import { describe, expect, it } from "vitest";

import {
  catchmentCodes,
  cellsInside,
  cellsWithin,
  pointCodes,
  rankSaturation,
  saturationAt,
} from "../src/saturation";
import { cellOfCode, circle } from "../src/area";
import { saturationTable } from "./fixture";
import { makeApp } from "../src/index";

const CENTER = { lng: 139.3952, lat: 35.6713 };
/** CENTER in the API's field names */
const AT = { latitude: CENTER.lat, longitude: CENTER.lng };
const api = (p: { lng: number; lat: number }) => ({ latitude: p.lat, longitude: p.lng });
const cell = meshCell(250);
/** 中心から東へ i 個、北へ j 個ずれた 250m メッシュの中心 */
const at = (i: number, j: number) => ({
  lng: (Math.floor(CENTER.lng / cell.lng) + i + 0.5) * cell.lng,
  lat: (Math.floor(CENTER.lat / cell.lat) + j + 0.5) * cell.lat,
});
const codeAt = (i: number, j: number) => {
  const p = at(i, j);
  return meshCode([Math.floor(p.lng / cell.lng), Math.floor(p.lat / cell.lat)], 250);
};

describe("cellsWithin", () => {
  it("excludes out-of-grid cells from both targets and catchments", () => {
    expect(cellsWithin({ lng: 0, lat: 35 }, 500)).toEqual([]);
    expect(cellsInside(circle(0, 35, 500))).toEqual([]);
    const codes = pointCodes([{ lng: 110, lat: 35 }], 500);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(code).toMatch(/^5210\d{6}$/);
  });

  it("keeps the meshes whose centers are within the radius", () => {
    expect(cellsWithin(at(0, 0), 100)).toHaveLength(1);
    // 東西 281m・南北 231m 隣のメッシュまで入る
    expect(cellsWithin(at(0, 0), 300)).toHaveLength(5);
  });
});

describe("rankSaturation", () => {
  // 西 (-4, 0) に 1,000 人と店 2 件、東 (4, 0) に 1,000 人で店なし、中心に 100 人
  const demand = new Map([
    [codeAt(-4, 0), 1000],
    [codeAt(4, 0), 1000],
    [codeAt(0, 0), 100],
  ]);
  const stores = [0, 1].map(() => ({
    mesh_code: codeAt(-4, 0),
    longitude: at(-4, 0).lng,
    latitude: at(-4, 0).lat,
    count_weight: 1,
  }));
  const options = {
    targets: cellsWithin(at(0, 0), 1500),
    catchment: 500,
    minDemand: 0,
    nationalPerStore: 250,
  };

  it("ranks meshes by demand per store after one more store", () => {
    const ranked = rankSaturation(options, demand, stores);

    expect(ranked.map((m) => m.mesh_code)).toEqual([codeAt(4, 0), codeAt(-4, 0), codeAt(0, 0)]);
    expect(ranked[0]).toMatchObject({
      rank: 1,
      demand: 1000,
      stores: 0,
      per_store: null,
      per_store_after_entry: 1000,
      national_ratio: 4,
    });
    expect(ranked[1]).toMatchObject({
      demand: 1000,
      stores: 2,
      per_store: 500,
      per_store_after_entry: 333,
    });
  });

  it("counts demand and stores across the edge of the area", () => {
    // 範囲は中心のメッシュだけでも、商圏は 4 つ西 (1,124m) の人と店を数える
    const ranked = rankSaturation(
      { ...options, targets: cellsWithin(at(0, 0), 100), catchment: 1200 },
      demand,
      stores,
    );

    expect(ranked).toEqual([expect.objectContaining({ demand: 2100, stores: 2 })]);
  });

  it("counts stores by the sum of count_weight and divides before rounding", () => {
    const ranked = rankSaturation(
      options,
      demand,
      stores.map((s) => ({ ...s, count_weight: 0.6 })),
    );

    expect(ranked.find((m) => m.mesh_code === codeAt(-4, 0))).toMatchObject({
      stores: 1,
      per_store: 833,
      per_store_after_entry: 455,
    });
  });

  it("drops meshes below min_demand", () => {
    const ranked = rankSaturation({ ...options, minDemand: 500 }, demand, stores);

    expect(ranked.map((m) => m.mesh_code)).not.toContain(codeAt(0, 0));
  });
});

describe("rankSaturation over many meshes", () => {
  // Fixed pseudo-random numbers in [0, 1)
  const unit = (i: number) => Math.abs((Math.sin(i * 12.9898) * 43758.5453) % 1);
  const targets = cellsWithin(CENTER, 2000);

  it.each([250, 1000, 3000])("equals the count at each mesh center for %i m", (catchment) => {
    const codes = catchmentCodes(targets, catchment);
    const demand = new Map(
      codes.flatMap((code, i): [string, number | null][] =>
        i % 7 === 0 ? [] : [[code, i % 11 === 0 ? null : Math.floor(unit(i) * 2000)]],
      ),
    );
    const stores = Array.from({ length: 800 }, (_, i) => ({
      mesh_code: "",
      longitude: CENTER.lng + (unit(i) - 0.5) * 0.12,
      latitude: CENTER.lat + (unit(i + 5000) - 0.5) * 0.1,
      count_weight: i % 3 === 0 ? 1 : unit(i + 9000),
    }));
    const options = { catchment, minDemand: 0, nationalPerStore: 250 };
    const ranked = rankSaturation({ ...options, targets }, demand, stores);
    const centers = ranked.map((m) => {
      const [x, y] = cellOfCode(m.mesh_code);
      return { lng: (x + 0.5) * cell.lng, lat: (y + 0.5) * cell.lat };
    });
    const values = saturationAt(centers, options, demand, stores);

    expect(ranked).toHaveLength(targets.filter((c) => demand.has(meshCode(c, 250))).length);
    expect(ranked).toEqual(ranked.map((m, i) => ({ ...m, ...values[i], rank: m.rank })));
    expect(new Set(ranked.map((m) => m.stores)).size).toBeGreaterThan(1);
  });

  it("reads the same meshes as the catchments of the mesh centers", () => {
    const centers = targets.map(([x, y]) => ({
      lng: (x + 0.5) * cell.lng,
      lat: (y + 0.5) * cell.lat,
    }));
    const codes = catchmentCodes(targets, 1000);

    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.toSorted()).toEqual(pointCodes(centers, 1000).toSorted());
  });

  it("handles targets far apart", () => {
    const islands = [CENTER, { lng: 153.98, lat: 24.28 }].flatMap((p) => cellsWithin(p, 300));
    const demand = new Map(catchmentCodes(islands, 500).map((code) => [code, 10]));

    expect(
      rankSaturation(
        { targets: islands, catchment: 500, minDemand: 0, nationalPerStore: null },
        demand,
        [],
      ),
    ).toHaveLength(islands.length);
  });
});

describe("saturationAt", () => {
  const demand = new Map([
    [codeAt(-4, 0), 1000],
    [codeAt(4, 0), 1000],
    [codeAt(0, 0), 100],
  ]);
  const stores = [0, 1].map(() => ({
    mesh_code: codeAt(-4, 0),
    longitude: at(-4, 0).lng,
    latitude: at(-4, 0).lat,
    count_weight: 1,
  }));
  const options = { catchment: 500, minDemand: 0, nationalPerStore: 250 };

  it("gives the same value as rankSaturation at a mesh center", () => {
    const ranked = rankSaturation(
      { ...options, targets: cellsWithin(at(0, 0), 1500) },
      demand,
      stores,
    );
    const [east] = saturationAt([at(4, 0)], options, demand, stores);
    const { rank: _r, mesh_code: _m, latitude: _y, longitude: _x, ...value } = ranked[0];

    expect(east).toEqual({ rank: 1, ...value });
  });

  it("keeps the order of the points and ranks those above min_demand", () => {
    const values = saturationAt(
      [at(0, 0), at(-4, 0), at(4, 0)],
      { ...options, minDemand: 500 },
      demand,
      stores,
    );

    expect(values.map((v) => [v.rank, v.demand, v.stores])).toEqual([
      [null, 100, 0],
      [2, 1000, 2],
      [1, 1000, 0],
    ]);
  });

  it("counts from the point, not from the center of its mesh", () => {
    // 300m west of the east mesh center, that mesh center falls outside a 250m catchment
    const p = {
      lng: at(4, 0).lng - 300 / (111_320 * Math.cos((CENTER.lat * Math.PI) / 180)),
      lat: at(4, 0).lat,
    };
    const [v] = saturationAt([p], { ...options, catchment: 250 }, demand, stores);
    const [w] = saturationAt([at(4, 0)], { ...options, catchment: 250 }, demand, stores);

    expect(w.demand).toBe(1000);
    expect(v.demand).toBe(0);
  });
});

const table = saturationTable(CENTER);
const app = makeApp(
  async () => {
    throw new Error("unused");
  },
  undefined,
  () => async () => table,
);
const env = { DATASET: "queria/routing", STATS_DATASET: "queria/area_profile" };
const get = (query: string) => app.request(`/v1/saturation?${query}`, {}, env);

describe("GET /v1/saturation", () => {
  it("checks the mesh count before expanding a large bbox and handles the poles", async () => {
    const large = await get("bbox=-180,-90,180,90&industry=58");
    expect(large.status).toBe(400);
    expect(await large.json()).toMatchObject({
      error: { code: "invalid_request", message: "bbox: select at most 4,000 250m meshes" },
    });
    const res = await get("latitude=90&longitude=-180&industry=58");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ meshes: [] });
  });

  it("returns ten meshes by default and accepts up to 500 for maps", async () => {
    const mapApp = makeApp(
      async () => {
        throw new Error("unused");
      },
      undefined,
      () => async () => ({
        ...table,
        demand: async (codes) => new Map(codes.map((code) => [code, 1000])),
      }),
    );
    const path = `/v1/saturation?latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=58&radius=800`;
    const res = await mapApp.request(path, {}, env);
    expect(await res.json()).toMatchObject({ meshes: expect.objectContaining({ length: 10 }) });
    const full = await mapApp.request(path + "&limit=500", {}, env);
    expect(await full.json()).toMatchObject({
      meshes: expect.arrayContaining([expect.objectContaining({ rank: 11 })]),
    });
    expect((await mapApp.request(path + "&limit=501", {}, env)).status).toBe(400);
  });

  it("returns the ranked meshes with the national value", async () => {
    const res = await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=58`);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      industries: [{ code: "58", name: "飲食料品小売業" }],
      demand: "population",
      radius: 2000,
      catchment_radius: 1000,
      national: { demand: 120_000, stores: 300, per_store: 400 },
      total: 1,
      meshes: [
        { rank: 1, demand: 1200, stores: 1, per_store_after_entry: 600, national_ratio: 1.5 },
      ],
      source: { dataset: "queria/area_profile", version: "area_profile-20261202-abcdef12" },
    });
  });

  it("counts the stores of several industries as one set of competitors", async () => {
    const res = await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=58,7671`);

    expect(await res.json()).toMatchObject({
      industries: [
        { code: "58", name: "飲食料品小売業" },
        { code: "7671", name: "喫茶店" },
      ],
      national: { demand: 120_000, stores: 400, per_store: 300 },
      meshes: [{ stores: 2, per_store_after_entry: 400 }],
    });
  });

  it("rejects repeated or nested industries", async () => {
    const q = `latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=`;
    expect((await get(`${q}58,58`)).status).toBe(400);
    expect((await get(`${q}58,5811`)).status).toBe(400);
    expect(
      (await get(`${q}${Array.from({ length: 11 }, (_, i) => 60 + i).join(",")}`)).status,
    ).toBe(400);
    expect((await get(`${q}58,99`)).status).toBe(404);
  });

  it("rejects unknown industries and too wide areas", async () => {
    expect((await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=99`)).status).toBe(
      404,
    );
    expect((await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=5`)).status).toBe(
      400,
    );
    expect((await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=767`)).status).toBe(
      400,
    );
    expect((await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=7699`)).status).toBe(
      404,
    );
    expect(
      (await get(`latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=58&radius=6000`)).status,
    ).toBe(400);
  });

  it("reads the stores in the meshes just outside radius + catchment_radius", async () => {
    // (1, 1) のメッシュの北東の隅の店は、隣の (2, 2) のメッシュにある。(2, 2) の中心は地点から 727m で、
    // radius + catchment_radius (650m) より外でも、店は (1, 1) の中心から 182m なので数える
    const corner = {
      lng: (Math.floor(CENTER.lng / cell.lng) + 2) * cell.lng + 1e-7,
      lat: (Math.floor(CENTER.lat / cell.lat) + 2) * cell.lat + 1e-7,
    };
    const edge = makeApp(
      async () => {
        throw new Error("unused");
      },
      undefined,
      () => async () => ({
        ...table,
        demand: async (codes) =>
          new Map(codes.includes(codeAt(1, 1)) ? [[codeAt(1, 1), 1000]] : []),
        stores: async (codes) =>
          codes.includes(codeAt(2, 2))
            ? [
                {
                  mesh_code: codeAt(2, 2),
                  longitude: corner.lng,
                  latitude: corner.lat,
                  count_weight: 1,
                },
              ]
            : [],
      }),
    );
    const { lng, lat } = at(0, 0);
    const res = await edge.request(
      `/v1/saturation?latitude=${lat}&longitude=${lng}&industry=58&radius=400&catchment_radius=250&min_demand=0`,
      {},
      env,
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ meshes: [{ mesh_code: codeAt(1, 1), stores: 1 }] });
  });

  it("takes the map view as bbox", async () => {
    const d = 0.01;
    const bbox = [CENTER.lng - d, CENTER.lat - d, CENTER.lng + d, CENTER.lat + d].join(",");
    const res = await get(`bbox=${bbox}&industry=58`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      bbox: [CENTER.lng - d, CENTER.lat - d, CENTER.lng + d, CENTER.lat + d],
      total: 1,
      meshes: [{ rank: 1, per_store_after_entry: 600 }],
    });
  });

  it("rejects bbox with a center, a missing range and a reversed bbox", async () => {
    const bbox = `${CENTER.lng - 0.01},${CENTER.lat - 0.01},${CENTER.lng + 0.01},${CENTER.lat + 0.01}`;
    expect(
      (await get(`bbox=${bbox}&latitude=${CENTER.lat}&longitude=${CENTER.lng}&industry=58`)).status,
    ).toBe(400);
    expect((await get("industry=58")).status).toBe(400);
    expect((await get(`bbox=139.4,35.7,139.3,35.6&industry=58`)).status).toBe(400);
    expect((await get(`bbox=139,35,140,36&industry=58`)).status).toBe(400);
  });

  it("answers only GET and POST", async () => {
    const res = await app.request("/v1/saturation", { method: "PUT" }, env);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, POST");
  });
});

describe("POST /v1/saturation", () => {
  // 市区町村は中心のメッシュと東隣のメッシュの 2 つ
  const cityApp = makeApp(
    async () => {
      throw new Error("unused");
    },
    async () => ({
      version: "area_profile-20261202-abcdef12",
      rows: async () => [],
      points: async () => [],
      cityMeshes: async (code) => (code === "13212" ? [codeAt(0, 0), codeAt(1, 0)] : []),
    }),
    () => async () => table,
  );
  const post = (body: unknown) =>
    cityApp.request(
      "/v1/saturation",
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
      env,
    );
  const box = (d: number): [number, number][] => [
    [CENTER.lng - d, CENTER.lat - d],
    [CENTER.lng + d, CENTER.lat - d],
    [CENTER.lng + d, CENTER.lat + d],
    [CENTER.lng - d, CENTER.lat + d],
    [CENTER.lng - d, CENTER.lat - d],
  ];
  const ranked = { meshes: [{ mesh_code: codeAt(0, 0), demand: 1200, stores: 1 }], total: 1 };

  it("takes a circle like GET", async () => {
    const res = await post({ center: AT, radius: 2000, industry: "58" });
    expect(await res.json()).toMatchObject({ center: AT, radius: 2000, ...ranked });
  });

  it("takes a polygon such as an isochrone", async () => {
    const res = await post({ area: { type: "Polygon", coordinates: [box(0.01)] }, industry: "58" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(ranked);
  });

  it("takes a city code and ranks its meshes", async () => {
    const res = await post({ local_government_code: "13212", industry: "58" });
    expect(await res.json()).toMatchObject({ local_government_code: "13212", ...ranked });
    const checked = await post({
      local_government_code: "132128",
      industry: "58",
      catchment_radius: 800,
    });
    expect(await checked.json()).toMatchObject({
      local_government_code: "132128",
      catchment_radius: 800,
      ...ranked,
    });
    const invalid = await post({ local_government_code: "132129", industry: "58" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect((await post({ local_government_code: "99999", industry: "58" })).status).toBe(404);
  });

  it("takes exactly one area", async () => {
    expect((await post({ industry: "58" })).status).toBe(400);
    expect(
      (await post({ local_government_code: "13212", center: AT, radius: 500, industry: "58" }))
        .status,
    ).toBe(400);
    // 10km の円は 250m メッシュが 4,000 個を超える
    expect((await post({ center: AT, radius: 10_000, industry: "58" })).status).toBe(400);
  });

  it("evaluates each point in the order given", async () => {
    const far = { lng: CENTER.lng + 0.1, lat: CENTER.lat };
    const res = await post({
      points: [
        { id: "far", ...api(far) },
        { id: "center", ...AT },
      ],
      industry: "58",
      min_demand: 500,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/geo+json");
    const body = (await res.json()) as {
      type: string;
      features: { geometry: unknown; properties: Record<string, unknown> }[];
    };
    expect(body).toMatchObject({
      type: "FeatureCollection",
      catchment_radius: 1000,
      min_demand: 500,
    });
    expect(body.features.map((f) => f.properties)).toEqual([
      expect.objectContaining({ id: "far", rank: null, demand: 0, stores: 0 }),
      expect.objectContaining({ id: "center", rank: 1, demand: 1200, stores: 1 }),
    ]);
    expect(body.features[1].geometry).toEqual({
      type: "Point",
      coordinates: [CENTER.lng, CENTER.lat],
    });
  });

  it("takes points alone and within the meshes it may read", async () => {
    const points = [AT];
    expect((await post({ points, center: AT, radius: 500, industry: "58" })).status).toBe(400);
    expect((await post({ points, local_government_code: "13212", industry: "58" })).status).toBe(
      400,
    );
    // 100 points about 5km apart: their 3km catchments cover more than 8,000 meshes
    const spread = Array.from({ length: 100 }, (_, i) => ({
      latitude: CENTER.lat + Math.floor(i / 10) * 0.05,
      longitude: CENTER.lng + (i % 10) * 0.05,
    }));
    expect((await post({ points: spread, industry: "58", catchment_radius: 3000 })).status).toBe(
      400,
    );
  });
});

describe("GET /v1/industries", () => {
  it("lists the industries with their level and stores", async () => {
    const res = await app.request("/v1/industries", {}, env);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      industries: [
        { code: "58", name: "飲食料品小売業", level: "middle", stores: 300 },
        { code: "7671", name: "喫茶店", level: "detail", stores: 100 },
      ],
      source: { dataset: "queria/area_profile", version: "area_profile-20261202-abcdef12" },
    });
  });

  it("rejects POST", async () => {
    const res = await app.request("/v1/industries", { method: "POST" }, env);

    expect(res.status).toBe(405);
  });
});
