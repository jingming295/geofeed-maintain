# ADR: Changing the password rotates this browser's session token in place

## Status

Accepted (2026-11-14)

## Context

Story 9.4 lets a signed-in user change their password on `/account`. Like the email reset, the change must bump `users.auth_version` and sign out every other session (epic 9 R4; ARCHITECTURE-SPINE AD-4). Unlike the email reset, this browser must stay signed in. Two ways were available:
- issue a new session row, through `insert()`;
- keep the caller's row and give it a new token.

## Decision

`PostgresIdentityStore.changePassword(token, write)` runs everything in one transaction, in this order:
1. lock the users row, then the sessions rows;
2. write the new hash;
3. bump `auth_version`;
4. run `revokeSessionsExcept`;
5. run `UPDATE sessions SET token_digest, auth_version` on the caller's own row;
6. audit `password_change`.

The row keeps its id, sign-in time, device label, expiry and factor evidence. The old token dies because its digest is gone.

The method does not go through `authorizedWrite`: that method's second read refuses the version bump.

## Why

From the 9.4 plan's Design Notes (`story-untitled-4-plan.md`), commit `a263eed`:
- **The Sessions card keeps showing the real sign-in time.** A new row would reset "since".
- **The lifetime is not extended.** A new row would get a new expiry.
- **The change stays clear of `insert()`.** Its recency check refuses an old `mfa_verified_at`, so a new row would make a password change ask for the second factor again. On 2026-11-13 the user decided that a password change asks for no second factor.

Two guards keep the in-place swap safe:
- the version bump is `WHERE auth_version = <expected>`;
- the swap is `WHERE revoked_at IS NULL`.

A miss on either is a 401.

The trade-off: anything keyed on the session id survives a password change. Examples are this session's open MFA challenges and a passkey-replace stage. Each such consumer must also match `auth_version`. Today `mfa_challenges` does, and the retrospective's F5 asks for a test that proves it.
