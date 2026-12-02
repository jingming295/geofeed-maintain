CREATE TABLE "retired_as_numbers" (
	"as_number" bigint PRIMARY KEY NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_by_user_id" uuid NOT NULL,
	CONSTRAINT "retired_as_numbers_range" CHECK ("retired_as_numbers"."as_number" BETWEEN 1 AND 4294967295)
);
--> statement-breakpoint
ALTER TABLE "retired_as_numbers" ADD CONSTRAINT "retired_as_numbers_retired_by_user_id_users_id_fk" FOREIGN KEY ("retired_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;

-- One row per AS number an owner hard-deleted while no other account held it. The
-- digit address reads this table before the alias and before "has PostgreSQL seen
-- this number", so a retired number keeps answering the legacy 404 instead of
-- falling back to the pre-migration file. No data changes: existing records are
-- untouched and no number is retired retroactively.