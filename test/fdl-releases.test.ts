import { createHash } from "node:crypto";
import { ExpiredError } from "@queria-io/fdl";
import { expect, it, vi } from "vitest";
import { follow } from "../src/snapshot";

const OLD = "01900000-0000-7000-8000-000000000002";
const NEW = "01900000-0000-7000-8000-000000000003";
const ID = "01900000-0000-7000-8000-000000000001";

function manifest(commit: string) {
  return JSON.stringify({
    $schema: "https://fdl.queria.io/schemas/v2/manifest.json",
    id: ID,
    name: "sample",
    "fdl:commit": commit,
    created: "2027-01-01T00:00:00Z",
    resources: [],
  });
}
const files: Record<string, string> = {
  [`datapackage-${OLD}.json`]: manifest(OLD),
  [`datapackage-${NEW}.json`]: manifest(NEW),
};
const row = (name: string, commit: string) => {
  const path = `datapackage-${commit}.json`;
  const hash = "sha256:" + createHash("sha256").update(files[path]).digest("hex");
  return { name, path, hash, "fdl:commit": commit };
};
// 旧形式の行の後に、fdl:version の無い新形式の行が続く一覧
const list = JSON.stringify({
  $schema: "https://fdl.queria.io/schemas/v2/catalog.json",
  profile: "data-package-catalog",
  id: ID,
  name: "sample",
  resources: [{ ...row("1.0.0", OLD), "fdl:version": "1.0.0" }, row("2.0.0", NEW)],
});

const commitOf = async (texts: Record<string, string>, version: string) => {
  const store = {
    id: version,
    text: async (key: string) => texts[key] ?? null,
    size: async () => null,
    range: async () => new ArrayBuffer(0),
  };
  return (await follow(store, () => null, version, [])()).version.commit;
};

it("旧形式と新形式の行が並ぶ一覧から、最新と固定したバージョンを選ぶ", async () => {
  const texts = { ...files, "datapackage.json": list };
  expect(await commitOf(texts, "latest")).toBe(NEW);
  expect(await commitOf(texts, "1.0.0")).toBe(OLD);
  expect(await commitOf(texts, OLD)).toBe(OLD);
});

it("一覧の無い保存先では、固定したコミットを読む", async () => {
  expect(await commitOf(files, OLD)).toBe(OLD);
  expect(await commitOf({ [`commits/${OLD}.json`]: files[`datapackage-${OLD}.json`] }, OLD)).toBe(
    OLD,
  );
  await expect(commitOf({}, OLD)).rejects.toThrow();
});

it("取り下げたバージョンは ExpiredError にする", async () => {
  const withdrawn = JSON.parse(list);
  withdrawn.resources[0]["fdl:withdrawn"] = "wrong rows";
  const texts = { ...files, "datapackage.json": JSON.stringify(withdrawn) };
  await expect(commitOf(texts, OLD)).rejects.toBeInstanceOf(ExpiredError);
  expect(await commitOf(texts, "latest")).toBe(NEW);
});

it("読んだ後に取り下げたコミットは、一覧の無い保存先でもキャッシュから返さない", async () => {
  const key = `datapackage-${OLD}.json`;
  const texts = { ...files };
  const store = {
    id: "withdrawn",
    text: async (path: string) => texts[path] ?? null,
    size: async () => null,
    range: async () => new ArrayBuffer(0),
  };
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const refreshes: Promise<unknown>[] = [];
  const wait = (refresh: Promise<unknown>) => void refreshes.push(refresh.catch(() => null));
  try {
    const get = follow(store, () => null, OLD, []);
    expect((await get(wait)).version.commit).toBe(OLD);
    texts[key] = JSON.stringify({ ...JSON.parse(texts[key]), "fdl:withdrawn": "wrong rows" });
    now.mockReturnValue(1_061_000);
    await get(wait);
    await Promise.all(refreshes);
    await expect(get(wait)).rejects.toBeInstanceOf(ExpiredError);
  } finally {
    now.mockRestore();
  }
});
