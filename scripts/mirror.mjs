// Queria のデータセットの今のバージョンを、手元のフォルダに写す。写し終えたファイルは飛ばす。
// 使い方: node scripts/mirror.mjs <組織/データセット> <フォルダ>
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { httpStore, open } from "@queria-io/fdl";

const LIST = "datapackage.json";
// data.queria.io の上限 (1 分 300 回) を超えないように、8 本で 1 本あたり 2 秒に 1 ファイル (1 分 240 ファイル) までにする
const LANES = 8;
const PACE = 2000;
const ATTEMPTS = 5;

const [dataset, folder] = process.argv.slice(2);
if (!dataset || !folder) throw new Error("データセットとフォルダを指定してください");
const url = `https://data.queria.io/datasets/${dataset}/`;
const store = httpStore(url);

const sizeOf = (file) =>
  stat(file).then(
    ({ size }) => size,
    () => undefined,
  );

const fetchFile = async ({ path, bytes }) => {
  const file = join(folder, path);
  const response = await fetch(new URL(path, url));
  if (!response.ok || !response.body) throw new Error(`${response.status} ${url}${path}`);
  await mkdir(dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(`${file}.part`));
  const size = await sizeOf(`${file}.part`);
  if (size !== bytes) throw new Error(`${path} の大きさが違います (${size} / ${bytes})`);
  await rename(`${file}.part`, file);
};

const download = async (entry, attempt = 1) => {
  try {
    await Promise.all([fetchFile(entry), sleep(PACE)]);
  } catch (error) {
    if (attempt === ATTEMPTS) throw error;
    await sleep(PACE * 2 ** attempt);
    await download(entry, attempt + 1);
  }
};

// 途中で新しいバージョンが公開されても、写したファイルと一覧がずれないように、一覧は 1 回だけ読む
const list = await store.text(LIST);
if (list === null) throw new Error(`${url} にデータセットがありません`);
const { commit, manifest } = await open({
  ...store,
  text: async (key) => (key === LIST ? list : store.text(key)),
});
const { path } = JSON.parse(list).resources.find((r) => r["fdl:commit"] === commit);

const files = manifest.resources
  .flatMap((r) => r["fdl:files"] ?? (r.path ? [r] : []))
  .flatMap((f) => (f.deletes ? [f, f.deletes] : [f]));
const entries = [...new Map(files.map((f) => [f.path, f])).values()];
const sizes = await Promise.all(entries.map((f) => sizeOf(join(folder, f.path))));
const queue = entries.filter((f, i) => sizes[i] !== f.bytes);
console.log(
  `${dataset} ${commit}: ${entries.length} ファイルのうち ${queue.length} ファイルを写します`,
);

const lane = async () => {
  for (let entry = queue.pop(); entry; entry = queue.pop()) await download(entry);
};
await Promise.all(Array.from({ length: LANES }, lane));

// 目録と一覧は最後に書く。途中で止まっても、そろっていないバージョンは読まれない
await mkdir(dirname(join(folder, path)), { recursive: true });
await writeFile(join(folder, path), (await store.text(path)) ?? "");
await writeFile(join(folder, LIST), list);
