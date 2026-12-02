-- Passkey replace (epic 9, story 2): a `replace` challenge proves the stored
-- passkey, and a `replace_finish` challenge is the registration stage issued
-- only after that proof succeeded. The constraint is replaced rather than
-- dropped and left open, so a challenge can still only carry a known purpose.
-- No data changes: every existing row holds one of the five older purposes.
ALTER TABLE "mfa_challenges" DROP CONSTRAINT "mfa_challenges_purpose";--> statement-breakpoint
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_purpose" CHECK ("mfa_challenges"."purpose" IN ('setup','login','recovery','regenerate','reset','replace','replace_finish'));
