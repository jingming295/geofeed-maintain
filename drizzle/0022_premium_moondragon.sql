-- Retired codes (epic 10, story 2): a country or subdivision that no level of
-- the newest iso-codes release lists (XK and its subdivisions aside) is marked
-- retired, never deleted, and a later release that lists it again clears the
-- mark. `retired_at` is null while the code is valid. Each sync row also
-- counts the codes it retired and restored; the four counts default to 0,
-- which is what the existing 10.1 row did, and the replaced counts CHECK holds
-- for it. No data changes: every code stays valid until an admin applies a
-- sync. Adding a nullable column, or one with a constant default, is
-- metadata-only. Migrate before deploying: the new code reads and writes these
-- columns.
ALTER TABLE "location_dictionary_syncs" DROP CONSTRAINT "location_dictionary_syncs_counts";--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "countries_retired" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "countries_restored" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "subdivisions_retired" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "subdivisions_restored" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subdivisions" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD CONSTRAINT "location_dictionary_syncs_counts" CHECK ("location_dictionary_syncs"."countries_added" >= 0 AND "location_dictionary_syncs"."countries_renamed" >= 0 AND "location_dictionary_syncs"."subdivisions_added" >= 0 AND "location_dictionary_syncs"."countries_retired" >= 0 AND "location_dictionary_syncs"."countries_restored" >= 0 AND "location_dictionary_syncs"."subdivisions_retired" >= 0 AND "location_dictionary_syncs"."subdivisions_restored" >= 0);