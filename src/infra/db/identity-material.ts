import type { IdentityTransaction } from "../../modules/identity/ports/store";

/**
 * Clears every artefact the account could use to prove a second factor and
 * every one an earlier request left behind: factors and their accounts (which
 * cascade to passkeys, challenges and recovery codes), live sessions, identity
 * tokens and queued mail. The self-service reset and the administrator reset
 * both run exactly these statements, so neither path can drift from the other
 * or leave one of them standing.
 *
 * The caller owns the transaction and advances `auth_version` itself: each path
 * needs its own `RETURNING`, and the version bump is what the surrounding
 * checks read back.
 */
export async function clearIdentityMaterial(
  tx: IdentityTransaction,
  userId: string,
): Promise<void> {
  await tx.query("DELETE FROM mfa_credentials WHERE user_id = $1", [userId]);
  // Cascades to passkey_credentials, mfa_challenges and mfa_recovery_codes,
  // which all reference this row by (user_id, account id).
  await tx.query("DELETE FROM mfa_accounts WHERE user_id = $1", [userId]);
  await tx.query(
    "UPDATE sessions SET revoked_at = coalesce(revoked_at, clock_timestamp()) WHERE user_id = $1",
    [userId],
  );
  await tx.query(
    "UPDATE identity_tokens SET consumed_at = coalesce(consumed_at, clock_timestamp()) WHERE user_id = $1",
    [userId],
  );
  // A queued mail from an earlier request would replay an action the account can
  // no longer take; a notice announcing this reset is enqueued afterwards.
  await tx.query(
    `UPDATE mail_outbox SET state='cancelled',ciphertext=NULL,lease_until=NULL,finished_at=clock_timestamp(),fence=fence+1
      WHERE state IN ('queued','running') AND token_id IN (SELECT id FROM identity_tokens WHERE user_id=$1)`,
    [userId],
  );
}

/**
 * Signs out every other session of the account — any purpose, a sign-in still
 * at its restricted step included — and keeps `keepSessionId`, the caller's
 * own. Story 9.3's "Sign out all other sessions" runs it inside its authorized
 * write; story 9.4's password change reuses it inside its own transaction, so
 * the two cannot end a different set. The caller owns the transaction and has
 * already locked the users row (the identity lock order: users, then
 * sessions). A session already revoked or past its expiry is left as it was,
 * so the count is what this call ended.
 */
export async function revokeSessionsExcept(
  tx: IdentityTransaction,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  const result = await tx.query(
    `UPDATE sessions SET revoked_at = clock_timestamp()
      WHERE user_id = $1 AND id <> $2
        AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
    [userId, keepSessionId],
  );
  return result.rowCount ?? 0;
}
