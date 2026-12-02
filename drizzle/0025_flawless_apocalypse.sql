ALTER TABLE "feed_jobs" DROP CONSTRAINT "feed_jobs_failure_code";--> statement-breakpoint
CREATE INDEX "feed_jobs_deadline_active_idx" ON "feed_jobs" USING btree ("deadline_at") WHERE "feed_jobs"."state" IN ('queued', 'running');--> statement-breakpoint
ALTER TABLE "feed_jobs" ADD CONSTRAINT "feed_jobs_failure_code" CHECK ("feed_jobs"."failure_code" IS NULL OR "feed_jobs"."failure_code" IN ('upstream_unavailable', 'deadline_exceeded', 'generation_failed', 'stale'));
--> statement-breakpoint

-- Two additions, nothing changes in the rows. `stale` is a new terminal
-- reason: the finish was refused because the record or an account changed
-- while the job ran, which is not a generation fault, and publishing again
-- works. The constraint is replaced rather than dropped and left open, so a
-- row can still only carry one of the four codes; existing rows hold one of
-- the first three, all still allowed. The build before this one never writes
-- `stale` and reads an unknown code as "Publishing stopped".
--
-- The partial index serves the worker's sweep and claim (which now takes the
-- job with the latest deadline first): both compare `deadline_at` of the
-- queued and running jobs only, against `statement_timestamp()` so the
-- comparison is an index condition. The expiries in enqueue and read find
-- their rows by record and job id, not through this index. It is built without
-- CONCURRENTLY: the migration runs in one transaction, and the queue holds a
-- handful of rows at most.
