import type { AuthorizationScope } from "../../modules/identity/ports/store";
import type { PostgresIdentityStore } from "./identity-store";
import { recordAuthority, switchFeedPointer } from "./feed-access";
import {
  PublicationFailure,
  feedHistoryLimit,
  type FeedVersionSummary,
} from "../../modules/publication/domain/feed";
import type {
  FeedHistoryStore,
  FeedRestore,
} from "../../modules/publication/ports/history";

type VersionRow = {
  id: string;
  version: number;
  created_at: Date;
  line_count: number;
  current: boolean;
};

function summary(row: VersionRow): FeedVersionSummary {
  return {
    id: row.id,
    version: Number(row.version),
    createdAt: row.created_at,
    lineCount: Number(row.line_count),
    current: row.current,
  };
}

type RecordRow = {
  allowed: boolean;
  as_number: string;
};

/**
 * Owner-facing version history. Ownership is never accepted as input: every
 * method runs inside the identity store's authorized transaction, which derives
 * the account from the opaque token and revalidates it before commit.
 */
export class PostgresFeedHistory implements FeedHistoryStore {
  constructor(private readonly identity: PostgresIdentityStore) {}

  list(token: string, asnId: string): Promise<FeedVersionSummary[]> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const owned = await tx.query(
        `SELECT id FROM user_asns
          WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [actor.user.id, asnId],
      );
      if (!owned.rows[0]) throw new PublicationFailure("not_found");
      // The kept set is chosen by the same rule retention applies — the pointed
      // version first, then the newest others — so a record that somehow holds
      // more than the limit lists exactly what a publish would keep. The outer
      // sort is for the reader: newest first, with the current one flagged.
      const result = await tx.query<VersionRow>(
        `WITH kept AS (
           SELECT v.id, v.version, v.created_at, v.line_count,
                  coalesce(p.version_id = v.id, false) AS current
             FROM feed_versions v
             LEFT JOIN feed_pointers p ON p.user_asn_id = v.user_asn_id
            WHERE v.user_asn_id = $1 AND v.state = 'successful'
            ORDER BY coalesce(p.version_id = v.id, false) DESC, v.version DESC
            LIMIT $2
         )
         SELECT id, version, created_at, line_count, current
           FROM kept ORDER BY version DESC`,
        [asnId, feedHistoryLimit],
      );
      return result.rows.map(summary);
    });
  }

  restore(
    token: string,
    asnId: string,
    versionId: string,
  ): Promise<FeedRestore> {
    // `authorizedWrite` reads the audit off the scope after the callback, so the
    // callback names it only once the pointer moved.
    const scope: AuthorizationScope = {};
    return this.identity.authorizedWrite(token, scope, async (tx, actor) => {
      // The record row is locked first, exactly like the publish transaction, so
      // a restore and a finish serialize on this record instead of interleaving
      // two pointer reads. The authority the publish re-checks is re-checked
      // here by the same predicate (`recordAuthority`): a soft-deleted record, a
      // moderation block or a disabled/deleted owner must not gain a pointer
      // move, and all three answer like a missing version rather than describing
      // the record's state.
      const record = (
        await tx.query<RecordRow>(
          `SELECT (${recordAuthority}) AS allowed, a.as_number
             FROM user_asns a JOIN users u ON u.id = a.user_id
            WHERE a.user_id = $1 AND a.id = $2
            FOR UPDATE OF a`,
          [actor.user.id, asnId],
        )
      ).rows[0];
      if (!record?.allowed) throw new PublicationFailure("not_found");
      // Restore moves an existing pointer; it never creates one, because a
      // record with nothing published has nothing to go back to. Reading it here
      // also tells the kept-set below which row must be ordered first.
      const pointer = (
        await tx.query<{ version_id: string }>(
          "SELECT version_id FROM feed_pointers WHERE user_asn_id = $1",
          [asnId],
        )
      ).rows[0];
      if (!pointer) throw new PublicationFailure("not_found");
      // Only a version that is retained can be pointed at: the same kept-set
      // rule retention and the list apply — the current version first, then the
      // newest four. A `successful` row outside that set (an over-limit record
      // from a migration, or one a publish already passed over) is refused like
      // an evicted one, so restore cannot reach a version the list never offers
      // and cannot leave a pointer the next publish would immediately evict. An
      // empty artefact is refused for the same reason the read gate refuses it:
      // pointing at one would turn the public link into a 404 that looks like a
      // takedown while the restore reported success.
      const version = (
        await tx.query<{ id: string; version: number }>(
          `WITH kept AS (
             SELECT id FROM feed_versions
              WHERE user_asn_id = $1 AND state = 'successful'
              ORDER BY (id = $3) DESC, version DESC
              LIMIT $4
           )
           SELECT id, version FROM feed_versions
            WHERE user_asn_id = $1 AND id = $2 AND state = 'successful'
              AND byte_size > 0
              AND id IN (SELECT id FROM kept)`,
          [asnId, versionId, pointer.version_id, feedHistoryLimit],
        )
      ).rows[0];
      if (!version) throw new PublicationFailure("not_found");
      // The same compare-and-set the publish uses. The record lock above already
      // serializes the writers, and the switch asserts the pointer it replaces,
      // so a pointer that moved in between cannot be reverted silently.
      //
      // Restoring the version that is already current is a no-op: nothing the
      // owner can see changes, so it must not count as a revision write either —
      // bumping `revision` here would cancel a generation that is running right
      // now (its finish would answer `stale`) for a click that changed nothing.
      if (pointer.version_id !== version.id) {
        await switchFeedPointer(tx, asnId, version.id, pointer.version_id);
        // A restore is a revision write (AD-7): the record's feed-input version
        // moves in the same commit, so a generation enqueued before this restore
        // compares a stale revision when it finishes and publishes nothing
        // instead of silently switching the pointer back.
        await tx.query(
          "UPDATE user_asns SET revision = revision + 1 WHERE id = $1",
          [asnId],
        );
        const asNumber = Number(record.as_number);
        if (!Number.isSafeInteger(asNumber))
          throw new Error("Stored ASN is outside the safe integer range.");
        // A restore leaves no other row of its own, so this is the trail of it.
        scope.audit = {
          action: "restore_feed",
          metadata: {
            asnId,
            asNumber,
            versionId: version.id,
            version: Number(version.version),
            previousVersionId: pointer.version_id,
          },
        };
      }
      return { versionId: version.id, version: Number(version.version) };
    });
  }
}
