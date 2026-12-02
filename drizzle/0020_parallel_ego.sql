-- Session list (epic 9, story 3): a password sign-in records a coarse
-- "Browser · OS" label for its session, and the rotation into the full session
-- carries it over, so the account page can tell one signed-in browser from
-- another. Only the label is stored, never the raw User-Agent or an IP address;
-- the CHECK bounds it to 64 characters. No data changes: existing sessions keep
-- a null label and show "Unknown device". Adding a nullable column without a
-- default is metadata-only, and the CHECK's scan finds only nulls. Migrate
-- before deploying: the new code writes the column.
ALTER TABLE "sessions" ADD COLUMN "device_label" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_label" CHECK ("sessions"."device_label" IS NULL OR char_length("sessions"."device_label") BETWEEN 1 AND 64);
