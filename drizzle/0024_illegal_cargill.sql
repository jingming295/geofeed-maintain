-- One city and one zipcode per place of one account (owner's decision,
-- 2026-11-21): a city is unique on (user, country or region, subdivision,
-- name) and a zipcode on (user, country or region, subdivision, city, code),
-- names and codes ignoring case. The database decides, so the add answers 409
-- from the index's unique violation, never from a check before the insert.
--
-- Duplicates already stored are merged by hand, never here: the guard below
-- counts the groups an index would refuse and stops the migration, before any
-- index exists, so the deploy stops with the live app untouched. Production
-- held 1 city and 0 zipcodes when this was written, so none.
--
-- The build before this one keeps reading and writing as it did; only its add
-- of an identical entry now fails, as its generic 503.
DO $$
DECLARE
  city_groups bigint;
  zipcode_groups bigint;
BEGIN
  SELECT count(*) INTO city_groups FROM (
    SELECT 1 FROM "cities"
     GROUP BY "user_id", "country_code", "subdivision_key", lower("name")
    HAVING count(*) > 1) AS duplicates;
  SELECT count(*) INTO zipcode_groups FROM (
    SELECT 1 FROM "zipcodes"
     GROUP BY "user_id", "country_code", "subdivision_key", "city_key", lower("code")
    HAVING count(*) > 1) AS duplicates;
  IF city_groups > 0 OR zipcode_groups > 0 THEN
    RAISE EXCEPTION 'Duplicate locations: % city group(s) and % zipcode group(s) are identical ignoring case. Merge them by hand, then migrate again.',
      city_groups, zipcode_groups;
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "cities_name_unique" ON "cities" USING btree ("user_id","country_code","subdivision_key",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "zipcodes_code_unique" ON "zipcodes" USING btree ("user_id","country_code","subdivision_key","city_key",lower("code"));
