# ADR: Two-step begin spends its own rate budget, not the guessing budget

## Status

Accepted (2026-11-15)

## Context

Every two-step request used to spend the shared `mfa` bucket: 10 per account and source, and 20 per account, in a fixed 15-minute window. That included `begin`, which only opens a challenge. Every account-page action and every sign-in second step therefore cost two tries.

The owner's live test of epic 9 used the budget up in ordinary use: Regenerate, a cancelled Regenerate, two passkey sign-ins in a second browser, then Replace. The counter reached `mfa:pair` 12/10, and Replace answered 429 although no attempt had been refused.

## Decision

`PostgresMfa.begin` throttles with a separate `mfa_begin` bucket: 120 per account and 60 per account and source, the same sizes as `mfa_discovery`. Only requests that carry evidence spend `mfa`. Those are setup, the sign-in second step, recovery, regenerate, reset, and passkey `replace` and `replace-finish`.

`begin` gets its own bucket rather than sharing `mfa_discovery`, so that exhausting the discovery budget still cannot block a sign-in. The existing test "discovery has a bounded budget independent of MFA guessing" guards that property.

## Why

The owner chose this option on 2026-11-15, over raising the `mfa` limits. `begin` checks no secret, so it gives a guesser nothing to spend. The guessing limit on evidence stays exactly as strict as before.

The change is commit `f475817`. Its tests are in `tests/postgres/passkey-replace.test.ts` and `tests/postgres/mfa.test.ts`:
- 60 begins leave the `mfa` counters untouched, and the 61st is refused;
- a replace proof still runs after that;
- completions keep the 10-try limit.

## Known side effect

For an account that has not finished enrolling, `begin("authenticate")` restarts setup: it deletes and recreates the pending material. That restart now also falls under the larger bucket. It needs a restricted session, which means the attacker already knows the password, and it only touches that account's own unfinished setup.

The epic 9 retrospective leaves this as an open question: should setup restarts return to the `mfa` bucket?
