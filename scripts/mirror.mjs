// 使い方: node scripts/mirror.mjs <組織/データセット> <フォルダ>
import { mirror } from "@queria-io/fdl-files/node";

const [dataset, folder] = process.argv.slice(2);
if (!dataset || !folder) throw new Error("データセットとフォルダを指定してください");
const result = await mirror(`https://data.queria.io/datasets/${dataset}/`, folder);
console.log(`${dataset} ${result.commit}: ${result.files} ファイル`);
