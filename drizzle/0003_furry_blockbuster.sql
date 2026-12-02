CREATE TABLE "mfa_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"purpose" text NOT NULL,
	"auth_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "mfa_challenges_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "mfa_challenges_digest" CHECK ("mfa_challenges"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mfa_challenges_purpose" CHECK ("mfa_challenges"."purpose" IN ('setup','login','recovery','regenerate','reset')),
	CONSTRAINT "mfa_challenges_version" CHECK ("mfa_challenges"."auth_version" > 0),
	CONSTRAINT "mfa_challenges_expiry" CHECK ("mfa_challenges"."expires_at" > "mfa_challenges"."created_at")
);
--> statement-breakpoint
CREATE TABLE "mfa_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"ciphertext" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_verified_time_step" bigint,
	"recovery_set_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mfa_credentials_user_unique" UNIQUE("user_id"),
	CONSTRAINT "mfa_credentials_owner_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "mfa_credentials_material" CHECK ("mfa_credentials"."key_id" ~ '^[a-zA-Z0-9_-]{1,40}$' AND "mfa_credentials"."ciphertext" <> ''),
	CONSTRAINT "mfa_credentials_step" CHECK ("mfa_credentials"."last_verified_time_step" IS NULL OR "mfa_credentials"."last_verified_time_step" >= 0),
	CONSTRAINT "mfa_credentials_enabled" CHECK (NOT "mfa_credentials"."enabled" OR "mfa_credentials"."last_verified_time_step" IS NOT NULL),
	CONSTRAINT "mfa_credentials_set" CHECK ("mfa_credentials"."recovery_set_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "mfa_recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"set_version" integer NOT NULL,
	"code_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "mfa_recovery_digest_unique" UNIQUE("code_digest"),
	CONSTRAINT "mfa_recovery_digest" CHECK ("mfa_recovery_codes"."code_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mfa_recovery_version" CHECK ("mfa_recovery_codes"."set_version" > 0)
);
--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_factor_owner_fk" FOREIGN KEY ("user_id","credential_id") REFERENCES "public"."mfa_credentials"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_credentials" ADD CONSTRAINT "mfa_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_factor_owner_fk" FOREIGN KEY ("user_id","credential_id") REFERENCES "public"."mfa_credentials"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mfa_challenges_session_idx" ON "mfa_challenges" USING btree ("user_id","session_id","consumed_at");--> statement-breakpoint
CREATE INDEX "mfa_challenges_expiry_idx" ON "mfa_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mfa_recovery_current_idx" ON "mfa_recovery_codes" USING btree ("user_id","set_version","consumed_at");