CREATE TABLE "legacy_id_map" (
	"legacy_table" text NOT NULL,
	"legacy_id" bigint NOT NULL,
	"user_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_id_map_legacy_table_legacy_id_user_id_pk" PRIMARY KEY("legacy_table","legacy_id","user_id"),
	CONSTRAINT "legacy_id_map_table" CHECK ("legacy_id_map"."legacy_table" IN ('Users', 'ASNs', 'Prefixes', 'Cities', 'Zipcodes')),
	CONSTRAINT "legacy_id_map_legacy_id" CHECK ("legacy_id_map"."legacy_id" > 0)
);
--> statement-breakpoint
CREATE TABLE "migration_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_sha256" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"counts" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "migration_runs_source_sha256" CHECK ("migration_runs"."source_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "migration_runs_state" CHECK ("migration_runs"."state" IN ('running', 'succeeded', 'failed')),
	CONSTRAINT "migration_runs_finished" CHECK (("migration_runs"."state" = 'running') = ("migration_runs"."finished_at" IS NULL)),
	CONSTRAINT "migration_runs_counts" CHECK (("migration_runs"."state" = 'running') = ("migration_runs"."counts" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "legacy_id_map" ADD CONSTRAINT "legacy_id_map_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_id_map" ADD CONSTRAINT "legacy_id_map_run_id_migration_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."migration_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_id_map_owner_idx" ON "legacy_id_map" USING btree ("user_id","legacy_table");