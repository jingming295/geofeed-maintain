import type { Pool, PoolClient } from "pg";
import type { FeedContentStore } from "../../modules/publication/ports/store";
import { faultCode, logLine } from "../logging/redact";
import { diffLines, nextFeedLines, toLines } from "./pending-diff";

/*
 * Whether a sync leaves its record a draft. The mark itself is cheap
 * (`overview.ts`): a published record is a draft while its `input_revision` is not
 * the one its served version was built from. A sync moves that number when a
 * located prefix goes away or comes back, but the number cannot tell that the file
 * would come out the same after all, and it never hears that another network
 * started or stopped announcing part of the record's space. So once a sync has
 * stored its rows and asked the registry, the next file is worked out and compared
 * with the served one, line by line, and the mark is made to say what came of it.
 *
 * Only the mark and the record's counters move here, never the pointer, a file or
 * the list of versions. What cannot be compared counts as changed: a reminder too
 * many costs the owner one click, a change nobody mentions stays unpublished.
 */

/** How often a comparison is made again because the record moved meanwhile. */
const maxComparisons = 3;

type MarkState = {
  input_revision: number;
  /** The version the public link serves; `null` before the first publish. */
  version_id: string | null;
  /** The input revision that version was built from; `null` for an import. */
  version_input_revision: number | null;
  /** A version here was built from the record's own rows, not imported. */
  proven: boolean;
  /** A publish would write at least one line. */
  printable: boolean;
};

async function readState(
  client: Pick<PoolClient, "query">,
  asnId: string,
): Promise<MarkState | undefined> {
  const result = await client.query<MarkState>(
    `SELECT a.input_revision,
            v.id AS version_id,
            v.input_revision AS version_input_revision,
            EXISTS (SELECT 1 FROM feed_versions built
                     WHERE built.user_asn_id = a.id
                       AND built.input_revision IS NOT NULL) AS proven,
            EXISTS (SELECT 1 FROM prefixes p
                     WHERE p.user_asn_id = a.id AND p.route_active
                       AND p.country_code IS NOT NULL) AS printable
       FROM user_asns a
       LEFT JOIN feed_pointers fp ON fp.user_asn_id = a.id
       LEFT JOIN feed_versions v
              ON v.user_asn_id = a.id AND v.id = fp.version_id
             AND v.state = 'successful'
      WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [asnId],
  );
  return result.rows[0];
}

/** The same record, serving the same version, with neither revision moved. */
const unmoved = (seen: MarkState, now: MarkState) =>
  now.input_revision === seen.input_revision &&
  now.version_id === seen.version_id &&
  now.version_input_revision === seen.version_input_revision;

// The error's class or code and nothing else: a message can name a prefix.
const report = (event: string, error: string) =>
  console.error(logLine("draft-mark", event, { error }));

export class PostgresDraftMark {
  constructor(
    private readonly pool: Pool,
    private readonly files: FeedContentStore,
  ) {}

  /**
   * Settles the mark after a sync and answers whether the record is a draft now.
   * It never throws, because the sync that asks has already succeeded: a fault of
   * its own is logged and answered as a draft.
   */
  async settle(asnId: string): Promise<boolean> {
    try {
      for (let comparison = 1; ; comparison++) {
        const seen = await readState(this.pool, asnId);
        // Deleted since the sync: nothing is left to mark.
        if (!seen) return true;
        // Never published: it waits as soon as it has a line to publish.
        if (seen.version_id === null) return seen.printable;
        // Imported, and never published here since: it stays a draft until its
        // first real publish proves the bytes (ADR migration-records-pending).
        if (seen.version_input_revision === null && !seen.proven) return true;
        const same = await this.wouldServeTheSame(asnId, seen.version_id);
        const draft = await this.write(
          asnId,
          seen,
          same,
          comparison === maxComparisons,
        );
        if (draft !== null) return draft;
      }
    } catch (error) {
      report("settle_failed", faultCode(error));
      return true;
    }
  }

  /**
   * Whether a publish now would leave every served line as it is; the order of the
   * lines does not matter. `false` as well when there is no telling.
   */
  private async wouldServeTheSame(
    asnId: string,
    versionId: string,
  ): Promise<boolean> {
    try {
      const served = await this.files.readFeedVersion(versionId);
      if (served === null) {
        report("compare_failed", "file_missing");
        return false;
      }
      const { lines } = await nextFeedLines(this.pool, asnId);
      const { additions, removals } = diffLines(lines, toLines(served));
      return additions.length === 0 && removals.length === 0;
    } catch (error) {
      report("compare_failed", faultCode(error));
      return false;
    }
  }

  /**
   * Makes the mark say what the comparison found, and answers whether the record
   * is a draft. `null` when the record or its served version moved since `seen`,
   * so the comparison was about something else; the last one is not made again and
   * counts as one that found no answer.
   */
  private async write(
    asnId: string,
    seen: MarkState,
    same: boolean,
    last: boolean,
  ): Promise<boolean | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // The lock every other writer of the record takes. The state is read again
      // in a statement of its own: one that both waited for the lock and joined
      // would still see the other tables as they were before the wait.
      await client.query("SELECT 1 FROM user_asns WHERE id = $1 FOR UPDATE", [
        asnId,
      ]);
      const now = await readState(client, asnId);
      const comparable = now !== undefined && unmoved(seen, now);
      if (!now || (!comparable && !last)) {
        await client.query("ROLLBACK");
        return now ? null : true;
      }
      const draft = !same || !comparable;
      if (!draft)
        // The served bytes are what these annotations print, as when a publish
        // finds nothing to change (`completeUnchanged` in feed-jobs.ts).
        await client.query(
          `UPDATE feed_versions SET input_revision = $2
            WHERE id = $1 AND input_revision IS DISTINCT FROM $2`,
          [now.version_id, now.input_revision],
        );
      else if (now.version_input_revision === now.input_revision)
        // Not a draft yet. Both counters move, as in every write of feed input, so
        // a publish accepted before this one ends `stale`. A record that is a draft
        // already is left alone: a publish of that change may be running.
        await client.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [asnId],
        );
      await client.query("COMMIT");
      return draft;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
