CREATE TABLE "prefix_sync_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_asn_id" uuid NOT NULL,
	"record_revision" integer NOT NULL,
	"input_digest" text NOT NULL,
	"affected_prefix_ids" uuid[] NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "prefix_sync_candidates_state" CHECK ("prefix_sync_candidates"."state" IN ('pending', 'confirmed', 'cancelled')),
	CONSTRAINT "prefix_sync_candidates_record_revision" CHECK ("prefix_sync_candidates"."record_revision" > 0),
	CONSTRAINT "prefix_sync_candidates_input_digest" CHECK ("prefix_sync_candidates"."input_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "prefix_sync_candidates_finished" CHECK (("prefix_sync_candidates"."state" = 'pending') = ("prefix_sync_candidates"."finished_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "prefix_sync_candidates" ADD CONSTRAINT "prefix_sync_candidates_user_asn_id_user_asns_id_fk" FOREIGN KEY ("user_asn_id") REFERENCES "public"."user_asns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "prefix_sync_candidates_pending_unique" ON "prefix_sync_candidates" USING btree ("user_asn_id") WHERE "prefix_sync_candidates"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "prefix_sync_candidates_asn_created_idx" ON "prefix_sync_candidates" USING btree ("user_asn_id","created_at","id");