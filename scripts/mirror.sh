#!/bin/sh
# 経路タイルと 250m メッシュの表を、data.queria.io から自分の R2 バケットに写す (README.md のセルフホスト)。
# 引数はそのまま fdl mirror に渡す (--prune など)
set -e
bucket="${R2_BUCKET:-analytics-data}"
for dataset in queria/routes queria/area_profile; do
  uvx --from 'fdl-cli[s3]>=0.45.1' fdl mirror "https://data.queria.io/datasets/$dataset/" "s3://$bucket/datasets/$dataset/" "$@"
done
