// Worker の設定。--mode で出し先を選ぶ
// - 指定なし (cf deploy・cf build は production): 本番 (analytics.queria.io)
// - stg: stg (analytics.stg.queria.io)。pnpm run deploy:stg
// - development: 手元の開発 (pnpm dev)。cf dev の既定
// - self-host: 自分の Cloudflare アカウントへのデプロイ (pnpm self-host)
import { bindings, defineConfig } from "cf/config";

const compatibilityDate = "2025-12-01";
const entrypoint = "src/index.ts";
// 到達圏の経路タイル。data.queria.io/datasets/queria/routes/ の最新のバージョンを読む (src/source.ts)
const DATASET = bindings.text("queria/routes");
// 250m メッシュの人口・施設・業種。profile.indicators_by_mesh_250m などを読む (src/stats.ts・src/saturation.ts)
const STATS_DATASET = bindings.text("queria/area_profile");
// 年ごとの推計人口。current_population.population_by_mesh_250m を読む (src/estimates.ts)
const ESTIMATES_DATASET = bindings.text("queria/population_estimates");
// data.queria.io は同じゾーンの Worker route なので、fetch ではなくサービスバインディングで呼ぶ。
// entrypoint の Internal は Queria の API の Worker 用の入口で、トークンなしで公開データを読める。
// premiumTables は、公開のデータセットの中で配布を限った表も読めるようにする印。この Worker は表の行やファイルを
// 返さず、範囲の合計などの計算の結果だけを返す。行をそのまま返すエンドポイントを足すときは、この印を外す
const DATA_GATEWAY = bindings.worker({
  worker: "queria-data-gateway",
  exportName: "Internal",
  props: { premiumTables: true },
});
// 呼び出しのログ (URL に地点が入る) は残さない
const observability = {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: true,
  logs: { invocationLogs: false },
  issues: { enabled: true },
};

export default defineConfig(({ mode }) => {
  switch (mode) {
    // stg のキーの照合は queria-api-keys-stg。
    // 経路タイルは本番と同じ data.queria.io の公開データセットを読む。250m メッシュなどの表は、pnpm index:stg が R2 に置いた
    // 索引 (sdb.config.ts) を INDEX から読む。workers.dev と preview URL は出さない (入口は stg のドメインだけ)
    case "stg":
      return {
        worker: {
          name: "queria-analytics-stg",
          compatibilityDate,
          // 索引を標準の Zstandard (node:zlib) で展開する。無いと JavaScript で展開し、CPU 時間が増える
          compatibilityFlags: ["nodejs_compat"],
          entrypoint,
          workersDev: false,
          previewUrls: false,
          observability,
          domains: ["analytics.stg.queria.io"],
          env: {
            DATASET,
            STATS_DATASET,
            ESTIMATES_DATASET,
            DATA_GATEWAY,
            INDEX: bindings.r2({ name: "analytics-tables-stg" }),
            KEYS: bindings.worker({ worker: "queria-api-keys-stg" }),
          },
        },
      };
    // 経路タイルと 250m メッシュの表は data.queria.io を公開の URL から HTTP の Range で読む。開発では写しを作らずに済ませるため。
    // 読むのは試した範囲に要る分だけで、上限 (IP ごとに 1 分 300 回のファイルの読み) に当たらない。API キーの照合 (KEYS) は置かない
    case "development":
      return {
        worker: {
          name: "analytics",
          compatibilityDate,
          entrypoint,
          env: { DATASET, STATS_DATASET, ESTIMATES_DATASET },
        },
      };
    // 経路タイルと 250m メッシュの表は、自分の R2 バケット analytics-data の datasets/<データセット>/ を読む。
    // pnpm mirror で data.queria.io から写す。API キーの照合 (KEYS) は置かない
    case "self-host":
      return {
        worker: {
          name: "analytics",
          compatibilityDate,
          entrypoint,
          env: { DATA: bindings.r2({ name: "analytics-data" }), DATASET, STATS_DATASET },
        },
      };
    case undefined:
    case "production":
    case "test":
      return {
        worker: {
          name: "queria-analytics",
          compatibilityDate,
          entrypoint,
          // analytics.queria.io で出す。workers.dev は計測用に残す
          workersDev: true,
          previewUrls: true,
          observability,
          domains: ["analytics.queria.io"],
          env: {
            DATASET,
            STATS_DATASET,
            ESTIMATES_DATASET,
            DATA_GATEWAY,
            // API キーの照合と回数の上限 (src/api)。queria.io の queria-api-keys
            KEYS: bindings.worker({ worker: "queria-api-keys" }),
          },
        },
      };
    // 知らない mode (打ち間違い) で本番の Worker を出さない
    default:
      throw new Error(`Unknown mode: ${mode}`);
  }
});
