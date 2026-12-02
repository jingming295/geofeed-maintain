CREATE TABLE "identity_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_user_id" uuid,
	"target_user_id" uuid,
	"action" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identity_audit_action" CHECK ("identity_audit_events"."action" <> '')
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"purpose" text NOT NULL,
	"auth_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"password_verified_at" timestamp with time zone,
	"mfa_verified_at" timestamp with time zone,
	CONSTRAINT "sessions_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "sessions_purpose" CHECK ("sessions"."purpose" IN ('email_pending', 'password_verified', 'full')),
	CONSTRAINT "sessions_auth_version" CHECK ("sessions"."auth_version" > 0),
	CONSTRAINT "sessions_expiry" CHECK ("sessions"."expires_at" > "sessions"."created_at"),
	CONSTRAINT "sessions_evidence" CHECK (("sessions"."purpose" = 'email_pending' AND "sessions"."password_verified_at" IS NULL AND "sessions"."mfa_verified_at" IS NULL) OR ("sessions"."purpose" = 'password_verified' AND "sessions"."password_verified_at" IS NOT NULL AND "sessions"."mfa_verified_at" IS NULL) OR ("sessions"."purpose" = 'full' AND "sessions"."password_verified_at" IS NOT NULL AND "sessions"."mfa_verified_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "identity_audit_events" ADD CONSTRAINT "identity_audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_audit_events" ADD CONSTRAINT "identity_audit_events_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_audit_target_idx" ON "identity_audit_events" USING btree ("target_user_id","created_at");--> statement-breakpoint
CREATE INDEX "sessions_user_current_idx" ON "sessions" USING btree ("user_id","revoked_at","expires_at");