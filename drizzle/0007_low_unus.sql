CREATE TABLE "bootstrap_state" (
	"name" text PRIMARY KEY NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bootstrap_state_name" CHECK ("bootstrap_state"."name" <> '' AND "bootstrap_state"."name" = btrim("bootstrap_state"."name"))
);
