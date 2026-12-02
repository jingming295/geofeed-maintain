CREATE TABLE "prefix_overviews" (
	"prefix" text PRIMARY KEY NOT NULL,
	"origin_asn" text,
	"related_prefixes" text[] NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
