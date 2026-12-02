CREATE TABLE "cities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"country_code" text NOT NULL,
	"subdivision_code" text,
	"subdivision_key" text GENERATED ALWAYS AS (coalesce(subdivision_code, '')) STORED,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cities_location_key" UNIQUE("user_id","id","country_code","subdivision_key"),
	CONSTRAINT "cities_non_nil_id" CHECK ("cities"."id" <> '00000000-0000-0000-0000-000000000000'::uuid)
);
--> statement-breakpoint
CREATE TABLE "countries" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "countries_code" CHECK ("countries"."code" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "prefixes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"user_asn_id" uuid NOT NULL,
	"canonical_cidr" "cidr" NOT NULL,
	"route_active" boolean DEFAULT true NOT NULL,
	"last_seen_at" timestamp with time zone,
	"country_code" text,
	"subdivision_code" text,
	"subdivision_key" text GENERATED ALWAYS AS (coalesce(subdivision_code, '')) STORED,
	"city_id" uuid,
	"city_key" uuid GENERATED ALWAYS AS (coalesce(city_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
	"zipcode_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prefixes_asn_cidr_unique" UNIQUE("user_asn_id","canonical_cidr"),
	CONSTRAINT "prefixes_location_country" CHECK ("prefixes"."country_code" IS NOT NULL OR ("prefixes"."subdivision_code" IS NULL AND "prefixes"."city_id" IS NULL AND "prefixes"."zipcode_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "subdivisions" (
	"country_code" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "subdivisions_country_code_code_pk" PRIMARY KEY("country_code","code"),
	CONSTRAINT "subdivisions_code" CHECK ("subdivisions"."code" <> '' AND "subdivisions"."code" = btrim("subdivisions"."code"))
);
--> statement-breakpoint
CREATE TABLE "user_asns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"as_number" bigint NOT NULL,
	"public_id" text DEFAULT 'f_' || gen_random_uuid()::text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"moderation_block" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "user_asns_owner_asn_unique" UNIQUE("user_id","as_number"),
	CONSTRAINT "user_asns_owner_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "user_asns_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "user_asns_range" CHECK ("user_asns"."as_number" BETWEEN 1 AND 4294967295),
	CONSTRAINT "user_asns_public_id" CHECK ("user_asns"."public_id" ~ '^f_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
	CONSTRAINT "user_asns_revision" CHECK ("user_asns"."revision" > 0),
	CONSTRAINT "user_asns_status" CHECK ("user_asns"."status" IN ('active', 'inactive'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"credential_scheme" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"email_verified_at" timestamp with time zone,
	"verification_source" text,
	"auth_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_email_normalized" CHECK ("users"."email" = lower(btrim("users"."email")) AND "users"."email" <> ''),
	CONSTRAINT "users_password_present" CHECK ("users"."password_hash" <> ''),
	CONSTRAINT "users_credential_scheme" CHECK ("users"."credential_scheme" IN ('argon2id', 'legacy_double_sha256', 'argon2id_sha256')),
	CONSTRAINT "users_status" CHECK ("users"."status" IN ('pending', 'active', 'disabled')),
	CONSTRAINT "users_role" CHECK ("users"."role" IN ('user', 'platform_admin')),
	CONSTRAINT "users_verification" CHECK (("users"."email_verified_at" IS NULL AND "users"."verification_source" IS NULL) OR ("users"."email_verified_at" IS NOT NULL AND "users"."verification_source" IS NOT NULL AND "users"."verification_source" IN ('email', 'migration'))),
	CONSTRAINT "users_auth_version" CHECK ("users"."auth_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "zipcodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"country_code" text NOT NULL,
	"subdivision_code" text,
	"subdivision_key" text GENERATED ALWAYS AS (coalesce(subdivision_code, '')) STORED,
	"city_id" uuid,
	"city_key" uuid GENERATED ALWAYS AS (coalesce(city_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
	"code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zipcodes_location_key" UNIQUE("user_id","id","country_code","subdivision_key","city_key")
);
--> statement-breakpoint
ALTER TABLE "cities" ADD CONSTRAINT "cities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cities" ADD CONSTRAINT "cities_country_code_countries_code_fk" FOREIGN KEY ("country_code") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cities" ADD CONSTRAINT "cities_subdivision_fk" FOREIGN KEY ("country_code","subdivision_code") REFERENCES "public"."subdivisions"("country_code","code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prefixes" ADD CONSTRAINT "prefixes_country_code_countries_code_fk" FOREIGN KEY ("country_code") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prefixes" ADD CONSTRAINT "prefixes_owner_asn_fk" FOREIGN KEY ("user_id","user_asn_id") REFERENCES "public"."user_asns"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prefixes" ADD CONSTRAINT "prefixes_subdivision_fk" FOREIGN KEY ("country_code","subdivision_code") REFERENCES "public"."subdivisions"("country_code","code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prefixes" ADD CONSTRAINT "prefixes_city_fk" FOREIGN KEY ("user_id","city_id","country_code","subdivision_key") REFERENCES "public"."cities"("user_id","id","country_code","subdivision_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prefixes" ADD CONSTRAINT "prefixes_zipcode_fk" FOREIGN KEY ("user_id","zipcode_id","country_code","subdivision_key","city_key") REFERENCES "public"."zipcodes"("user_id","id","country_code","subdivision_key","city_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subdivisions" ADD CONSTRAINT "subdivisions_country_code_countries_code_fk" FOREIGN KEY ("country_code") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_asns" ADD CONSTRAINT "user_asns_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zipcodes" ADD CONSTRAINT "zipcodes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zipcodes" ADD CONSTRAINT "zipcodes_country_code_countries_code_fk" FOREIGN KEY ("country_code") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zipcodes" ADD CONSTRAINT "zipcodes_subdivision_fk" FOREIGN KEY ("country_code","subdivision_code") REFERENCES "public"."subdivisions"("country_code","code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zipcodes" ADD CONSTRAINT "zipcodes_city_fk" FOREIGN KEY ("user_id","city_id","country_code","subdivision_key") REFERENCES "public"."cities"("user_id","id","country_code","subdivision_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cities_owner_idx" ON "cities" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "prefixes_owner_page_idx" ON "prefixes" USING btree ("user_id","user_asn_id","id");--> statement-breakpoint
CREATE INDEX "prefixes_route_idx" ON "prefixes" USING btree ("user_asn_id","route_active","id");--> statement-breakpoint
CREATE INDEX "user_asns_owner_page_idx" ON "user_asns" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "zipcodes_owner_idx" ON "zipcodes" USING btree ("user_id","id");