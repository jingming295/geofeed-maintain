import type { PostgresIdentityStore } from "./identity-store";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  CatalogFailure,
  parseAsnInput,
  parseDeleteAsnInput,
  type UserAsnRecord,
} from "../../modules/catalog/domain/user-asn";

// `as_number` is int8, which node-postgres returns as a string; it is mapped back
// to a JSON-safe number explicitly instead of being passed through.
const columns = `id, as_number, public_id, revision, status`;
type Row = {
  id: string;
  as_number: string;
  public_id: string;
  revision: number;
  status: UserAsnRecord["status"];
};

function record(row: Row): UserAsnRecord {
  const asNumber = Number(row.as_number);
  if (!Number.isSafeInteger(asNumber))
    throw new Error("Stored ASN is outside the safe integer range.");
  return {
    id: row.id,
    asNumber,
    publicId: row.public_id,
    revision: row.revision,
    status: row.status,
  };
}

/**
 * Serializes a write that must know whether a number still has any record — the
 * owner add and the owner hard delete. The `(user_id, as_number)` unique key is
 * per account, so it cannot order two accounts, and under READ COMMITTED a delete
 * that only checks `NOT EXISTS (SELECT … user_asns …)` cannot see another
 * account's uncommitted same-number insert. Without this lock that insert can
 * commit after the tombstone and leave an active record permanently hidden from
 * the digit address. The key is the number, taken before the row lock/insert so
 * both paths acquire it in the same order.
 */
async function lockAsNumber(
  tx: IdentityTransaction,
  asNumber: number,
): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `asn:${asNumber}`,
  ]);
}

// Catalog adapter for user-owned ASN records. Ownership is never accepted as
// input: both operations run inside the identity store's authorized transaction,
// which derives the actor from the opaque token and revalidates before commit.
export class PostgresUserAsns {
  constructor(private readonly identity: PostgresIdentityStore) {}

  list(token: string): Promise<UserAsnRecord[]> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const result = await tx.query<Row>(
        `SELECT ${columns} FROM user_asns
         WHERE user_id = $1 AND deleted_at IS NULL
         ORDER BY as_number, id`,
        [actor.user.id],
      );
      return result.rows.map(record);
    });
  }

  add(token: string, input: Record<string, unknown>): Promise<UserAsnRecord> {
    const { asNumber } = parseAsnInput(input);
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      // Taken before the insert and by the delete too, so "does this number still
      // have a record" cannot be decided from a snapshot the other write commits
      // out from under.
      await lockAsNumber(tx, asNumber);
      const result = await tx.query<Row>(
        `INSERT INTO user_asns (user_id, as_number) VALUES ($1, $2)
         ON CONFLICT (user_id, as_number) DO NOTHING
         RETURNING ${columns}`,
        [actor.user.id, asNumber],
      );
      const row = result.rows[0];
      if (row) return record(row);
      // The unique key also covers soft-deleted rows, so a conflict means this
      // actor already has the number; the existing row stays untouched and is
      // never restored here. Whether it is deleted only changes the wording of the
      // refusal — the owner learns the record is recoverable instead of being
      // told the number is merely taken — and the read shares this transaction, so
      // the answer and the stored state cannot disagree.
      const existing = await tx.query<{ deleted: boolean }>(
        `SELECT deleted_at IS NOT NULL AS deleted FROM user_asns
          WHERE user_id = $1 AND as_number = $2`,
        [actor.user.id, asNumber],
      );
      throw new CatalogFailure("conflict", existing.rows[0]?.deleted === true);
    });
  }

  /**
   * The owner's hard delete: the record and everything under it disappear in one
   * transaction, and nothing is kept or recoverable.
   *
   * The record is resolved by `(user_id = actor, id)` and pinned `FOR UPDATE`, so
   * an unknown, foreign, soft-deleted or already deleted id is one
   * indistinguishable 404 with nothing written. That lock is also the fence
   * against a running publish: `feed_jobs.complete` takes the same row before it
   * commits a version, so it either finishes first (and the delete removes the
   * version, pointer and job with the parent) or finds no row and reports `lost`.
   *
   * The two foreign keys that do not cascade are removed explicitly and before the
   * parent — `prefixes` (`NO ACTION`) and `legacy_feed_aliases` (`NO ACTION`) —
   * and `legacy_id_map` has no foreign key at all, so the rows naming this record,
   * its prefixes and its versions are deleted by hand. Everything else
   * (`feed_versions`, `feed_jobs`, `feed_pointers`, `prefix_sync_candidates`)
   * cascades from the parent. Files are never touched here: once the version rows
   * are gone their directories are unnamed, and only `feed-gc` may remove those
   * (AD-9).
   */
  delete(
    token: string,
    asnId: string,
    input: Record<string, unknown>,
  ): Promise<{ asnId: string; asNumber: number }> {
    // Parsing lives before the transaction: a body that is not `{}` is a client
    // error and costs no database work.
    parseDeleteAsnInput(input);
    // The audit is the store's, not this adapter's: it commits with the delete and
    // an explicit `audit` scope is what lets a non-administrative write carry one.
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: "hard_delete_asn",
    };
    return this.identity.authorizedWrite(
      token,
      { audit },
      async (tx, actor) => {
        // Resolve the number without locking first, then take the number-level
        // lock before the row: an `add` takes the same number lock before its
        // insert, so both paths use one order and neither can decide "no record
        // remains" across the other's uncommitted write.
        const target = (
          await tx.query<{ as_number: string }>(
            `SELECT as_number FROM user_asns
              WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
            [asnId, actor.user.id],
          )
        ).rows[0];
        if (!target) throw new CatalogFailure("not_found");
        const resolvedNumber = Number(target.as_number);
        if (!Number.isSafeInteger(resolvedNumber))
          throw new Error("Stored ASN is outside the safe integer range.");
        await lockAsNumber(tx, resolvedNumber);
        const row = (
          await tx.query<{ as_number: string; moderation_block: boolean }>(
            `SELECT as_number, moderation_block FROM user_asns
              WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
              FOR UPDATE`,
            [asnId, actor.user.id],
          )
        ).rows[0];
        if (!row) throw new CatalogFailure("not_found");
        const asNumber = Number(row.as_number);
        if (!Number.isSafeInteger(asNumber))
          throw new Error("Stored ASN is outside the safe integer range.");
        // A takedown is the administrator's decision and outranks the owner's
        // delete: the block has to be lifted first. Nothing is written.
        if (row.moderation_block) throw new CatalogFailure("conflict");
        // The map rows that name this record or one of its children. `target_id`
        // cannot carry a foreign key, so nothing else would ever remove them.
        await tx.query(
          `DELETE FROM legacy_id_map
            WHERE target_id = $1
               OR target_id IN (SELECT id FROM prefixes WHERE user_asn_id = $1 AND user_id = $2)
               OR target_id IN (SELECT id FROM feed_versions WHERE user_asn_id = $1)`,
          [asnId, actor.user.id],
        );
        // The alias is the import's fixed mapping and is never rewritten — this
        // one delete is the exception, and it has to come before the parent or
        // the foreign key stops the delete. The tombstone below is what keeps the
        // number answerable after the mapping is gone.
        await tx.query(
          "DELETE FROM legacy_feed_aliases WHERE user_asn_id = $1",
          [asnId],
        );
        await tx.query(
          "DELETE FROM prefixes WHERE user_asn_id = $1 AND user_id = $2",
          [asnId, actor.user.id],
        );
        // Everything that cascades goes with this row: versions, jobs, the
        // pointer and any pending sync candidate.
        const removed = await tx.query(
          "DELETE FROM user_asns WHERE id = $1 AND user_id = $2",
          [asnId, actor.user.id],
        );
        // The row was locked and live a statement ago, so a miss here is a bug,
        // not a client error; the fallback keeps it a 404 rather than a 503.
        if (removed.rowCount !== 1) throw new CatalogFailure("not_found");
        // The number is retired only when this delete leaves no record of it at
        // all. While another account still manages the number (even soft-deleted),
        // the digit address keeps its existing per-number answer, because this
        // delete is not that account's. A tombstone that already exists is never
        // refreshed: retirement is permanent and dates from the first deletion.
        await tx.query(
          `INSERT INTO retired_as_numbers (as_number, retired_by_user_id)
           SELECT $1, $2
            WHERE NOT EXISTS (SELECT 1 FROM user_asns a WHERE a.as_number = $1)
           ON CONFLICT (as_number) DO NOTHING`,
          [asNumber, actor.user.id],
        );
        // The record is gone, so the trail is the only way to know it existed.
        audit.metadata = { asnId, asNumber };
        return { asnId, asNumber };
      },
    );
  }
}
