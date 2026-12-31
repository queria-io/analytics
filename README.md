# analytics

Queria の分析の API（`analytics.queria.io`）。利用者が決めた範囲・候補地・業種について、人口・施設の集計や場所の順位をその場で計算して返す Cloudflare Worker です。

- `/v1/stats`: 円・多角形・市区町村・候補地ごとの円か到達圏の中の人口・世帯・施設
- `/v1/threshold`: 人口などが目標の値に届く到達圏の分数か円の半径（限界値商圏）
- `/v1/saturation`: 需要に対して店・施設が少ない 250m メッシュの順位と、渡した地点ごとの同じ値
- `/v1/filter`: 条件（浸水の深さ・用途地域・駅からの距離など）を AND・OR・NOT で組んで、合う 250m メッシュ・町丁目を返す
- `/v1/industries`: `/v1/saturation` に渡せる業種の一覧

決まった単位（地点・町丁目・市区町村・法人）の作り置きの値は [profile](https://github.com/queria-io/profile)、到達圏と所要時間そのものは [routes](https://github.com/queria-io/routes) が返します。到達圏は routes と同じ npm の `@queria-io/routes` で計算します。

## API

API キーは [queria.io](https://queria.io/settings/developer-keys) で発行し、`Authorization: Bearer` で渡します（`key` のクエリで渡せるのは、Origin を登録したブラウザ用のキーだけです）。地点は `latitude`（−90〜90）・`longitude`（−180〜180）の数値、円の半径は `radius`（m）で渡します。エラーの `message` は英語です。仕様は `/openapi.json`、画面は `/docs` で見られます。

未定義のクエリパラメータや JSON のキー（入れ子も含む）を渡すと、400（`invalid_request`）を返します。

### 範囲の中の値（/v1/stats）

人口と世帯は Queria の `area_profile` データセットの `profile.indicators_by_mesh_250m`（250m メッシュごとに 1 行、令和2年国勢調査の公表値）を合計します。範囲に丸ごと入るメッシュは値をそのまま足します。範囲の端のメッシュは、住宅のある位置に合わせて按分します。メッシュを縦横 4 つずつの 16 マス（約 62.5m）に分け、マスごとの建物の推計人口の割合（`building_population_share_11`〜`44`）に、範囲がマスを覆う割合を掛けて足したものが、メッシュの人口・世帯のうち範囲に入る割合です。年齢や世帯の種類にも同じ割合を使います。推計人口のある建物が無いメッシュは、重なる面積の割合で按分します。`stats` はカンマ区切りで複数指定でき、付けても 1 回として扱います。

- `census`: 令和2年国勢調査の 250m メッシュ統計の人口・男女・年齢区分（15 歳未満・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上、それぞれ男女別）・外国人人口・世帯数・世帯人員（1 人〜7 人以上）・核家族世帯・高齢単身世帯・高齢夫婦世帯・6 歳未満や 65 歳以上の世帯員のいる世帯。秘匿のメッシュは年齢や世帯の種類の内訳が無いので、内訳の合計が `population`・`households` に届かないことがあります
- `ages`: 男女別の 5 歳階級の人口（人口ピラミッド）。0〜74 歳は 5 歳刻み、最後は 75 歳以上です。`profile.population_by_age_and_small_area`（令和2年国勢調査の町丁目）のうち、代表点が範囲に入る町丁目をまるごと合計します。按分しないので `census` の人口とは一致しません。合計した町丁目の数は `small_areas` に入り、狭い範囲では 0 になることがあります。秘匿の町丁目の人口は合算先の町丁目に含まれ、その数を `suppressed_small_areas` で返します
- `facilities`: 範囲の中の閉店を除いた店舗・施設の件数（Queria の poi。自治体の台帳・公的な施設一覧・公式の店舗一覧・Overture Maps を突き合わせて重複を除いたもの）（全体・飲食・食料品・買い物・医療・教育）。範囲に丸ごと入るメッシュは `profile.indicators_by_mesh_250m` の件数を合計し、端のメッシュは `profile.facilities` の施設の位置が範囲に入るかで数えます。按分はしません。やめた飲食店は届け出ずに台帳に残ることがあり、台帳の無い地域では地図に無い店が抜けるので、飲食店は行数ではなく、その割合を見込んだ重み（0〜1、`count_weight`）の合計で数え、整数に丸めます
- `meshes`: 重なる 250m メッシュごとのコード・範囲が覆う面積の割合（`share`。`census` の按分に使う割合とは違います）と、按分する前のメッシュの人口・世帯・施設の件数、人口・高齢化率・施設の件数の全国・同じ都道府県・同じ市区町村の 250m メッシュの中のパーセンタイル（`percentile`）。地域メッシュの範囲外のセルは含めません。地図にメッシュを塗るときに使います

`year` を渡すと、その年の 1 月 1 日の推計人口を `stats.estimates` に入れます。総数・15 歳未満・15〜64 歳・65 歳以上・75 歳以上の人口です。`census` は `year` を渡しても令和2年国勢調査の値のままです。推計は Queria の `population_estimates` データセットの `current_population.population_by_mesh_250m` を合計します。国勢調査の人口に、その後の住民基本台帳の増減を反映し、2020 年の建物の推計人口の割合で 250m メッシュに分けた値で、公表値ではありません。端のメッシュは `census` と同じ割合で按分します。町丁目の中で住宅が増えた場所は反映されないので、狭い範囲では実際と大きくずれることがあります。推計の無い年は 400 `invalid_request` を返します。`area`・`center`・`local_government_code`・`points` のどれとも一緒に使えます。

円や手で描いた範囲の中の値は `/v1/stats` で返します。`stats` を省くと `census` を返します。

```bash
# 中心から半径 1km の円
curl -H "Authorization: Bearer $QUERIA_API_KEY" "https://analytics.queria.io/v1/stats?latitude=35.6713&longitude=139.3952&radius=1000&stats=census,facilities"
# 令和2年国勢調査の人口と、2026 年 1 月 1 日の推計人口
curl -H "Authorization: Bearer $QUERIA_API_KEY" "https://analytics.queria.io/v1/stats?latitude=35.6713&longitude=139.3952&radius=1000&year=2026"
# GeoJSON の Polygon か MultiPolygon（Feature に包んでもよい）
curl -X POST "https://analytics.queria.io/v1/stats" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"area":{"type":"Polygon","coordinates":[[[139.38,35.66],[139.40,35.66],[139.40,35.68],[139.38,35.68],[139.38,35.66]]]},"stats":["census","meshes"]}'
```

`POST /v1/stats` と `POST /v1/saturation` の `area` には、Polygon・MultiPolygon のほか、それらを包む Feature や FeatureCollection を渡せます。`GET /v1/threshold` や routes の `GET /v1/isochrone` が返す多角形の Feature は、`source` や `routing_source` を含めてそのまま使えます。Feature の `id`（文字列または数値）と各階層の `bbox`（数値 4 個または 6 個）は任意です。集計範囲は座標から決めます。FeatureCollection はすべての多角形を合わせて 1 つの範囲として扱います。

円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形で、queria.io の SQL の関数 `trade_area_*` の円と同じ頂点です。半径は 10km までです。読み込む量を車 30 分の到達圏と同程度に抑えるため、市区町村に含まれるメッシュ数と多角形の外接矩形に含まれるメッシュ数はそれぞれ 20,000 個（約 1,250km²）までです。辺どうしの交差を検査するため、頂点は 20,000 個までです。多角形の各環の向きは問いません（最初の環を外周、残りを穴とします）。人口の按分と施設の集計方法が食い違わないように、辺が交わる多角形、多角形どうしの重なり、外周の外の穴は 400 で断ります。

`POST /v1/stats` には、多角形の代わりに `center` と `radius` の円か、`local_government_code` を渡せます。コードは 5 桁の市区町村コードか 6 桁の全国地方公共団体コードを文字列で指定します。6 桁の場合は末尾の検査数字が合わなければ 400 `invalid_request` を返します。`properties.local_government_code` には入力した文字列をそのまま返します。市区町村は、中心がその市区町村の町丁目に入る 250m メッシュ（`profile.mesh_250m_by_city`）を按分せずに丸ごと集計するので、人口は公表値と 1% ほど違うことがあります（日野市は 189,561 人、公表値は 190,435 人）。政令指定都市と特別区部（13100）は区のメッシュを合わせた範囲です。

人口などが目標の値に届く範囲（限界値商圏）は `/v1/threshold` で返します。`target` は `census` の値の名前（既定 `population`）、`value` が目標の値で、`mode` が `walk`・`car` なら到達圏の分数（1 分刻み）、`circle` なら円の半径（50m 刻み）のうち、値が `value` 以上になる最小のものを返します。

```bash
curl -H "Authorization: Bearer $QUERIA_API_KEY" "https://analytics.queria.io/v1/threshold?latitude=35.6713&longitude=139.3952&target=population&value=30000&mode=walk"
```

応答の `properties` に `minutes` か `radius`、上限（徒歩 60 分・車 30 分・半径 10km）までに届いたか（`reached`）、その範囲の `stats` を返します。道路網の対象外の地点や道に寄せられない地点では、徒歩・車の到達圏は空になり、`reached` は `false` になります。範囲は広げても値が減らないので、1・2・4・8… と倍にして届く段を見つけ、その間を二分探索します。到達圏は上限の 1/4 の分数まで 1 回探索して輪郭だけ引き直し（`isochroneLevels`）、届かなければ上限まで探索し直します。そのため同じ分数の routes.queria.io の `/v1/isochrone` と輪郭が格子の間隔ほどずれることがあります。日野駅付近（139.3952, 35.6713）では、人口 3 万人に届く円は半径 1,050m、人口 1 万人に届く徒歩は 10 分でした。

候補地を比較するときは、`POST /v1/stats` に `points`（20 地点まで）と、円の `radius` か到達圏の `isochrone` を渡します。地点ごとに範囲を作って順に集計するため、1 回の計算量を 20 地点分までに抑えます。道路網の対象外の地点も入力順に残し、到達圏を空として集計します。各地点に同じ条件で円か到達圏を取り、その中の `stats`（`census`・`facilities`）を地点ごとに返します。値は `/v1/stats` と同じです。候補地の点数付け（どの値をどれだけ重く見るか）は使う側で決めます。

```bash
curl -X POST "https://analytics.queria.io/v1/stats" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"points":[{"id":"日野駅","latitude":35.6795,"longitude":139.3943},{"id":"豊田駅","latitude":35.6578,"longitude":139.3815}],"isochrone":{"mode":"walk","minutes":10},"stats":["census","facilities"]}'
```

円は `"radius":1000`、到達圏は `"isochrone":{"mode":"walk","minutes":10}` のように渡し、到達圏は `direction`・`slope`・`walk_speed` も routes.queria.io の `/v1/isochrone` と同じく渡せます。`points` のときは `meshes` を指定できません。応答は GeoJSON の FeatureCollection で、`features` が `points` と同じ順に並び、`properties` に `id`・`center`・`stats` を返します。`"geometry": true` を渡すと各地点の範囲を `geometry` に入れます（既定は `null`）。道に寄せられない地点は到達圏が空で、値は 0 です。

`"industry":"7671"` を渡すと、範囲の中にある業種の店の数を `stats.stores.count` に入れます。業種の渡し方は `/v1/saturation` と同じで、`area`・`center`・`local_government_code`・`points` のどれとも一緒に使えます。`stats` に指定がなくても返します。

到達圏は地点ごとに 1 回ずつ計算するので、地点ごとの（分数 ÷ 分数の上限）² の合計を徒歩 20、車 5 までにしています（徒歩は 60 分でも 20 地点、車は 30 分で 5 地点・15 分で 20 地点）。地点は 1 つずつ集計し、到達圏の格子と読んだメッシュの行は地点ごとに解放します。手元の `pnpm dev` から data.queria.io を公開の URL で読んで測った結果（`census,facilities`、2 回目）は次のとおりです。地点は新宿の周りに 1km おきに置きました。

| 条件 | 応答時間 |
|---|---|
| 円 3km、20 地点 | 6.9 秒 |
| 円 10km、20 地点 | 15.3 秒 |
| 徒歩 60 分、20 地点 | 13.9 秒 |
| 車 15 分、20 地点 | 19.6 秒 |
| 車 30 分、5 地点 | 13.2 秒 |

### 店が少ない地域（/v1/saturation）

需要に対して店が少ない地域は `GET /v1/saturation` で返します。業種は小売に限らず、飲食・医療・介護・教育などの施設も選べます。並べる値は 1 店あたりの需要で、大きいほど需要に対して店や施設が足りない（飽和度が低い）地域です。

```bash
curl -H "Authorization: Bearer $QUERIA_API_KEY" "https://analytics.queria.io/v1/saturation?latitude=35.6713&longitude=139.3952&industry=58&radius=3000&catchment_radius=1000"
```

地点から `radius`（既定 2,000、5,000 まで）の円の中に中心がある 250m メッシュごとに、メッシュの中心から `catchment_radius`（250〜3,000 m、既定 1,000 m）以内の需要と、業種 `industry`（日本標準産業分類の中分類 2 桁か細分類 4 桁。喫茶店は 7671）の店の数を集計します。業種ごとに全国の店舗数を読み込んで合算するため、`industry` はカンマ区切りで 10 個まで渡せ（例: カフェの競合を喫茶店・ハンバーガー店・食堂, レストランとして集計するなら `7671,7691,7611`）、複数の業種の店は合わせて 1 つの競合として集計します。中分類とその中の細分類（`58,5891` など）は店を 2 回数えるので一緒には渡せません。もう 1 店出したときの 1 店あたりの需要（需要 ÷ (店の数 + 1)）の大きい順に、`limit` 件（既定 10）を返します。GET と POST のどちらも、地図の表示範囲を一度に塗れるように上位 500 件まで指定できます。

- 需要は `demand` で選びます。`population`（既定）・`population_under_15`・`population_15_64`・`population_65_over`・`households` で、中心が `catchment_radius` 以内にある 250m メッシュの令和2年国勢調査の値の合計です。住む人だけを集計するので、通勤・通学の人や駅の乗降客は入りません
- 店は `profile.facilities` の点のうち、位置が `catchment_radius` 以内にあるものの `count_weight`（飲食店は、届け出ずにやめた店と、台帳にも地図にも無い店を割合で見込んだ重み。ほかは 1）を合計します。`stores` は整数に丸めた値で、1 店あたりの需要は丸める前の値で計算します。細分類は店名や台帳の業種から決まった店だけに付くので、細分類で集計すると中分類より少なくなります
- 客も店も市区町村の境を越えて集計します。範囲の端のメッシュも、範囲の外の人と店を含めて集計します
- 並べるのは `profile.indicators_by_mesh_250m` に行のある（人か店のある）メッシュだけで、需要が `min_demand`（既定 500）未満のものは外します
- `national` は同じテーブル・同じ集計方法で全国を集計した値（`profile.indicators_by_industry`。複数の業種は店の数を合算します）です。`national_ratio` は各メッシュの値を全国の 1 店あたりの需要で割った倍率です

メッシュの値は範囲に左右されません。範囲はどのメッシュを返すかだけを決めます。地図に塗るときは、円の代わりに `bbox`（西端の経度,南端の緯度,東端の経度,北端の緯度）で表示範囲を渡せます（例: `bbox=139.37,35.66,139.42,35.70&industry=7671&limit=500`）。`bbox` と `latitude`・`longitude` は一緒に渡せません。各商圏の需要と店のデータをメモリに収めるため、並べるメッシュは 4,000 個（約 250km²）までです。

範囲を多角形や市区町村で渡すときは `POST /v1/saturation` で呼びます。範囲は `POST /v1/stats` と同じく、`area`（GeoJSON の Polygon・MultiPolygon。到達圏の応答もそのまま渡せます）、`center` と `radius` の円、`local_government_code`（5 桁の市区町村コードか 6 桁の全国地方公共団体コード）のどれか 1 つで渡します。検査数字は stats と同じ方法で確認し、応答の最上位に `local_government_code` を入力どおり返します。ほかの値は GET と同じ名前で JSON に入れます。並べるメッシュは 4,000 個（約 250km²）までです。

`industry` に渡せる業種の一覧（コード・名前・中分類か細分類か・全国の店の数）は `GET /v1/industries` で返します。店のある業種だけが入ります。

```bash
curl -H "Authorization: Bearer $QUERIA_API_KEY" "https://analytics.queria.io/v1/industries"
```

```bash
curl -X POST "https://analytics.queria.io/v1/saturation" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"local_government_code":"13212","industry":"7671","catchment_radius":500}'
```

市区町村は、中心がその市区町村の町丁目に入る 250m メッシュ（`profile.mesh_250m_by_city`）を並べます。商圏はここでも市区町村の境を越えて集計します。

範囲の代わりに `points`（4,000 地点まで）を渡すと、メッシュの中心の代わりに渡した地点で同じ値を求めます。地点ごとに商圏を集計するため、地点数の上限を範囲指定時のメッシュ数と同じにしています。町丁目の中心を渡せば、メッシュと同じ式で町丁目を塗れます。需要は中心が地点から `catchment_radius` 以内にある 250m メッシュの値の合計、店は位置が地点から `catchment_radius` 以内にある数で、`industry`・`demand`・`min_demand` もメッシュのときと同じです。

```bash
curl -X POST "https://analytics.queria.io/v1/saturation" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"points":[{"id":"日野駅","latitude":35.6795,"longitude":139.3943},{"id":"豊田駅","latitude":35.6578,"longitude":139.3815}],"industry":"7671","catchment_radius":800}'
```

応答は `/v1/stats` に `points` を渡したときと同じく GeoJSON の FeatureCollection で、`features` が `points` と同じ順に並びます。`geometry` は地点の Point、`properties` に `id` と `demand`・`stores`・`per_store`・`per_store_after_entry`・`national_ratio`、`rank` を返します。`rank` は需要が `min_demand` 以上の地点の中での `per_store_after_entry` の順位で、`min_demand` 未満の地点は外さずに `null` にします。`limit` は使いません。`industries`・`national`・`source` はメッシュのときと同じです。範囲指定時と同程度の読み込み量に抑えるため、地点の商圏が重なる 250m メッシュは合わせて 8,000 個までです（並べるメッシュ 4,000 個の正方形に商圏 3,000m を足して読むのと同じくらい）。

東京都心（新宿駅、飲食店）で `radius=5000&catchment_radius=3000` のとき、読むメッシュは 3,090、店は 75,426 件で、data.queria.io から読んで 5.2 秒、ヒープ 48MB に収まりました。

### 条件に合う地域（/v1/filter）

範囲の中の 250m メッシュか町丁目から、条件に合うものをコードと値で返します。範囲は `POST /v1/stats` と同じく `area`・`center` と `radius`・`local_government_code` のどれか 1 つで渡します。

```bash
# 日野市の 250m メッシュのうち、洪水の想定浸水深が 3m 未満で、土砂災害警戒区域に重ならないもの
curl -X POST "https://analytics.queria.io/v1/filter" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"local_government_code":"13212","where":{"all":[{"column":"flood_depth_max","op":"<","value":3},{"column":"landslide_warning_share","op":"=","value":0}]}}'
```

- `where` は比較（`column`・`op`・`value`）か、条件を `all`（すべて）・`any`（どれか）・`not`（否定）で組んだものです。`op` は `=`・`!=`・`>`・`>=`・`<`・`<=`、`value` は数値です。比較は 20 個まで、入れ子は 4 段までです
- `unit` は `mesh_250m`（既定）か `small_area`（町丁目）です。町丁目は `local_government_code` を渡したときだけ使えます（政令指定都市は区のコード）
- 使える列は `/openapi.json` の `/v1/filter` の説明にあります。深さと距離は m、割合（`_share`）は 0〜1 です。250m メッシュの `population`・`households` は令和2年国勢調査、町丁目は住民基本台帳の値です。町丁目では `nearest_station_distance`（最寄り駅までの距離）と `residential_price_median`（住宅地の地価の中央値、円/m²）も使えます
- 値の無い（元のデータが収録していない）メッシュ・町丁目の比較は不明として扱い、結果に含めません。`not` で反転しても条件に合ったことにはしません
- 範囲の端のメッシュは、少しでも重なれば含めます。値は按分しません
- `sort`（既定は `population`）と `order`（`asc`・`desc`、既定は `desc`）で並べ、`limit`（既定 100、1,000 まで）件ずつ返します。続きは `next_cursor` を `cursor` に渡します

応答の `results` は `code`（メッシュコードか町丁目のコード）・`name`（町丁目だけ）・`population`・`households` と、条件と並べ替えに使った列の `values` です。`total` は条件に合った数です。

## セルフホスト

自分の Cloudflare アカウントの Worker として、同じ APIを動かせます。API は、自分の R2 バケットにコピーした経路タイルと 250m メッシュのテーブルを読みます。data.queria.io から取るのはコピーするときだけで、API を呼ぶたびには取りません。Node.js・pnpm・[uv](https://docs.astral.sh/uv/) を使います。

```bash
pnpm install
pnpm exec cf auth login
pnpm exec cf r2 buckets create --name analytics-data
```

R2 の [API トークン](https://developers.cloudflare.com/r2/api/tokens/)（S3 互換）を作り、環境変数に入れます。

```bash
export AWS_ENDPOINT_URL=https://<アカウント ID>.r2.cloudflarestorage.com
export AWS_ACCESS_KEY_ID=…
export AWS_SECRET_ACCESS_KEY=…
```

データをコピーして、デプロイします。

ミラーには `fdl mirror` が使える FDL CLI を PATH に入れてください。旧ミラーがある場合は別の場所に退避し、初回は空のフォルダに取得します。`.fdl-mirror/` はローカル専用で、R2 に同期しません。

```bash
pnpm mirror
pnpm self-host
```

`https://analytics.<アカウントのサブドメイン>.workers.dev` で API が動きます。設定は [`cloudflare.config.ts`](cloudflare.config.ts) の `self-host` にあります。

- `pnpm mirror` は、経路タイル（`queria/routes`）と、250m メッシュのテーブル（`queria/area_profile`）の今のバージョンを `mirror/` に写してから `s3://analytics-data/datasets/<データセット>/` にコピーします。data.queria.io への要求は 1 分に 240 回までに間引くので、トークンなしの上限（IP アドレスごとに 1 分 300 回）の中でコピーできます。バケット名を変えるときは `R2_BUCKET` に入れ、`cloudflare.config.ts` の `self-host` の R2 バケット名も合わせます
- Queria のデータは更新されます。最新のデータにするのは必要なときだけで構いません。そのときは `pnpm mirror` をもう一度実行します。コピー済みのファイルは飛ばすので、新しいファイルだけをコピーします。前のバージョンだけが使うファイルはバケットに残ります
- `/v1/stats` の `year` は、初めの設定では使えません（400 を返します）。使うときは `scripts/mirror.sh` のデータセットに `queria/population_estimates` を加え、`cloudflare.config.ts` の `self-host` の `env` に `ESTIMATES_DATASET` を加えます。このデータセットには建物ごとの推計なども入っているので、コピーは大きくなります
- データの更新は自分で行います。その代わり、API の呼び出しに Queria への依存も料金もありません
- 同じアカウントに routes（`routes-data`）をセルフホスト済みなら、同じバケットを指して `pnpm mirror` を共用できます。`cloudflare.config.ts` の `self-host` の R2 バケット名を `routes-data` に変えます
- API キーの照合と回数の上限は付けていません。外に公開するときは、Cloudflare の WAF のレート制限などで上限をかけます
- 入力の座標は Queria に送られません。API の呼び出しで Queria に届く通信はありません

## 開発

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm check
pnpm run deploy       # 本番（analytics.queria.io）
pnpm run deploy:stg   # stg（analytics.stg.queria.io）
```

## デプロイ

Cloudflare の Workers Builds が、`production` ブランチへの push で本番（`queria-analytics`、https://analytics.queria.io）に、`main` への push で stg（`queria-analytics-stg`、https://analytics.stg.queria.io）にデプロイします。main に入った変更は、main → production の PR を「Create a merge commit」でマージすると本番に出ます。

stg は誰でも呼べますが、stg の Queria で発行した API キーが要ります。キーは stg の Queria で照合します。手でデプロイするときは `pnpm run deploy`（本番）か `pnpm run deploy:stg`（stg）を実行します。

### stg の表の索引

経路タイルは、stg でも本番と同じ data.queria.io の公開データセットを読みます。250m メッシュ・施設・町丁目・市区町村・業種の表は、本番とセルフホストが data.queria.io の Parquet から読むのに対し、stg は R2 バケット `analytics-tables-stg` に置いた索引から読みます。索引は [static-db-builder](https://github.com/queria-io/static-db-builder) が `area_profile` データセットから作り、行をメッシュコードの順に並べます。隣り合うメッシュを 1 回の読み取りでまとめて取れます。返す値はどちらも同じです。`year` の推計人口は、stg でも data.queria.io の Parquet から読みます。

索引の内容は [`sdb.config.ts`](sdb.config.ts)、読む処理は [`src/index-tables.ts`](src/index-tables.ts) にあります。次のコマンドで索引を作って置きます。R2 の API トークン（S3 互換）を使います。

```bash
pnpm exec cf r2 buckets create --name analytics-tables-stg --location-hint apac   # 最初の 1 回だけ
export CLOUDFLARE_ACCOUNT_ID=…
export R2_ACCESS_KEY_ID=…
export R2_SECRET_ACCESS_KEY=…
pnpm index:build   # 手元の .sdb/ に作る（約 125MB）
pnpm index:stg     # 作って analytics-tables-stg に置き、stg が読むバージョンを切り替え、古いバージョンを消す
```

- バケットに索引が無いと、stg の `/v1/stats`・`/v1/threshold`・`/v1/saturation`・`/v1/industries` は 500 を返します。`INDEX` をバインドした Worker をデプロイする前に `pnpm index:stg` を実行します
- バケットは Worker をデプロイする前に作ります。先にデプロイすると場所の指定なしで自動で作られ、同じ名前では後から場所を変えられません
- 毎月 5 日 05:00（日本時間）に、GitHub Actions の「Index」が索引を作り直します。`area_profile` の毎月 4 日の更新の後です。すぐに新しいデータにするときは、「Index」を手で起動するか `pnpm index:stg` を実行します。Worker のデプロイは要らず、動いている Worker は最後の確認から 1 分たった後の要求で新しいバージョンを確かめます
- 「Index」が最後の `src/sdb.generated.ts` の検査で失敗したときは、列の型などが変わっています。stg は前の索引を読み続けるので、`pnpm index:build` で作り直したファイルをコミットします

## ライセンス

ライセンスは [FSL-1.1-MIT](LICENSE.md) です。自分や自社のために使う・動かす・直すのは自由で、同じものを他社向けのサービスとして提供することだけを禁じます。各バージョンは公開から 2 年たつと MIT License になります。
