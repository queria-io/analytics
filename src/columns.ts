// Queria の area_profile データセットから読む列。索引を作る sdb.config.ts と、索引を読む src/index-tables.ts が使う

/**
 * 按分して合計する国勢調査の列。応答では census_ を外した名前で返す。年齢は 0〜14・15〜64・65 以上・75 以上・
 * 85 以上・95 以上 (以上の区分は上の区分を含む) で、それぞれ男女別の列がある
 */
export const CENSUS_COLUMNS = [
  "census_population",
  "census_population_male",
  "census_population_female",
  "census_population_under_15",
  "census_population_under_15_male",
  "census_population_under_15_female",
  "census_population_15_64",
  "census_population_15_64_male",
  "census_population_15_64_female",
  "census_population_65_over",
  "census_population_65_over_male",
  "census_population_65_over_female",
  "census_population_75_over",
  "census_population_75_over_male",
  "census_population_75_over_female",
  "census_population_85_over",
  "census_population_85_over_male",
  "census_population_85_over_female",
  "census_population_95_over",
  "census_population_95_over_male",
  "census_population_95_over_female",
  "census_foreign_population",
  "census_households",
  "census_general_households",
  "census_households_1_person",
  "census_households_2_person",
  "census_households_3_person",
  "census_households_4_person",
  "census_households_5_person",
  "census_households_6_person",
  "census_households_7_over_person",
  "census_nuclear_family_households",
  "census_households_with_under_6",
  "census_households_with_65_over",
  "census_elderly_single_households",
  "census_elderly_couple_households",
] as const;

/**
 * 250m メッシュを縦横 4 つずつに分けた 16 マス (約 62.5m) の番号。250m メッシュコードの続きと同じ付け方で、
 * 1 桁目が 125m、2 桁目が 62.5m の位置 (1=南西 2=南東 3=北西 4=北東)
 */
export const CELLS = ["1", "2", "3", "4"].flatMap((a) => ["1", "2", "3", "4"].map((b) => a + b));

/** マスごとの、メッシュの建物の推計人口に占める割合 (0〜1)。推計人口のある建物が無いメッシュは null */
export const CELL_SHARE_COLUMNS = CELLS.map((c) => `building_population_share_${c}` as const);

/** 按分して合計する施設の件数の列 (Queria の poi の閉店を除いた店舗・施設を 250m メッシュで数えたもの) */
export const FACILITY_COLUMNS = [
  "facility_count",
  "food_count",
  "grocery_count",
  "shopping_count",
  "medical_count",
  "education_count",
] as const;

/**
 * パーセンタイルの列 (profile.indicators_by_mesh_250m の <指標>_pct_national・_pct_prefecture・_pct_city)。
 * 全国・同じ都道府県・同じ市区町村のメッシュの中で、値がこのメッシュより小さいメッシュの割合 (0〜100)。
 * 応答の名前と、データセットの指標の列
 */
export const PERCENTILE_OF = {
  population: "census_population",
  aged_65_over_rate: "census_aged_65_over_rate",
  facilities: "facility_count",
} as const;
export const SCOPES = ["national", "prefecture", "city"] as const;

export const PERCENTILE_COLUMNS = Object.values(PERCENTILE_OF).flatMap((c) =>
  SCOPES.map((s) => `${c}_pct_${s}` as const),
);

/** 年齢階級の下限。0〜74 歳は 5 歳刻みで、最後は 75 歳以上 */
export const AGE_STARTS = Array.from({ length: 16 }, (_, i) => i * 5);
export const AGE_LAST = 75;
type Sex = "male" | "female";
export const ageColumn = (sex: Sex, start: number) =>
  `${sex}_${start === AGE_LAST ? "75_over" : `${start}_${start + 4}`}`;
export const AGE_COLUMNS = (["male", "female"] as const).flatMap((sex) =>
  AGE_STARTS.map((start) => ageColumn(sex, start)),
);

/** 需要に選べる profile.indicators_by_mesh_250m の列。応答と profile.indicators_by_industry では census_ を外した名前 */
export const DEMANDS = [
  "population",
  "population_under_15",
  "population_15_64",
  "population_65_over",
  "households",
] as const;
export type Demand = (typeof DEMANDS)[number];
export const DEMAND_COLUMNS = DEMANDS.map((d) => `census_${d}` as const);
