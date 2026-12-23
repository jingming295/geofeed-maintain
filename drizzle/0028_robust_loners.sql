-- A user erases their own account (ticket 10). One new purpose for a two-step
-- challenge, `delete`: the proof that erases the account, never good for
-- another action, and no other action's proof is good for it. The constraint is
-- replaced rather than dropped and left open; every existing row holds one of
-- the others, which are all still allowed.
--
-- Five indexes for the foreign keys the erase makes the database check, once
-- per deleted row: the prefixes that use a city, the prefixes that use a
-- zipcode, the zipcodes of a city, a session's challenges, and what an account
-- did. Without the first three, erasing an account with 4,000 cities and 4,000
-- zipcodes took about half a minute; with them it takes under a second. Those
-- three hold only the rows that name a city or zipcode, and they start with the
-- account, so stale statistics cannot make another index look better.
--
-- No row and no column changes. Building the indexes and adding the check read
-- the tables, all in one transaction (so without CONCURRENTLY), and sign-ins
-- and location saves wait until it ends: about 0.1 s with 100,000 prefixes.
-- The build before this one never writes `delete` and runs unchanged on this
-- schema. Migrate before deploying: the new code writes the purpose.
ALTER TABLE "mfa_challenges" DROP CONSTRAINT "mfa_challenges_purpose";--> statement-breakpoint
CREATE INDEX "identity_audit_actor_idx" ON "identity_audit_events" USING btree ("actor_user_id","created_at");--> statement-breakpoint
CREATE INDEX "mfa_challenges_session_id_idx" ON "mfa_challenges" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "prefixes_owner_city_idx" ON "prefixes" USING btree ("user_id","city_id") WHERE "prefixes"."city_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "prefixes_owner_zipcode_idx" ON "prefixes" USING btree ("user_id","zipcode_id") WHERE "prefixes"."zipcode_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "zipcodes_owner_city_idx" ON "zipcodes" USING btree ("user_id","city_id") WHERE "zipcodes"."city_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_purpose" CHECK ("mfa_challenges"."purpose" IN ('setup','login','recovery','regenerate','reset','replace','replace_finish','delete'));