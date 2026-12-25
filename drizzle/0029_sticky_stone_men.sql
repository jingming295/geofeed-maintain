-- The public pages' switch (epic 11, ticket 1): whether the landing page is open
-- to everyone, set by a platform admin on /admin/settings, at most one row. The
-- table starts empty, and no row is off: every URL answers as it did before
-- until an admin turns the pages on. Who switched it and when is in the audit
-- rows, not here.
--
-- No existing row is read or written. The build before this one never looks at
-- the table and runs unchanged on this schema, and the switch keeps its place
-- while that build is back. Migrate before deploying: the new code reads and
-- writes the table.
CREATE TABLE "public_pages_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "public_pages_settings_key" CHECK ("public_pages_settings"."key" = 'global')
);
