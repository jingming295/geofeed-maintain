# ADR: Passkey replace runs in two stages and registers under the same user handle

## Status

Accepted (2026-11-13)

## Context

Story 9.2 lets a passkey account replace its passkey on `/account`. The account holds exactly one passkey: epic 9 rules out multiple passkeys. The proof is the current password plus an assertion from the stored passkey. Within 10 minutes of a recovery-code sign-in, the session's one-use recovery evidence replaces the assertion.

## Decision

Replace is two requests, each with its own challenge.

`POST /api/identity/passkey/replace` checks the proof and answers with registration options. That answer is a `replace_finish` stage, which lives 5 minutes.

`POST /api/identity/passkey/replace-finish` verifies the new credential and swaps it in. The swap happens in one transaction, which also retires every live `replace_finish` stage of the user.

The registration options match first-time setup: the same user handle and no `excludeCredentials`. Recovery codes, sessions and `auth_version` are untouched.

## Why

From the 9.2 plan's Design Notes (`story-passkey-plan.md`), commit `1282c9e`:

- **Two stages.** The device creates the new passkey only after the server has accepted the proof.
- **The same user handle.** A device can then replace its own passkey.

The accepted cost: under WebAuthn, the device overwrites its old credential for that RP and user handle. A failed final save can therefore leave that device without a working passkey while the server still holds the old one. This is mitigated in three ways:

- the stage stays usable for 5 minutes through "Create new passkey";
- a recovery-code sign-in followed by a new replace recovers the account;
- the risk is documented in `docs/identity-passkey.md`.

Retiring all of the user's stages at the swap comes from the 9.2 review. A stage from another session could otherwise replace the new passkey later.
