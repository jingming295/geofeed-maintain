# ADR: Administrator MFA reset uses a dedicated store method, not `authorizedWrite`

## Status

Accepted (2026-10-25)

## Context

Story 2.4 adds an administrator MFA reset: one transaction deletes the target's TOTP credentials, passkey/challenge/recovery material, bumps `users.auth_version`, revokes every session, clears pending tokens and queued mail, queues a notice and writes one audit row. The obvious home is the store's `authorizedWrite(token, { targetUserId, administrative: true, audit }, callback)`, which would give the capability re-check, the audit row and the atomic transaction for free.

## Decision

Implement it as `PostgresIdentityStore.resetAccountMfa(token, targetUserId, detail, notify)` — one `transaction()`, both users rows locked through `locked()`, `admin` re-asserted from the locked actor row, self-target refused, mutations and audit inside that transaction — mirroring `changeAccountSecurity` rather than `authorizedWrite`.

## Why

`authorized()` locks the actor and target, runs the callback, then locks both again and throws `unauthenticated` when `current.target.authVersion !== actor.target.authVersion` (`src/infra/db/identity-store.ts:330`). Bumping that version is the whole point of a reset, so every reset would fail after its writes had already been made. `changeAccountSecurity` (disable / soft-delete / revoke-all) already performs this same mutation class the same way, so the new method follows an established shape instead of weakening the generic wrapper — a guard that exists to catch concurrent credential changes must not learn an exception for the one operation that changes credentials deliberately. The decision is recorded in `plan-2-4-mfa-reset.md` under Design Notes and implemented in commit `7f1df27`.

The cost is that the method accepts a `notify` callback running on the store's transaction handle, which is typed as `IdentityTransaction = Pick<PoolClient, "query">`; the adapter uses it only to enqueue the notice so the mail commits or rolls back with the reset.
