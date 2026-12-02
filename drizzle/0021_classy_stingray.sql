-- ISO 3166 dictionary sync (epic 10, story 1): one row per applied sync of the
-- country and subdivision dictionary to an official Debian iso-codes release —
-- the version it follows from then on, the platform admin who applied it, when,
-- and how many countries it added and renamed and how many subdivisions it
-- added. The newest row is the version /admin/dictionary shows; with no row the
-- dictionary still holds the bundled GeoNames snapshot. No data changes: the
-- table starts empty and no existing row is read or written. Migrate before
-- deploying: the new code reads and writes the table.
CREATE TABLE "location_dictionary_syncs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" text NOT NULL,
	"synced_by" uuid NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"countries_added" integer NOT NULL,
	"countries_renamed" integer NOT NULL,
	"subdivisions_added" integer NOT NULL,
	CONSTRAINT "location_dictionary_syncs_version" CHECK ("location_dictionary_syncs"."version" ~ '^(0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})([.](0|[1-9][0-9]{0,5}))?$'),
	CONSTRAINT "location_dictionary_syncs_counts" CHECK ("location_dictionary_syncs"."countries_added" >= 0 AND "location_dictionary_syncs"."countries_renamed" >= 0 AND "location_dictionary_syncs"."subdivisions_added" >= 0)
);
--> statement-breakpoint
ALTER TABLE "location_dictionary_syncs" ADD CONSTRAINT "location_dictionary_syncs_synced_by_users_id_fk" FOREIGN KEY ("synced_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "location_dictionary_syncs_synced_idx" ON "location_dictionary_syncs" USING btree ("synced_at");