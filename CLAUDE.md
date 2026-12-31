# CLAUDE.md

Queria の分析の API（analytics.queria.io）。利用者が決めた範囲・候補地・業種について、その場で計算して返す Cloudflare Worker。使い方と計算方法は [README.md](README.md) が正。

- 作り置きの値は入れない。地点・町丁目・市区町村・250m メッシュ・法人ごとに決まる値は area_profile などのデータセットの列にし、profile が返す。ここには範囲や業種で答えが変わる計算だけを置く
- 経路と到達圏そのものは routes が返す。到達圏は routes と同じ npm の `@queria-io/routes` で計算し、計算のコードをこちらに写さない
- 範囲は共通の形（`area`・`center` と `radius`・`local_government_code`）で受ける。新しいエンドポイントも同じ形にする
- データセットの Parquet は data.queria.io からデータセットの名前で Range で読む（`@queria-io/fdl-files`）。表の列・並び・行グループは `queria-io/dataset-area-profile` の `dbt_project.yml` が決めるので、片方だけ変えない
- stg は同じ表を R2 の索引（`sdb.config.ts`）から読む。API が読む列は `src/columns.ts` で決め、列や表を変えるときは `sdb.config.ts`・`src/index-tables.ts`・data.queria.io から読む `src/stats.ts` と `src/saturation.ts` を一緒に直す。`src/sdb.generated.ts` は `pnpm index:build` が作るので手で直さない
- `pnpm test`・`pnpm typecheck`・`pnpm check` を通してから PR を出す
- `main` への直接コミットはしない。PR にして出し、マージは人間が行う。コミットメッセージは Conventional Commits
