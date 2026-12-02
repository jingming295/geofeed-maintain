CREATE TABLE "feed_pointers" (
	"user_asn_id" uuid PRIMARY KEY NOT NULL,
	"version_id" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feed_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_asn_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"state" text DEFAULT 'staged' NOT NULL,
	"content_sha256" text NOT NULL,
	"byte_size" integer NOT NULL,
	"line_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feed_versions_asn_version_unique" UNIQUE("user_asn_id","version"),
	CONSTRAINT "feed_versions_asn_id_unique" UNIQUE("user_asn_id","id"),
	CONSTRAINT "feed_versions_state" CHECK ("feed_versions"."state" IN ('staged', 'successful', 'deleting')),
	CONSTRAINT "feed_versions_version" CHECK ("feed_versions"."version" > 0),
	CONSTRAINT "feed_versions_content_sha256" CHECK ("feed_versions"."content_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "feed_versions_size" CHECK ("feed_versions"."byte_size" >= 0 AND "feed_versions"."line_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "feed_pointers" ADD CONSTRAINT "feed_pointers_user_asn_id_user_asns_id_fk" FOREIGN KEY ("user_asn_id") REFERENCES "public"."user_asns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_pointers" ADD CONSTRAINT "feed_pointers_version_fk" FOREIGN KEY ("user_asn_id","version_id") REFERENCES "public"."feed_versions"("user_asn_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_versions" ADD CONSTRAINT "feed_versions_user_asn_id_user_asns_id_fk" FOREIGN KEY ("user_asn_id") REFERENCES "public"."user_asns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feed_versions_asn_created_idx" ON "feed_versions" USING btree ("user_asn_id","created_at","id");