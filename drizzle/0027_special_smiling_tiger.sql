-- Email settings (ticket 9): the SMTP gateway the site sends its email through,
-- saved by a platform admin on /admin/settings, at most one row. The table
-- starts empty: until somebody fills it in, the mail worker waits and uses no
-- queued mail's try. The password is ciphertext under a mail key, bound to the
-- lower-case `host` it was saved for.
--
-- A third way for an address to count as verified, 'bootstrap': the first
-- administrator is created verified, because no mail can go out before they
-- have signed in and filled the settings in. The constraint is replaced rather
-- than dropped and left open; every existing row holds one of the first two,
-- which are still allowed.
--
-- No existing row is read or written. The build before this one never looks at
-- the table and reads `email_verified_at`, never the source, so it keeps
-- signing people in and keeps sending mail from its own environment. Migrate
-- before deploying: the new code reads and writes the table.
CREATE TABLE "email_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"mode" text NOT NULL,
	"username" text NOT NULL,
	"password_key_id" text NOT NULL,
	"password_ciphertext" text NOT NULL,
	"from_address" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_by" uuid NOT NULL,
	CONSTRAINT "email_settings_key" CHECK ("email_settings"."key" = 'global'),
	CONSTRAINT "email_settings_host" CHECK ("email_settings"."host" <> '' AND "email_settings"."host" = lower(btrim("email_settings"."host"))),
	CONSTRAINT "email_settings_mode" CHECK ("email_settings"."mode" IN ('tls', 'starttls')),
	CONSTRAINT "email_settings_port" CHECK ("email_settings"."port" BETWEEN 1 AND 65535),
	CONSTRAINT "email_settings_pairing" CHECK (NOT ("email_settings"."mode" = 'tls' AND "email_settings"."port" = 587) AND NOT ("email_settings"."mode" = 'starttls' AND "email_settings"."port" = 465)),
	CONSTRAINT "email_settings_text" CHECK ("email_settings"."username" <> '' AND "email_settings"."from_address" <> ''),
	CONSTRAINT "email_settings_password" CHECK ("email_settings"."password_key_id" ~ '^[a-zA-Z0-9_-]{1,40}$' AND "email_settings"."password_ciphertext" <> '')
);
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_verification";--> statement-breakpoint
ALTER TABLE "email_settings" ADD CONSTRAINT "email_settings_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_verification" CHECK (("users"."email_verified_at" IS NULL AND "users"."verification_source" IS NULL) OR ("users"."email_verified_at" IS NOT NULL AND "users"."verification_source" IS NOT NULL AND "users"."verification_source" IN ('email', 'migration', 'bootstrap')));