ALTER TABLE "feed_versions" ADD COLUMN "input_revision" integer;--> statement-breakpoint
ALTER TABLE "user_asns" ADD COLUMN "input_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- Backfill: until now every revision bump counted as input, so the record's
-- revision is its input revision, and a version's input is the revision its
-- producing job was based on. Imported versions have no job and stay null.
UPDATE "user_asns" SET "input_revision" = "revision";--> statement-breakpoint
UPDATE "feed_versions" fv SET "input_revision" = fj."record_revision"
  FROM "feed_jobs" fj
 WHERE fj."user_asn_id" = fv."user_asn_id" AND fj."version_id" = fv."id"
   AND fj."state" = 'succeeded';
