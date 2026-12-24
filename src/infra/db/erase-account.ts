import type { IdentityTransaction } from "../../modules/identity/ports/store";
import { dictionaryLockShared } from "./dictionary-lock";
import { writeAudit } from "./identity-store";

/** The audit row an erase leaves: `{by}`, no actor and no target. */
export const eraseAuditAction = "delete_account";

/**
 * Who erased the account: its owner, on the account page, or the clean-up of
 * stale accounts (`account-cleanup.ts`).
 */
export type ErasedBy = "owner" | "cleanup";

/**
 * PostgreSQL answers ROLLBACK to the COMMIT of a failed transaction, so nothing
 * was erased. Its `code` is the word the log line says.
 */
export const rolledBackAtCommit = () =>
  Object.assign(new Error("The erase was rolled back at COMMIT."), {
    code: "commit_rolled_back",
  });

/**
 * Erases one account for good (ticket 10): every row it owns, whatever state it
 * is in, a record an administrator blocked or soft-deleted included. The caller
 * owns the transaction and decides who may ask; it has already locked the users
 * row `FOR UPDATE`. Nothing counts until the caller commits, and any failure in
 * here must roll all of it back.
 *
 * The users row lock is what makes the end clean. Every write to an account
 * takes that row first: a publish finishes before this, or finds no record and
 * is `lost`; a registry refresh, a save or a sign-in finishes before this, or
 * finds no session and no account. The shared dictionary lock comes second, as
 * in every write that takes a routed prefix off a code (`dictionary-lock.ts`),
 * so no sync can add a record of this account to its list behind the clean-up
 * below.
 *
 * No file is touched. The version rows go, so their directories have no row
 * naming them, and only the collector may remove those (AD-9): it stands back
 * while a backup runs, and the backup may still need them.
 *
 * What stays holds nothing about the account: its audit rows without their
 * details and without its id, the registry's public answers
 * (`prefix_overviews`), and the rate counters, which hold only hashes and
 * expire within 15 minutes.
 */
export async function eraseAccount(
  tx: IdentityTransaction,
  userId: string,
  by: ErasedBy,
): Promise<void> {
  // First, the address, so somebody can register it while this runs. The
  // signup's insert skips an address that is merely locked, which would leave
  // the person with no account and no email; behind a changed one it waits for
  // this transaction, then makes a new account, or finds this one again after a
  // rollback. Nobody ever sees the placeholder: the row goes below.
  await tx.query("UPDATE users SET email = 'erased:' || id WHERE id = $1", [
    userId,
  ]);
  await tx.query(dictionaryLockShared);

  // Every record it has, and the ones it deleted earlier, which only its audit
  // rows still name. Read before both go.
  const records = (
    await tx.query<{ id: string }>(
      `SELECT id::text FROM user_asns WHERE user_id = $1
       UNION
       SELECT metadata->>'asnId' FROM identity_audit_events
        WHERE target_user_id = $1 AND metadata->>'asnId' IS NOT NULL`,
      [userId],
    )
  ).rows.map((row) => row.id);

  // The foreign keys that do not cascade set the order: what points at a row
  // goes before the row.
  await tx.query("DELETE FROM prefixes WHERE user_id = $1", [userId]);
  await tx.query("DELETE FROM zipcodes WHERE user_id = $1", [userId]);
  await tx.query("DELETE FROM cities WHERE user_id = $1", [userId]);
  await tx.query("DELETE FROM legacy_id_map WHERE user_id = $1", [userId]);
  // With its alias gone the old digit address answers 404 for good: only the
  // import ever made one, and an unaliased number is never served.
  await tx.query(
    `DELETE FROM legacy_feed_aliases
      WHERE user_asn_id IN (SELECT id FROM user_asns WHERE user_id = $1)`,
    [userId],
  );
  // Versions, the current one's pointer, jobs and sync candidates cascade.
  await tx.query("DELETE FROM user_asns WHERE user_id = $1", [userId]);
  // A number this account retired says when it was deleted, which beside the
  // new audit row's time would say whose it was. No number is retired here:
  // that would also darken another account's digit address (requirement 5).
  await tx.query(
    "DELETE FROM retired_as_numbers WHERE retired_by_user_id = $1",
    [userId],
  );
  // A dictionary sync keeps the ids of the records it gave a pending change.
  // The rows are locked in one order, so two erases cannot block each other.
  await tx.query(
    `WITH touched AS (
       SELECT id FROM location_dictionary_syncs
        WHERE bumped_record_ids::text[] && $1::text[]
        ORDER BY id
        FOR UPDATE
     )
     UPDATE location_dictionary_syncs s
        SET bumped_record_ids = ARRAY(
              SELECT r.id
                FROM unnest(s.bumped_record_ids) WITH ORDINALITY AS r(id, n)
               WHERE r.id::text <> ALL ($1::text[])
               ORDER BY r.n
            )
       FROM touched
      WHERE s.id = touched.id`,
    [records],
  );

  // The mail that is still queued goes with its token, so the worker finds
  // nothing to send.
  await tx.query(
    `DELETE FROM mail_outbox
      WHERE token_id IN (SELECT id FROM identity_tokens WHERE user_id = $1)`,
    [userId],
  );
  await tx.query("DELETE FROM identity_tokens WHERE user_id = $1", [userId]);
  await tx.query("DELETE FROM mfa_credentials WHERE user_id = $1", [userId]);
  // Cascades to the passkey, the challenges and the recovery codes.
  await tx.query("DELETE FROM mfa_accounts WHERE user_id = $1", [userId]);
  await tx.query("DELETE FROM sessions WHERE user_id = $1", [userId]);

  // The audit rows stay: the action, the time and, where one acted, the
  // administrator. What was written about this account goes, and so does its
  // id, on whichever side it stands.
  await tx.query(
    `UPDATE identity_audit_events
        SET metadata = CASE WHEN target_user_id = $1 AND metadata IS NOT NULL
                            THEN '{}'::jsonb ELSE metadata END,
            actor_user_id = nullif(actor_user_id, $1),
            target_user_id = nullif(target_user_id, $1)
      WHERE actor_user_id = $1 OR target_user_id = $1`,
    [userId],
  );
  await writeAudit(tx, {
    actorUserId: null,
    targetUserId: null,
    action: eraseAuditAction,
    metadata: { by },
  });

  // Last, because every key above names it: a table added later that still
  // holds a row of this account stops the erase here instead of keeping it.
  const erased = await tx.query("DELETE FROM users WHERE id = $1", [userId]);
  if (erased.rowCount !== 1)
    throw Object.assign(new Error("The account to erase was not there."), {
      code: "account_gone",
    });
}
