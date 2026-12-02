CREATE TABLE "backup_barrier" (
	"key" text PRIMARY KEY NOT NULL,
	"holder" uuid,
	"acquired_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "backup_barrier_key" CHECK ("backup_barrier"."key" = 'global'),
	CONSTRAINT "backup_barrier_window" CHECK (("backup_barrier"."holder" IS NULL) = ("backup_barrier"."acquired_at" IS NULL) AND ("backup_barrier"."holder" IS NULL) = ("backup_barrier"."expires_at" IS NULL)),
	CONSTRAINT "backup_barrier_expiry" CHECK ("backup_barrier"."expires_at" IS NULL OR "backup_barrier"."expires_at" > "backup_barrier"."acquired_at")
);
--> statement-breakpoint

-- The singleton row exists from the first moment a migration has run, because
-- taking the barrier is a conditional update and never an insert. No run can
-- create a second one: `key` is the primary key and its CHECK pins the value.
INSERT INTO "backup_barrier" ("key") VALUES ('global');--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"failure_code" text,
	"barrier_acquired_at" timestamp with time zone NOT NULL,
	"barrier_expires_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"directory" text,
	"dump_sha256" text,
	"dump_bytes" bigint,
	"manifest_digest" text,
	"version_count" integer DEFAULT 0 NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"total_bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "backup_runs_state" CHECK ("backup_runs"."state" IN ('running', 'succeeded', 'failed')),
	CONSTRAINT "backup_runs_failure_code" CHECK ("backup_runs"."failure_code" IS NULL OR "backup_runs"."failure_code" IN ('busy', 'dump_failed', 'corrupt', 'aborted', 'expired')),
	CONSTRAINT "backup_runs_failure" CHECK (("backup_runs"."state" = 'failed') = ("backup_runs"."failure_code" IS NOT NULL)),
	CONSTRAINT "backup_runs_finished" CHECK (("backup_runs"."state" = 'running') = ("backup_runs"."finished_at" IS NULL)),
	CONSTRAINT "backup_runs_finished_order" CHECK ("backup_runs"."finished_at" IS NULL OR "backup_runs"."finished_at" >= "backup_runs"."started_at"),
	CONSTRAINT "backup_runs_barrier_window" CHECK ("backup_runs"."barrier_expires_at" > "backup_runs"."barrier_acquired_at"),
	CONSTRAINT "backup_runs_published" CHECK (("backup_runs"."state" = 'succeeded') = ("backup_runs"."directory" IS NOT NULL)),
	CONSTRAINT "backup_runs_dump" CHECK ("backup_runs"."state" <> 'succeeded' OR "backup_runs"."dump_sha256" IS NOT NULL),
	CONSTRAINT "backup_runs_dump_sha256" CHECK ("backup_runs"."dump_sha256" IS NULL OR "backup_runs"."dump_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "backup_runs_manifest_digest" CHECK ("backup_runs"."manifest_digest" IS NULL OR "backup_runs"."manifest_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "backup_runs_counts" CHECK ("backup_runs"."version_count" >= 0 AND "backup_runs"."file_count" >= 0 AND "backup_runs"."total_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "feed_versions" ADD COLUMN "deleting_at" timestamp with time zone;--> statement-breakpoint
-- Rows evicted before this column existed carry the only timestamp they have.
-- Their grace period therefore starts at `created_at`, which is the conservative
-- reading: nothing becomes collectable earlier than the old behaviour.
UPDATE "feed_versions" SET "deleting_at" = "created_at" WHERE "state" = 'deleting';--> statement-breakpoint
CREATE INDEX "backup_runs_started_idx" ON "backup_runs" USING btree ("started_at");--> statement-breakpoint
ALTER TABLE "feed_versions" ADD CONSTRAINT "feed_versions_deleting_at" CHECK (("feed_versions"."state" = 'deleting') = ("feed_versions"."deleting_at" IS NOT NULL));