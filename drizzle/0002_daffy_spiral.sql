CREATE TABLE "identity_rate_counters" (
	"bucket" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "identity_rate_attempts" CHECK ("identity_rate_counters"."attempts" > 0)
);
--> statement-breakpoint
CREATE TABLE "identity_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"token_digest" text NOT NULL,
	"auth_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "identity_tokens_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "identity_tokens_digest" CHECK ("identity_tokens"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "identity_tokens_purpose" CHECK ("identity_tokens"."purpose" IN ('verify_email', 'reset_password')),
	CONSTRAINT "identity_tokens_version" CHECK ("identity_tokens"."auth_version" > 0),
	CONSTRAINT "identity_tokens_expiry" CHECK ("identity_tokens"."expires_at" > "identity_tokens"."created_at")
);
--> statement-breakpoint
CREATE TABLE "mail_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"ciphertext" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"fence" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"failure_code" text,
	CONSTRAINT "mail_outbox_token_unique" UNIQUE("token_id"),
	CONSTRAINT "mail_outbox_state" CHECK ("mail_outbox"."state" IN ('queued','running','succeeded','failed','cancelled','expired')),
	CONSTRAINT "mail_outbox_attempts" CHECK ("mail_outbox"."attempts" BETWEEN 0 AND 5 AND "mail_outbox"."fence" >= 0),
	CONSTRAINT "mail_outbox_payload" CHECK (("mail_outbox"."state" IN ('queued','running') AND "mail_outbox"."ciphertext" IS NOT NULL AND "mail_outbox"."finished_at" IS NULL) OR ("mail_outbox"."state" IN ('succeeded','failed','cancelled','expired') AND "mail_outbox"."ciphertext" IS NULL AND "mail_outbox"."finished_at" IS NOT NULL)),
	CONSTRAINT "mail_outbox_lease" CHECK (("mail_outbox"."state" = 'running') = ("mail_outbox"."lease_until" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "identity_tokens" ADD CONSTRAINT "identity_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_outbox" ADD CONSTRAINT "mail_outbox_token_id_identity_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."identity_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_rate_expiry_idx" ON "identity_rate_counters" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "identity_tokens_user_idx" ON "identity_tokens" USING btree ("user_id","purpose","consumed_at");--> statement-breakpoint
CREATE INDEX "mail_outbox_ready_idx" ON "mail_outbox" USING btree ("state","available_at","lease_until");--> statement-breakpoint
CREATE INDEX "mail_outbox_expiry_idx" ON "mail_outbox" USING btree ("expires_at");