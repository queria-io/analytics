import { it, expect, vi } from "vitest";
import { apiApp } from "../src/api/app";
import type { KeyService } from "../src/api/keys";

it("records successful response bytes for the verified account without blocking reads", async () => {
  const recordDataUsage = vi.fn(async () => {
    throw new Error("unavailable");
  });
  const KEYS: KeyService = {
    check: async () => ({ ok: true, tier: "free", accountId: "reader" }),
    recordDataUsage,
  };
  const app = apiApp<{ Bindings: { KEYS?: KeyService } }>("places");
  app.get("/v1/sample", (c) => c.text("京都"));
  app.get("/v1/error", (c) => c.text("error", 404));
  const get = (path: string) => app.request(path, {}, { KEYS });
  expect(await (await get("/v1/sample")).text()).toBe("京都");
  expect(await (await get("/v1/error")).text()).toBe("error");
  expect(recordDataUsage).toHaveBeenCalledExactlyOnceWith({
    accountId: "reader",
    channel: "api",
    bytes: 6,
  });
});
