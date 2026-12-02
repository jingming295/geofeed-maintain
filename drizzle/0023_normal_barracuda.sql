-- What each ISO 3166 sync changed (review of epic 10, stories 2 and 3): a sync
-- row now keeps which codes it retired and restored, per level (a subdivision
-- in its ISO form, `HK-NKT`), and the ids of the records its bump gave a
-- pending change, each list sorted. The four counts stay as they were. Every
-- column has a constant default of the empty array, so adding it is
-- metadata-only and rewrites nothing: the rows written so far read as "not
-- recorded", and the build before this one keeps inserting sync rows without
-- naming these columns. Migrate before deploying: the new code writes them.
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "countries_retired_codes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "countries_restored_codes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "subdivisions_retired_codes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "subdivisions_restored_codes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD COLUMN "bumped_record_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;