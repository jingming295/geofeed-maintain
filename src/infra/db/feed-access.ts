import type { PoolClient } from "pg";
import { feedHistoryLimit } from "../../modules/publication/domain/feed";

// The two decisions every path that serves, enqueues, publishes or restores a
// record's feed has to make identically: whether the record may still act, and
// how the public pointer moves. Both were written once per path, and the copies
// had already diverged — the read gate and the restore refused a moderated
// record while the enqueue accepted one, and the restore had lost the publish's
// insert branch. One definition each is the point of this module: it is also the
// only module allowed to write `feed_pointers` (see
// `tests/postgres/no-auto-publish.test.ts`).

/**
 * The authority behind every feed path, as one SQL predicate over `user_asns a`
 * joined to `users u`. A record serves only while it is not soft-deleted or
 * moderated and its owner is active: a takedown or a disabled account must not be
 * respected on the public read and forgotten on the enqueue, which is how a
 * blocked record could still spend a minute of upstream budget on a generation
 * whose finish would refuse it anyway.
 *
 * `a.moderation_block` is the independent takedown (FR20), not a deletion: an
 * administrator sets it and lifts it through the audited admin routes, and both
 * directions bump `a.revision` in the same statement. That bump is what makes a
 * generation accepted before the takedown stale at its finish, so this predicate
 * needs no companion and the revision guard in `complete()` stays the only fence.
 */
export const recordAuthority =
  "a.deleted_at IS NULL AND a.moderation_block = false " +
  "AND u.status = 'active' AND u.deleted_at IS NULL";

/**
 * Moves the pointer to `versionId` in a compare-and-set, inside the caller's
 * transaction and under its record lock. `previous` is the version the caller
 * read under that lock; `null` means "this record has no pointer yet", which is
 * the first publish. A missing or already-moved row is a defect rather than a
 * race to swallow: both writers hold the record lock, so the assertion is what
 * makes a future writer that skips it fail loudly instead of publishing over it.
 */
export async function switchFeedPointer(
  client: Pick<PoolClient, "query">,
  userAsnId: string,
  versionId: string,
  previous: string | null,
): Promise<void> {
  const switched = previous
    ? await client.query(
        `UPDATE feed_pointers SET version_id = $2, updated_at = clock_timestamp()
          WHERE user_asn_id = $1 AND version_id = $3`,
        [userAsnId, versionId, previous],
      )
    : await client.query(
        `INSERT INTO feed_pointers (user_asn_id, version_id, updated_at)
         VALUES ($1, $2, clock_timestamp())
         ON CONFLICT (user_asn_id) DO NOTHING`,
        [userAsnId, versionId],
      );
  if (switched.rowCount !== 1)
    throw new Error("Feed pointer changed under the record lock.");
}

/**
 * Applies FR18's retention in the transaction that moved the pointer: the
 * pointed version plus the four newest others stay `successful`, and everything
 * else of this record becomes `deleting`. The pointed row is ordered first, so
 * retention itself can never mark the version it just published.
 *
 * Marking only — no row and no file is removed here (the GC in `backup/collect.ts`
 * owns that), so a reader already streaming an evicted file still finishes and
 * never turns into a 404. The mark time is what the collector's grace period is
 * measured from. The publish and the migration import both call this instead of
 * each carrying a copy of the statement.
 */
export async function applyFeedRetention(
  client: Pick<PoolClient, "query">,
  userAsnId: string,
  versionId: string,
): Promise<void> {
  await client.query(
    `WITH kept AS (
       SELECT id FROM feed_versions
        WHERE user_asn_id = $1 AND state = 'successful'
        ORDER BY (id = $2) DESC, version DESC
        LIMIT $3
     )
     UPDATE feed_versions SET state = 'deleting', deleting_at = clock_timestamp()
      WHERE user_asn_id = $1 AND state = 'successful'
        AND id NOT IN (SELECT id FROM kept)`,
    [userAsnId, versionId, feedHistoryLimit],
  );
}
