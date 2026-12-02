ALTER TABLE "feed_jobs" DROP CONSTRAINT "feed_jobs_failure_code";--> statement-breakpoint
ALTER TABLE "feed_jobs" ADD CONSTRAINT "feed_jobs_failure_code" CHECK ("feed_jobs"."failure_code" IS NULL OR "feed_jobs"."failure_code" IN ('upstream_unavailable', 'deadline_exceeded', 'generation_failed'));
--> statement-breakpoint

-- `upstream_unavailable` is the new terminal reason: the registry could not be
-- read at all (unreachable, refused, or its own per-request timeout elapsed),
-- which is a different fault from a generation that failed on its own. The
-- constraint is replaced rather than dropped and left open, so a row can still
-- only carry one of the three codes. No data changes: existing rows already hold
-- `deadline_exceeded` or `generation_failed`, both still allowed.
