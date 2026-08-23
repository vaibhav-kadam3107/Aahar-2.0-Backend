-- ============================================================
-- RLS policies for the shared (non-per-user) nutrition tables
-- Run this against the existing food_nutrition_reference,
-- food_name_synonyms, and food_unit_conversions tables.
-- These have no user_id column since they're global reference
-- data, so they need explicit policies rather than the usual
-- user_id = auth.uid() pattern used elsewhere in this project.
-- ============================================================

ALTER TABLE food_nutrition_reference ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Authenticated users can read food_nutrition_reference"
  ON food_nutrition_reference FOR SELECT
  USING (true);

CREATE POLICY "Authenticated users can insert into food_nutrition_reference"
  ON food_nutrition_reference FOR INSERT
  WITH CHECK (true);

ALTER TABLE food_name_synonyms ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Authenticated users can read food_name_synonyms"
  ON food_name_synonyms FOR SELECT
  USING (true);

CREATE POLICY "Authenticated users can insert into food_name_synonyms"
  ON food_name_synonyms FOR INSERT
  WITH CHECK (true);

ALTER TABLE food_unit_conversions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Authenticated users can read food_unit_conversions"
  ON food_unit_conversions FOR SELECT
  USING (true);

CREATE POLICY "Authenticated users can insert into food_unit_conversions"
  ON food_unit_conversions FOR INSERT
  WITH CHECK (true);

-- Intentionally no UPDATE/DELETE policies for authenticated users —
-- these tables should only grow/self-correct via the edge function's
-- insert-on-miss logic, not be mutated by arbitrary client requests.
