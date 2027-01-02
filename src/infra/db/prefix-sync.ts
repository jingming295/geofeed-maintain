import type { Pool } from "pg";
import type { PostgresIdentityStore } from "./identity-store";
import { dictionaryLockShared } from "./dictionary-lock";
import { recordAuthority } from "./feed-access";
import type {
  AuthorizedContext,
  IdentityTransaction,
} from "../../modules/identity/ports/store";
import {
  candidateIsFresh,
  candidateTtlMs,
  inputDigest,
  planPrefixSync,
  PrefixSyncFailure,
  upstreamBudgetMs,
  type AnnouncedPrefix,
  type CandidateConfirmation,
  type StoredPrefix,
} from "../../modules/catalog/domain/prefix-sync";
import type {
  AnnouncedPrefixes,
  CandidateOutcome,
  PrefixSyncCandidate,
  PrefixSyncResult,
  PrefixSyncStore,
} from "../../modules/catalog/ports/prefix-sync";

type RecordRow = {
  as_number: string;
  revision: number;
  allowed: boolean;
};

type OwnedRecord = {
  asNumber: number;
  /** The record version the sync saw, which a candidate has to carry. */
  revision: number;
  allowed: boolean;
};

type StoredRow = {
  id: string;
  cidr: string;
  route_active: boolean;
  last_seen_at: Date | null;
  located: boolean;
};

type CandidateRow = {
  id: string;
  record_revision: number;
  input_digest: string;
  affected_prefix_ids: string[];
  expires_at: Date;
  /** The database's clock, read in the same statement as the expiry. */
  now: Date;
};

const storedPrefix = (row: StoredRow): StoredPrefix => ({
  id: row.id,
  cidr: row.cidr,
  routeActive: row.route_active,
  lastSeenAt: row.last_seen_at,
  located: row.located,
});

/** The candidate as the owner's page sees it: a count and a deadline, no ids. */
const candidateSummary = (row: CandidateRow): PrefixSyncCandidate => ({
  id: row.id,
  recordRevision: Number(row.record_revision),
  inputDigest: row.input_digest,
  affected: row.affected_prefix_ids.length,
  expiresAt: row.expires_at,
});

// `as_number` is int8, which node-postgres returns as a string; it is validated
// back into a JSON-safe number instead of being passed through.
function record(row: RecordRow | undefined): OwnedRecord {
  if (!row) throw new PrefixSyncFailure("not_found");
  const asNumber = Number(row.as_number);
  if (!Number.isSafeInteger(asNumber))
    throw new Error("Stored ASN is outside the safe integer range.");
  return {
    asNumber,
    revision: Number(row.revision),
    allowed: row.allowed,
  };
}

// A `NOWAIT` lock that is already held is the single-flight answer, not an
// infrastructure fault: the sync reports "another change is in progress" instead
// of queueing behind whoever holds the record.
const lockNotAvailable = (error: unknown): boolean =>
  !!error &&
  typeof error === "object" &&
  "code" in error &&
  (error as { code?: unknown }).code === "55P03";

/**
 * One short transaction on a connection that is outside any: committed when
 * `work` returns, rolled back when it throws. A rollback that fails leaves the
 * connection to the caller's own cleanup (the single-flight unlock then fails
 * too and the connection is destroyed).
 */
async function ownTransaction(
  client: IdentityTransaction,
  work: (tx: IdentityTransaction) => Promise<void>,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await work(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * The single-flight key. It names one record and nothing else, and lives in
 * PostgreSQL rather than in this process: the legacy in-memory lock only covered
 * one instance, and a second refresh must be refused wherever it lands.
 */
const advisoryKey = (asnId: string) => `geofeed:prefix-sync:${asnId}`;

/**
 * Owner-scoped refresh of one record's prefixes from the routing registry
 * (FR10/FR11). Ownership is never accepted as input: the ASN number comes from an
 * authorized read of the record the token owns, and the writes run in the identity
 * store's authorized transaction, which revalidates the session before commit.
 */
export class PostgresPrefixSync implements PrefixSyncStore {
  constructor(
    private readonly identity: PostgresIdentityStore,
    private readonly announced: AnnouncedPrefixes,
    pool: Pool,
    /**
     * Where the single-flight connections come from. The runtime gives them a
     * pool of their own: each is held for a whole run, registry call included.
     */
    private readonly locks: Pool = pool,
  ) {}

  /**
   * One refresh holds a session advisory lock for its whole run, on a connection
   * of its own from the lock pool. The record row lock cannot be the
   * single-flight gate by itself: the identity store's authorized transaction
   * takes `FOR UPDATE` on the users row before any record row is reachable, and a
   * refresh of one record is always the same account's, so a second refresh would
   * wait there instead of meeting the record lock. The advisory lock makes it
   * answer 409 immediately, without a table, and the record row is still locked
   * `NOWAIT` below as the serialization point against every other writer of that
   * record.
   */
  async sync(
    token: string,
    asnId: string,
    now: Date,
    options: {
      beforeUpstream?: (
        userId: string,
        tx: IdentityTransaction,
      ) => Promise<void>;
      settleDraft?: (asnId: string) => Promise<boolean>;
    } = {},
  ): Promise<PrefixSyncResult> {
    // Ownership is resolved before the single-flight lock, so a foreign, unknown,
    // deleted or moderated record answers the same 404 as every other ownership
    // miss without taking a lock its owner may be holding (and without being able
    // to refuse that owner's own refresh).
    const owner = await this.ownerOf(token, asnId);
    return this.singleFlight(asnId, async (client) => {
      // The refresh is charged only here, holding the single-flight lock and
      // right before the registry call: a 404 or a `sync_in_progress` refusal
      // never reaches it, and a 429 makes no registry call. A registry failure
      // after this point still counts, even for a refresh whose whole budget
      // went on waiting for a RIPEstat slot and that never sent its request. The
      // hook gets a transaction of its own on the single-flight connection (the
      // session lock outlives it), so the charge needs no second connection from
      // a small pool; it commits before the call and a throw rolls it back.
      const { beforeUpstream, settleDraft } = options;
      if (beforeUpstream)
        await ownTransaction(client, (tx) =>
          beforeUpstream(owner.userId, tx),
        );
      let result: PrefixSyncResult;
      try {
        // Outside every transaction: the registry answers at its own speed and no
        // row lock is held while it does. The budget covers the whole conversation.
        const announced = await this.announced.list(
          owner.asNumber,
          now,
          AbortSignal.timeout(upstreamBudgetMs),
        );
        result = await this.apply(token, asnId, announced);
      } catch (error) {
        if (lockNotAvailable(error))
          throw new PrefixSyncFailure("sync_in_progress");
        throw error;
      }
      // Overview refresh and draft settlement run under the same single-flight
      // advisory lock so a second sync, confirm or cancel of this record gets
      // 409 immediately without spending sync quota or racing stale answers.
      // Kept outside `apply`'s lockNotAvailable catch so a settlement error is
      // never misreported as 409 sync_in_progress. Zero-active candidates skip
      // settlement and release the lock immediately.
      if (result.kind !== "synced" || !settleDraft) return result;
      const draft = await settleDraft(asnId);
      return { ...result, draft };
    });
  }

  /**
   * The record's own AS number, from an authorized read the token holds: a foreign
   * or unknown record, a soft-deleted one and a moderated one all find nothing to
   * answer with. The actor's account comes with it: that is whose budget the
   * refresh is charged to.
   */
  private async ownerOf(
    token: string,
    asnId: string,
  ): Promise<{ asNumber: number; userId: string }> {
    try {
      return await this.identity.authorizedRead(
        token,
        {},
        async (tx, actor) => {
          const owned = record(
            (
              await tx.query<RecordRow>(
                `SELECT a.as_number, a.revision, (${recordAuthority}) AS allowed
                 FROM user_asns a JOIN users u ON u.id = a.user_id
                WHERE a.user_id = $1 AND a.id = $2 AND a.deleted_at IS NULL`,
                [actor.user.id, asnId],
              )
            ).rows[0],
          );
          if (!owned.allowed) throw new PrefixSyncFailure("not_found");
          return { asNumber: owned.asNumber, userId: actor.user.id };
        },
      );
    } catch (error) {
      // The identity store takes the users row for update on both of its
      // transactions, so a same-account write that outlives the lock timeout
      // reaches the caller as the same "another change is in progress" refusal
      // rather than as an infrastructure fault.
      if (lockNotAvailable(error))
        throw new PrefixSyncFailure("sync_in_progress");
      throw error;
    }
  }

  /**
   * Everything the sync writes, in one transaction: the record lock, the plan, the
   * inserts, the raises, the state flip for what disappeared, and one bump of the
   * record's counters when that moved what its feed is built from. A failure
   * anywhere rolls all of it back, so the record is either fully refreshed or
   * exactly as it was. A zero-active answer writes no prefix row at all: it
   * records (or replaces) the record's pending candidate instead.
   */
  private apply(
    token: string,
    asnId: string,
    announced: readonly AnnouncedPrefix[],
  ): Promise<PrefixSyncResult> {
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      // A raise or a flip moves a routed prefix onto or off its codes, so the
      // refresh shares the dictionary lock with the other prefix writes, after
      // the users row and before the record (`dictionary-lock.ts`).
      await tx.query(dictionaryLockShared);
      const owned = await this.lockedRecord(tx, actor.user.id, asnId);
      if (!owned.allowed) throw new PrefixSyncFailure("not_found");
      // The registry's text becomes the column's text in one statement, so the
      // plan compares canonical values on both sides and an equivalent IPv6
      // writing refreshes its row instead of adding a second one.
      const canonical = await canonicalCidrs(
        tx,
        announced.map((entry) => entry.cidr),
      );
      const normalized = announced.map(({ cidr, lastSeenAt }) => ({
        cidr: canonical.get(cidr) ?? cidr,
        lastSeenAt,
      }));
      const stored = await tx.query<StoredRow>(
        `SELECT id, canonical_cidr::text AS cidr, route_active, last_seen_at,
                country_code IS NOT NULL AS located
           FROM prefixes
          WHERE user_id = $1 AND user_asn_id = $2
          ORDER BY canonical_cidr, id`,
        [actor.user.id, asnId],
      );
      const plan = planPrefixSync(stored.rows.map(storedPrefix), normalized);
      // Zero active (FR12): "this ASN announces nothing" looks exactly like a
      // registry that lost its data, so no row moves and the owner decides. The
      // snapshot is the active rows as they are now, and the candidate carries the
      // revision the confirmation has to still match.
      if (normalized.length === 0)
        return {
          kind: "candidate" as const,
          candidate: await recordCandidate(
            tx,
            asnId,
            owned.revision,
            normalized,
            stored.rows,
          ),
        };
      // Something is announced, so the record is not empty after all: whatever
      // candidate it was holding describes an answer that is no longer true.
      await cancelPending(tx, asnId);
      // A network the record did not have. `ON CONFLICT DO NOTHING` keeps the
      // insert idempotent even though the record lock already excludes a parallel
      // writer; nothing is ever updated here, so no annotation can move.
      if (plan.added.length > 0)
        await tx.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at)
           SELECT $1, $2, a.cidr::cidr, true, a.last_seen
             FROM unnest($3::text[], $4::timestamptz[]) AS a(cidr, last_seen)
           ON CONFLICT (user_asn_id, canonical_cidr) DO NOTHING`,
          [
            actor.user.id,
            asnId,
            plan.added.map((entry) => entry.cidr),
            plan.added.map((entry) => entry.lastSeenAt.toISOString()),
          ],
        );
      // A network the record already has. Only the route state and the last-seen
      // instant move: `canonical_cidr`, the id, the location columns and every
      // annotation stay byte-identical, and `greatest` means the instant is only
      // ever raised. The predicate repeats the plan's rule so the write can never
      // lower a newer sighting or touch a row the plan called unchanged.
      if (plan.refreshed.length > 0)
        await tx.query(
          `UPDATE prefixes p
              SET route_active = true,
                  last_seen_at = greatest(p.last_seen_at, a.last_seen)
             FROM unnest($3::uuid[], $4::timestamptz[]) AS a(id, last_seen)
            WHERE p.user_id = $1 AND p.user_asn_id = $2 AND p.id = a.id
              AND (p.route_active = false
                   OR p.last_seen_at IS DISTINCT FROM greatest(p.last_seen_at, a.last_seen))`,
          [
            actor.user.id,
            asnId,
            plan.refreshed.map((row) => row.id),
            plan.refreshed.map((row) => row.lastSeenAt.toISOString()),
          ],
        );
      // An active network the registry no longer announces. Only the state flips:
      // `last_seen_at` keeps the last sighting, and the id, the network and every
      // annotation column are untouched, so the public feed drops the row while
      // the database keeps what the owner typed for the day it comes back. The
      // predicate repeats the plan's rule so an already-inactive row is never
      // written again.
      if (plan.deactivated.length > 0)
        await tx.query(
          `UPDATE prefixes
              SET route_active = false
            WHERE user_id = $1 AND user_asn_id = $2 AND id = ANY($3::uuid[])
              AND route_active`,
          [actor.user.id, asnId, plan.deactivated.map((row) => row.id)],
        );
      // A located prefix that went away or came back is a feed input that moved:
      // one bump in this same commit, so a generation enqueued before it publishes
      // nothing (AD-7), and the record reads as a draft from here on, even if the
      // comparison after the refresh (`draft-mark.ts`) never gets to run. What no
      // feed is built from must neither cancel that generation nor mark a draft.
      if (plan.inputMoved)
        await tx.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [asnId],
        );
      return {
        kind: "synced" as const,
        counts: {
          added: plan.added.length,
          refreshed: plan.refreshed.length,
          deactivated: plan.deactivated.length,
          unchanged: plan.unchanged,
        },
      };
    });
  }

  /**
   * The record's pending candidate, or `null`. A read: no origin, no lock, no
   * write. Ownership uses the same `recordAuthority` predicate the confirmation
   * and the cancel re-check, so a moderated, deleted or foreign record shows no
   * banner rather than a banner whose buttons could only answer `404`.
   */
  pendingCandidate(
    token: string,
    asnId: string,
  ): Promise<PrefixSyncCandidate | null> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const owned = await tx.query<{ allowed: boolean }>(
        `SELECT (${recordAuthority}) AS allowed
           FROM user_asns a JOIN users u ON u.id = a.user_id
          WHERE a.user_id = $1 AND a.id = $2 AND a.deleted_at IS NULL`,
        [actor.user.id, asnId],
      );
      if (!owned.rows[0]?.allowed) throw new PrefixSyncFailure("not_found");
      // Expired candidates are still pending and still reported: the page has to
      // explain why confirming is refused, and cancelling them is harmless.
      const row = (
        await tx.query<CandidateRow>(
          `SELECT id, record_revision, input_digest, affected_prefix_ids,
                  expires_at, clock_timestamp() AS now
             FROM prefix_sync_candidates
            WHERE user_asn_id = $1 AND state = 'pending'`,
          [asnId],
        )
      ).rows[0];
      return row ? candidateSummary(row) : null;
    });
  }

  /**
   * Applies a candidate. It shares the refresh's advisory lock, so a confirmation
   * and a refresh of the same record can never interleave, and the record row is
   * locked `NOWAIT` inside the transaction. Under that lock the candidate must
   * still be pending, unexpired (by the database's clock), carry the record
   * revision that is current now and the digest the caller was given; anything
   * else is refused before a single row is written.
   */
  confirmCandidate(
    token: string,
    asnId: string,
    candidateId: string,
    confirmation: CandidateConfirmation,
  ): Promise<CandidateOutcome> {
    return this.ownershipThenLock(asnId, token, (tx, actor) =>
      this.confirmInTransaction(tx, actor, asnId, candidateId, confirmation),
    );
  }

  private async confirmInTransaction(
    tx: IdentityTransaction,
    actor: AuthorizedContext,
    asnId: string,
    candidateId: string,
    confirmation: CandidateConfirmation,
  ): Promise<CandidateOutcome> {
    // The wipe takes routed prefixes off their codes: the dictionary lock first,
    // as the refresh takes it (`dictionary-lock.ts`).
    await tx.query(dictionaryLockShared);
    const owned = await this.lockedRecord(tx, actor.user.id, asnId);
    if (!owned.allowed) throw new PrefixSyncFailure("not_found");
    const candidate = (
      await tx.query<CandidateRow>(
        `SELECT id, record_revision, input_digest, affected_prefix_ids,
                expires_at, clock_timestamp() AS now
           FROM prefix_sync_candidates
          WHERE user_asn_id = $1 AND id = $2 AND state = 'pending'`,
        [asnId, candidateId],
      )
    ).rows[0];
    // A candidate of another record, an unknown id, one already confirmed or
    // cancelled: all the same answer, so one account cannot probe another's.
    if (!candidate) throw new PrefixSyncFailure("not_found");
    // Expiry first: an expired snapshot is refused as expired even when the
    // record also moved, because a re-sync is the remedy in both cases and the
    // deadline is the fact the owner was shown.
    if (!candidateIsFresh(candidate.expires_at, candidate.now))
      throw new PrefixSyncFailure("candidate_expired");
    // The record's own version, and the version the caller is acting on. Both must
    // still be the one the sync recorded: a location change or a restore since
    // then, for example, means the snapshot describes a record that no longer
    // exists, and applying it would be a decision about a different record.
    // Another sync since then has already cancelled this candidate, so
    // confirming it ended in `not_found` above.
    if (
      Number(candidate.record_revision) !== owned.revision ||
      confirmation.recordRevision !== owned.revision
    )
      throw new PrefixSyncFailure("stale_candidate");
    // The same upstream answer. The digest is opaque to the client; a body that
    // does not echo the stored one was not produced by this sync.
    if (candidate.input_digest !== confirmation.inputDigest)
      throw new PrefixSyncFailure("stale_candidate");
    // Only the snapshotted rows, and only while they are still active. An
    // annotation, the id, the network and `last_seen_at` are never written here.
    const flipped = await tx.query(
      `UPDATE prefixes
          SET route_active = false
        WHERE user_id = $1 AND user_asn_id = $2 AND id = ANY($3::uuid[])
          AND route_active`,
      [actor.user.id, asnId, candidate.affected_prefix_ids],
    );
    const decided = await tx.query(
      `UPDATE prefix_sync_candidates
          SET state = 'confirmed', finished_at = clock_timestamp()
        WHERE id = $1 AND state = 'pending'`,
      [candidate.id],
    );
    // Both writers hold the record lock, so a candidate that moved here is a
    // defect rather than a race; failing loudly beats reporting a confirmation
    // that did not happen.
    if (decided.rowCount !== 1)
      throw new Error("Candidate state changed under the record lock.");
    // One bump for the whole wipe, and only when a row actually moved: confirming
    // an empty snapshot must not cancel a generation that is running now (AD-7).
    if ((flipped.rowCount ?? 0) > 0)
      await tx.query(
        "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
        [asnId],
      );
    return { id: candidate.id, deactivated: flipped.rowCount ?? 0 };
  }

  /**
   * Cancels a pending candidate. Nothing but its state moves: the record is not
   * even versioned, because every prefix row keeps exactly what it had.
   */
  cancelCandidate(
    token: string,
    asnId: string,
    candidateId: string,
  ): Promise<{ id: string }> {
    return this.ownershipThenLock(asnId, token, async (tx, actor) => {
      const owned = await this.lockedRecord(tx, actor.user.id, asnId);
      if (!owned.allowed) throw new PrefixSyncFailure("not_found");
      // An expired candidate is still cancellable: it is pending, and clearing it
      // changes nothing the owner has on the record.
      const cancelled = await tx.query<{ id: string }>(
        `UPDATE prefix_sync_candidates
            SET state = 'cancelled', finished_at = clock_timestamp()
          WHERE user_asn_id = $1 AND id = $2 AND state = 'pending'
          RETURNING id`,
        [asnId, candidateId],
      );
      const row = cancelled.rows[0];
      if (!row) throw new PrefixSyncFailure("not_found");
      return { id: row.id };
    });
  }

  /**
   * The same order a refresh uses: ownership is resolved before the single-flight
   * lock, so a foreign or unknown record answers `not_found` without taking a lock
   * its owner may hold — and without being able to see (or cause) that owner's
   * `sync_in_progress`.
   */
  private async ownershipThenLock<T>(
    asnId: string,
    token: string,
    run: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T> {
    await this.ownerOf(token, asnId);
    return this.singleFlight(asnId, async () => {
      try {
        return await this.identity.authorizedWrite(token, {}, run);
      } catch (error) {
        if (lockNotAvailable(error))
          throw new PrefixSyncFailure("sync_in_progress");
        throw error;
      }
    });
  }

  /**
   * The record row, held for the rest of the transaction. `FOR UPDATE OF a NOWAIT`
   * means a record another transaction is writing answers `sync_in_progress`
   * rather than waiting, and `recordAuthority` means a deleted or moderated record
   * answers like an unknown id. The predicate's account half is redundant here —
   * the caller is the owner, and the identity store already refused a disabled or
   * deleted actor with `401` — but it is the shared rule the public read, the
   * enqueue, the publish finish and the restore all apply, so this path keeps the
   * whole predicate instead of a locally weakened copy.
   */
  private async lockedRecord(
    tx: IdentityTransaction,
    actor: string,
    asnId: string,
  ): Promise<OwnedRecord> {
    try {
      const result = await tx.query<RecordRow>(
        `SELECT a.as_number, a.revision, (${recordAuthority}) AS allowed
           FROM user_asns a JOIN users u ON u.id = a.user_id
          WHERE a.user_id = $1 AND a.id = $2 AND a.deleted_at IS NULL
          FOR UPDATE OF a NOWAIT`,
        [actor, asnId],
      );
      return record(result.rows[0]);
    } catch (error) {
      if (lockNotAvailable(error))
        throw new PrefixSyncFailure("sync_in_progress");
      throw error;
    }
  }

  /**
   * One advisory lock for one run of a refresh, a confirmation or a cancel.
   * `run` gets the lock's connection, outside any transaction.
   */
  private async singleFlight<T>(
    asnId: string,
    run: (client: IdentityTransaction) => Promise<T>,
  ): Promise<T> {
    const client = await this.locks.connect();
    // Set when the session may still hold the lock: such a connection is
    // destroyed instead of returned to the pool, because a re-entrant acquire on
    // the same session would report success while another session owns the key.
    let broken = false;
    try {
      const key = advisoryKey(asnId);
      const acquired = await client
        .query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
          [key],
        )
        .catch((error) => {
          broken = true;
          throw error;
        });
      if (!acquired.rows[0]?.acquired)
        throw new PrefixSyncFailure("sync_in_progress");
      try {
        return await run(client);
      } finally {
        await client
          .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key])
          .catch(() => {
            broken = true;
          });
      }
    } finally {
      client.release(broken ? true : undefined);
    }
  }
}

/**
 * Each announced network in the column's own canonical text, so the plan can
 * compare it with `canonical_cidr::text` by equality. The values were already
 * validated by the domain parser, which accepts a subset of what `cidr` accepts,
 * so the cast cannot fail.
 */
async function canonicalCidrs(
  tx: IdentityTransaction,
  cidrs: readonly string[],
): Promise<Map<string, string>> {
  if (cidrs.length === 0) return new Map();
  const result = await tx.query<{ raw: string; canonical: string }>(
    `SELECT a.raw, a.raw::cidr::text AS canonical
       FROM unnest($1::text[]) AS a(raw)`,
    [cidrs],
  );
  return new Map(result.rows.map((row) => [row.raw, row.canonical]));
}

/**
 * Supersedes whatever candidate the record was holding. Only the state moves; the
 * row stays for the record's history. Called with the record locked, so the
 * partial unique index can never see two pending rows.
 */
export async function cancelPending(
  tx: IdentityTransaction,
  asnId: string,
): Promise<void> {
  await tx.query(
    `UPDATE prefix_sync_candidates
        SET state = 'cancelled', finished_at = clock_timestamp()
      WHERE user_asn_id = $1 AND state = 'pending'`,
    [asnId],
  );
}

/**
 * Records the candidate a zero-active answer produces: the record revision, the
 * digest of the answer, the ids of the active rows a confirmation would deactivate,
 * and an expiry the database itself measured. The previous pending candidate (if
 * any) is superseded first — it may describe older input and an older revision.
 * No prefix row is touched, so the record's own revision does not move.
 */
async function recordCandidate(
  tx: IdentityTransaction,
  asnId: string,
  revision: number,
  announced: readonly AnnouncedPrefix[],
  stored: readonly StoredRow[],
): Promise<PrefixSyncCandidate> {
  const digest = inputDigest(announced);
  // The snapshot is taken here and nowhere else: a prefix added after this point
  // is not in it, so confirming can never reach it.
  const affected = stored
    .filter((row) => row.route_active)
    .map((row) => row.id);
  await cancelPending(tx, asnId);
  const inserted = (
    await tx.query<{ id: string; expires_at: Date }>(
      `INSERT INTO prefix_sync_candidates
         (user_asn_id, record_revision, input_digest, affected_prefix_ids, expires_at)
       VALUES ($1, $2, $3, $4::uuid[],
               clock_timestamp() + ($5::bigint * interval '1 millisecond'))
       RETURNING id, expires_at`,
      [asnId, revision, digest, affected, candidateTtlMs],
    )
  ).rows[0];
  return {
    id: inserted.id,
    recordRevision: revision,
    inputDigest: digest,
    affected: affected.length,
    expiresAt: inserted.expires_at,
  };
}
