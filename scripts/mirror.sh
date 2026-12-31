#!/bin/sh
# 経路タイルと 250m メッシュの表を、data.queria.io から mirror/ に写し、自分の R2 バケットに置く (README.md のセルフホスト)。
# AWS_ENDPOINT_URL・AWS_ACCESS_KEY_ID・AWS_SECRET_ACCESS_KEY が要る
set -e
bucket="${R2_BUCKET:-analytics-data}"
for dataset in queria/routes queria/area_profile; do
  fdl mirror "https://data.queria.io/datasets/$dataset/" "mirror/$dataset"
  # 一覧 (datapackage.json) は最後に置く。途中で止まっても、そろっていないバージョンは読まれない
  uvx --from awscli aws s3 sync --no-progress "mirror/$dataset/" "s3://$bucket/datasets/$dataset/" --exclude datapackage.json --exclude ".fdl-mirror/*"
  uvx --from awscli aws s3 cp "mirror/$dataset/datapackage.json" "s3://$bucket/datasets/$dataset/datapackage.json"
done
