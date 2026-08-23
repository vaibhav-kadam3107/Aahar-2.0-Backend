-- ============================================================
-- Shared Food Nutrition Reference Table
-- Global lookup table (NOT per-user, no RLS scoping needed) —
-- written only by edge functions, read by analyze-meal's Stage 2.
-- ============================================================

CREATE TABLE IF NOT EXISTS food_nutrition_reference (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  canonical_name TEXT NOT NULL UNIQUE,
  calories_per_100g NUMERIC NOT NULL,
  protein_per_100g NUMERIC NOT NULL,
  carbs_per_100g NUMERIC NOT NULL,
  fat_per_100g NUMERIC NOT NULL,
  fiber_per_100g NUMERIC NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed', -- 'seed' | 'ai_filled'
  confidence TEXT NOT NULL DEFAULT 'verified', -- 'verified' | 'approximate'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_food_nutrition_canonical_name ON food_nutrition_reference (canonical_name);

-- Optional: synonym map so vision-model output normalizes to a canonical_name above
CREATE TABLE IF NOT EXISTS food_name_synonyms (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  synonym TEXT NOT NULL UNIQUE,
  canonical_name TEXT NOT NULL REFERENCES food_nutrition_reference(canonical_name)
);

-- Unit conversions for count-based items ("2 rotis" -> grams)
CREATE TABLE IF NOT EXISTS food_unit_conversions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  canonical_name TEXT NOT NULL REFERENCES food_nutrition_reference(canonical_name),
  unit_label TEXT NOT NULL, -- e.g. 'piece', 'cup', 'katori', 'tbsp'
  grams_per_unit NUMERIC NOT NULL
);

-- ============================================================
-- Seed data — common staples, values per 100g
-- 'verified' = grounded in IFCT/NIN-referenced sources
-- 'approximate' = prepared/mixed dishes vary 30-50% by oil/ghee used;
--   treat as a reasonable starting estimate, not ground truth
-- ============================================================

INSERT INTO food_nutrition_reference (canonical_name, calories_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, fiber_per_100g, source, confidence) VALUES
-- Grains & breads
('roti', 260, 9.0, 43.0, 6.0, 3.5, 'seed', 'verified'),
('naan', 291, 9.0, 50.0, 6.0, 2.0, 'seed', 'verified'),
('paratha_plain', 335, 6.0, 45.0, 14.0, 3.0, 'seed', 'approximate'),
('rice_cooked', 130, 2.7, 28.0, 0.3, 0.4, 'seed', 'verified'),
('idli', 112, 2.5, 22.0, 0.3, 1.0, 'seed', 'verified'),
('dosa_plain', 166, 3.9, 24.0, 6.0, 1.0, 'seed', 'approximate'),
('bread_whole_wheat', 247, 13.0, 41.0, 3.4, 7.0, 'seed', 'verified'),

-- Dal & legumes
('dal_cooked', 116, 7.0, 16.0, 2.5, 4.0, 'seed', 'approximate'),
('chana_boiled', 164, 8.9, 27.0, 2.6, 7.6, 'seed', 'verified'),
('rajma_cooked', 127, 8.7, 22.8, 0.5, 6.4, 'seed', 'verified'),

-- Proteins
('paneer', 265, 18.0, 1.2, 20.0, 0.0, 'seed', 'verified'),
('chicken_breast_grilled', 165, 31.0, 0.0, 3.6, 0.0, 'seed', 'verified'),
('egg_boiled', 155, 13.0, 1.1, 11.0, 0.0, 'seed', 'verified'),

-- Dairy
('curd_yogurt_plain', 61, 3.5, 4.7, 3.3, 0.0, 'seed', 'verified'),
('greek_yogurt_plain', 59, 10.0, 3.6, 0.4, 0.0, 'seed', 'verified'),
('milk_whole', 61, 3.2, 4.8, 3.3, 0.0, 'seed', 'verified'),
('ghee', 900, 0.0, 0.0, 100.0, 0.0, 'seed', 'verified'),

-- Vegetables
('spinach_raw', 23, 2.9, 3.6, 0.4, 2.2, 'seed', 'verified'),
('potato_boiled', 87, 1.9, 20.0, 0.1, 1.8, 'seed', 'verified'),
('tomato', 18, 0.9, 3.9, 0.2, 1.2, 'seed', 'verified'),
('onion', 40, 1.1, 9.3, 0.1, 1.7, 'seed', 'verified'),
('cucumber', 15, 0.65, 3.6, 0.1, 0.5, 'seed', 'verified'),

-- Fruits
('banana', 89, 1.1, 23.0, 0.3, 2.6, 'seed', 'verified'),
('apple', 52, 0.3, 14.0, 0.2, 2.4, 'seed', 'verified'),

-- Nuts
('almonds', 579, 21.0, 22.0, 50.0, 12.5, 'seed', 'verified'),
('peanuts', 567, 26.0, 16.0, 49.0, 8.5, 'seed', 'verified'),

-- Common prepared dishes (high variability — approximate)
('sambar', 65, 3.0, 9.0, 2.0, 2.5, 'seed', 'approximate'),
('aloo_sabzi', 150, 2.5, 18.0, 8.0, 2.0, 'seed', 'approximate'),
('palak_paneer', 180, 8.0, 6.0, 14.0, 2.0, 'seed', 'approximate'),
('chicken_curry', 165, 15.0, 6.0, 10.0, 1.5, 'seed', 'approximate')

ON CONFLICT (canonical_name) DO NOTHING;

-- ============================================================
-- Seed synonyms — map common alternate names to the canonical entries above
-- ============================================================

INSERT INTO food_name_synonyms (synonym, canonical_name) VALUES
('chapati', 'roti'),
('phulka', 'roti'),
('fulka', 'roti'),
('cooked rice', 'rice_cooked'),
('steamed rice', 'rice_cooked'),
('white rice', 'rice_cooked'),
('curd', 'curd_yogurt_plain'),
('dahi', 'curd_yogurt_plain'),
('chana', 'chana_boiled'),
('chickpeas', 'chana_boiled'),
('kidney beans', 'rajma_cooked'),
('boiled egg', 'egg_boiled'),
('grilled chicken', 'chicken_breast_grilled'),
('dosa', 'dosa_plain'),
('paratha', 'paratha_plain')
ON CONFLICT (synonym) DO NOTHING;

-- ============================================================
-- Seed unit conversions — count-based portions to grams
-- ============================================================

INSERT INTO food_unit_conversions (canonical_name, unit_label, grams_per_unit) VALUES
('roti', 'piece', 40),
('naan', 'piece', 90),
('paratha_plain', 'piece', 60),
('idli', 'piece', 35),
('dosa_plain', 'piece', 80),
('rice_cooked', 'cup', 158),
('dal_cooked', 'cup', 198),
('dal_cooked', 'katori', 100),
('curd_yogurt_plain', 'cup', 245),
('ghee', 'tbsp', 14),
('egg_boiled', 'piece', 50),
('banana', 'piece', 118),
('apple', 'piece', 182);
