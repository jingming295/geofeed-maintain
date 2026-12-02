CREATE TABLE "mfa_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"recovery_set_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "mfa_accounts_user_unique" UNIQUE("user_id"),
	CONSTRAINT "mfa_accounts_owner_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "mfa_accounts_set" CHECK ("mfa_accounts"."recovery_set_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "passkey_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint NOT NULL,
	"backup_eligible" boolean NOT NULL,
	"backed_up" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "passkey_credentials_user_unique" UNIQUE("user_id"),
	CONSTRAINT "passkey_id" CHECK ("passkey_credentials"."id" ~ '^[A-Za-z0-9_-]+$'),
	CONSTRAINT "passkey_counter" CHECK ("passkey_credentials"."counter" BETWEEN 0 AND 4294967295),
	CONSTRAINT "passkey_backup" CHECK (NOT "passkey_credentials"."backed_up" OR "passkey_credentials"."backup_eligible")
);
--> statement-breakpoint
-- Preserve ciphertext and every recovery digest, including pending setup material.
INSERT INTO "mfa_accounts" (id,user_id,enabled,recovery_set_version)
SELECT id,user_id,enabled,recovery_set_version FROM "mfa_credentials";
--> statement-breakpoint
ALTER TABLE "mfa_challenges" DROP CONSTRAINT "mfa_challenges_factor_owner_fk";
--> statement-breakpoint
ALTER TABLE "mfa_recovery_codes" DROP CONSTRAINT "mfa_recovery_factor_owner_fk";
--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD COLUMN "factor_kind" text DEFAULT 'totp' NOT NULL;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD COLUMN "webauthn_challenge" text;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD COLUMN "rp_id" text;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "mfa_accounts" ADD CONSTRAINT "mfa_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey_credentials" ADD CONSTRAINT "passkey_account_owner_fk" FOREIGN KEY ("user_id","account_id") REFERENCES "public"."mfa_accounts"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_factor_owner_fk" FOREIGN KEY ("user_id","credential_id") REFERENCES "public"."mfa_accounts"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_factor_owner_fk" FOREIGN KEY ("user_id","credential_id") REFERENCES "public"."mfa_accounts"("user_id","id") ON DELETE cascade ON UPDATE no action;