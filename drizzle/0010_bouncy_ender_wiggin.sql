CREATE TABLE "feed_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_asn_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"requester_auth_version" integer NOT NULL,
	"owner_auth_version" integer NOT NULL,
	"record_revision" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"failure_code" text,
	"version_id" uuid,
	CONSTRAINT "feed_jobs_idempotency_unique" UNIQUE("user_asn_id","idempotency_key"),
	CONSTRAINT "feed_jobs_state" CHECK ("feed_jobs"."state" IN ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "feed_jobs_idempotency_key" CHECK ("feed_jobs"."idempotency_key" ~ '^[0-9A-Za-z_-]{16,64}$'),
	CONSTRAINT "feed_jobs_deadline" CHECK ("feed_jobs"."deadline_at" > "feed_jobs"."received_at"),
	CONSTRAINT "feed_jobs_lease" CHECK (("feed_jobs"."state" = 'running') = ("feed_jobs"."lease_until" IS NOT NULL)),
	CONSTRAINT "feed_jobs_failure_code" CHECK ("feed_jobs"."failure_code" IS NULL OR "feed_jobs"."failure_code" IN ('deadline_exceeded', 'generation_failed')),
	CONSTRAINT "feed_jobs_failure" CHECK (("feed_jobs"."state" = 'failed') = ("feed_jobs"."failure_code" IS NOT NULL)),
	CONSTRAINT "feed_jobs_finished" CHECK (("feed_jobs"."state" IN ('succeeded', 'failed')) = ("feed_jobs"."finished_at" IS NOT NULL)),
	CONSTRAINT "feed_jobs_attempts" CHECK ("feed_jobs"."attempts" >= 0),
	CONSTRAINT "feed_jobs_requester_auth_version" CHECK ("feed_jobs"."requester_auth_version" > 0 AND "feed_jobs"."owner_auth_version" > 0 AND "feed_jobs"."record_revision" > 0),
	CONSTRAINT "feed_jobs_version" CHECK (("feed_jobs"."state" = 'succeeded') = ("feed_jobs"."version_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "feed_jobs" ADD CONSTRAINT "feed_jobs_user_asn_id_user_asns_id_fk" FOREIGN KEY ("user_asn_id") REFERENCES "public"."user_asns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_jobs" ADD CONSTRAINT "feed_jobs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_jobs" ADD CONSTRAINT "feed_jobs_version_fk" FOREIGN KEY ("user_asn_id","version_id") REFERENCES "public"."feed_versions"("user_asn_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "feed_jobs_active_unique" ON "feed_jobs" USING btree ("user_asn_id") WHERE "feed_jobs"."state" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "feed_jobs_pending_idx" ON "feed_jobs" USING btree ("state","received_at");--> statement-breakpoint
CREATE INDEX "feed_jobs_requester_key_idx" ON "feed_jobs" USING btree ("requested_by","idempotency_key");--> statement-breakpoint
CREATE INDEX "feed_jobs_asn_received_idx" ON "feed_jobs" USING btree ("user_asn_id","received_at");