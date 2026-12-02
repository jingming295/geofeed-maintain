CREATE TABLE "legacy_feed_aliases" (
	"as_number" bigint PRIMARY KEY NOT NULL,
	"user_asn_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_feed_aliases_as_number" CHECK ("legacy_feed_aliases"."as_number" BETWEEN 1 AND 4294967295)
);
--> statement-breakpoint
ALTER TABLE "legacy_id_map" DROP CONSTRAINT "legacy_id_map_table";--> statement-breakpoint
ALTER TABLE "legacy_feed_aliases" ADD CONSTRAINT "legacy_feed_aliases_user_asn_id_user_asns_id_fk" FOREIGN KEY ("user_asn_id") REFERENCES "public"."user_asns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_feed_aliases" ADD CONSTRAINT "legacy_feed_aliases_run_id_migration_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."migration_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_feed_aliases_record_idx" ON "legacy_feed_aliases" USING btree ("user_asn_id");--> statement-breakpoint
ALTER TABLE "legacy_id_map" ADD CONSTRAINT "legacy_id_map_table" CHECK ("legacy_id_map"."legacy_table" IN ('Users', 'ASNs', 'Prefixes', 'Cities', 'Zipcodes', 'Feeds'));