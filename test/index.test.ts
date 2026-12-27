import { describe, expect, it } from "vitest";
import { memoryNetwork, twoWay } from "./fixture";
import { meshCell, meshCode } from "@queria-io/routes";
import { type Load, type LoadStats, makeApp } from "../src/index";

/** 東西に 100m おきの 40 個の節点を結ぶ道。徒歩で 1 区間 75 秒 (分速 80m) */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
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
/** 中心の 250m メッシュに 1,000 人・400 世帯が住み、中心に飲食店が 1 件ある */
const centerMesh = meshCode(
  [Math.floor(ORIGIN.lng / meshCell(250).lng), Math.floor(ORIGIN.lat / meshCell(250).lat)],
  250,
);
const loadStats: LoadStats = async () => ({
  version: "area_profile-20261202-abcdef12",
  rows: async (codes) =>
    codes.includes(centerMesh)
      ? [
          {
            mesh_code: centerMesh,
            census_population: 1000n,
            census_households: 400n,
            census_population_65_over: null,
            facility_count: 20n,
            food_count: 8n,
          },
        ]
      : [],
  points: async (codes) =>
    codes.includes(centerMesh)
      ? [
          {
            mesh_code: centerMesh,
            longitude: ORIGIN.lng,
            latitude: ORIGIN.lat,
            category: "food",
            count_weight: 1,
          },
        ]
      : [],
});
const app = makeApp(load, loadStats);
const env = { DATASET: "queria/routes", STATS_DATASET: "queria/area_profile" };

describe("other paths", () => {
  it("answers 404 in the shared shape", async () => {
    const res = await app.request("/v1/statistics", {}, env);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });
});

it("publishes matching saturation limits for GET and POST", async () => {
  const res = await app.request("/openapi.json", {}, env);
  const limit = { default: 10, maximum: 500, description: expect.stringContaining("地図") };
  expect(await res.json()).toMatchObject({
    paths: {
      "/v1/saturation": {
        get: {
          parameters: expect.arrayContaining([
            expect.objectContaining({ name: "limit", schema: expect.objectContaining(limit) }),
            expect.objectContaining({
              name: "catchment_radius",
              schema: expect.objectContaining({ maximum: 3000 }),
            }),
          ]),
        },
      },
    },
    components: {
      schemas: {
        SaturationRequest: { properties: { limit, local_government_code: { type: "string" } } },
      },
    },
  });
});
