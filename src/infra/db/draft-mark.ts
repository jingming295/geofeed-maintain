import type { Pool, PoolClient } from "pg";
import type { FeedContentStore } from "../../modules/publication/ports/store";
import { faultCode, logLine } from "../logging/redact";
import { recordAuthority } from "./feed-access";
import { diffLines, nextFeedLines, toLines } from "./pending-diff";
import { PostgresPrefixOverviews } from "./prefix-overviews";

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

/** How often a comparison is made again because the record or overviews moved meanwhile. */
const maxComparisons = 3;
/**
 * Local lock timeout for acquiring the record row lock on the shared main pool:
 * long enough for millisecond-level concurrent saves or restores to finish,
 * short enough that a long-held row lock never starves the 4-connection pool.
 */
const defaultLockTimeoutMs = 500;

type MarkState = {
  input_revision: number;
  /** The version the public link serves; `null` before the first publish. */
  version_id: string | null;
  /** The served version's number; `null` before the first publish. */
  version: number | null;
  /** The input revision that version was built from; `null` for an import. */
  version_input_revision: number | null;
  /** Highest successful version number of this record (`0` before first publish). */
  latest_version: number;
  /** A version here was built from the record's own rows, not imported. */
  proven: boolean;
  /** A publish would write at least one line. */
  printable: boolean;
};

type Comparison =
  | {
      ok: true;
      same: boolean;
      ownIpv4: string[];
      overviewFingerprint: string;
    }
  | { ok: false };

async function readState(
  client: Pick<PoolClient, "query">,
  asnId: string,
): Promise<MarkState | undefined> {
  const result = await client.query<MarkState>(
    `SELECT a.input_revision,
            v.id AS version_id,
            v.version AS version,
            v.input_revision AS version_input_revision,
            coalesce(
              (SELECT max(fv.version) FROM feed_versions fv
                WHERE fv.user_asn_id = a.id AND fv.state = 'successful'),
              0
            )::int AS latest_version,
            EXISTS (SELECT 1 FROM feed_versions built
                     WHERE built.user_asn_id = a.id
                       AND built.input_revision IS NOT NULL) AS proven,
            EXISTS (SELECT 1 FROM prefixes p
                     WHERE p.user_asn_id = a.id AND p.route_active
                       AND p.country_code IS NOT NULL) AS printable
       FROM user_asns a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN feed_pointers fp ON fp.user_asn_id = a.id
       LEFT JOIN feed_versions v
              ON v.user_asn_id = a.id AND v.id = fp.version_id
             AND v.state = 'successful'
      WHERE a.id = $1 AND (${recordAuthority})`,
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
  private readonly overviews: PostgresPrefixOverviews;
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly pool: Pool,
    private readonly files: FeedContentStore,
    options: { lockTimeoutMs?: number } = {},
  ) {
    const lockTimeoutMs = options.lockTimeoutMs ?? defaultLockTimeoutMs;
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1)
      throw new Error(
        "The draft-mark lock timeout must be a positive integer.",
      );
    this.lockTimeoutMs = lockTimeoutMs;
    this.overviews = new PostgresPrefixOverviews(pool);
  }

  /**
   * Settles the mark after a sync and answers whether the record is a draft now.
   * It never throws, because the sync that asks has already succeeded: a fault of
   * its own is logged and answered as a draft.
   */
  async settle(asnId: string): Promise<boolean> {
    try {
      for (let comparison = 1; ; comparison++) {
        const seen = await readState(this.pool, asnId);
        // Deleted, moderated or owner disabled/deleted since the sync: leave untouched.
        if (!seen) return true;
        // Never published: it waits as soon as it has a line to publish.
        if (seen.version_id === null) return seen.printable;
        // Imported, and never published here since: it stays a draft until its
        // first real publish proves the bytes (ADR migration-records-pending).
        if (seen.version_input_revision === null && !seen.proven) return true;
        const comparisonResult = await this.wouldServeTheSame(
          asnId,
          seen.version_id,
        );
        const draft = await this.write(
          asnId,
          seen,
          comparisonResult,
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
   * lines does not matter. Treats an unresolved related sub-prefix or any
   * calculation/file error as "cannot compare" (`same: false` / `ok: false`).
   */
  private async wouldServeTheSame(
    asnId: string,
    versionId: string,
  ): Promise<Comparison> {
    try {
      const served = await this.files.readFeedVersion(versionId);
      if (served === null) {
        report("compare_failed", "file_missing");
        return { ok: false };
      }
      const next = await nextFeedLines(this.pool, asnId);
      if (next.unresolvedRelated) {
        report("compare_failed", "unresolved_related_prefix");
        return {
          ok: true,
          same: false,
          ownIpv4: next.ownIpv4,
          overviewFingerprint: next.overviewFingerprint,
        };
      }
      const { additions, removals } = diffLines(next.lines, toLines(served));
      return {
        ok: true,
        same: additions.length === 0 && removals.length === 0,
        ownIpv4: next.ownIpv4,
        overviewFingerprint: next.overviewFingerprint,
      };
    } catch (error) {
      report("compare_failed", faultCode(error));
      return { ok: false };
    }
  }

  /**
   * Makes the mark say what the comparison found, and answers whether the record
   * is a draft. `null` when the record, its served version or `prefix_overviews`
   * moved since `seen`, so the comparison was about something else; on the last
   * attempt logs `retries_exhausted` and spares a freshly published clean version
   * while conservatively marking concurrent edits or cache churn as draft.
   */
  private async write(
    asnId: string,
    seen: MarkState,
    comparison: Comparison,
    last: boolean,
  ): Promise<boolean | null> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('lock_timeout', $1, true)", [
        `${this.lockTimeoutMs}ms`,
      ]);
      // The lock every other writer of the record takes. The state is read again
      // in a statement of its own: one that both waited for the lock and joined
      // would still see the other tables as they were before the wait.
      await client.query("SELECT 1 FROM user_asns WHERE id = $1 FOR UPDATE", [
        asnId,
      ]);
      const now = await readState(client, asnId);
      if (!now) {
        await client.query("ROLLBACK");
        return true;
      }
      let overviewsMoved = false;
      if (comparison.ok) {
        const currentOverviews = await this.overviews.snapshot(
          comparison.ownIpv4,
          client,
        );
        overviewsMoved =
          currentOverviews.fingerprint !== comparison.overviewFingerprint;
      }
      const comparable = unmoved(seen, now) && !overviewsMoved;
      if (!comparable && !last) {
        await client.query("ROLLBACK");
        return null;
      }
      if (!comparable) {
        report("compare_failed", "retries_exhausted");
        // Another tab just published a fresh version matching the current
        // annotations (or finished `completeUnchanged` without overview churn):
        // do not bump `revision`, invalidate a newly queued job, or revert it to
        // a fake draft.
        const freshPublish =
          now.version_input_revision === now.input_revision &&
          ((now.version !== null &&
            now.version === now.latest_version &&
            now.latest_version > seen.latest_version) ||
            (now.version_id === seen.version_id &&
              seen.version_input_revision !== seen.input_revision &&
              !overviewsMoved));
        if (freshPublish) {
          await client.query("ROLLBACK");
          return false;
        }
      }
      const draft = !comparison.ok || !comparison.same || !comparable;
      if (!draft) {
        if (now.version_input_revision !== now.input_revision) {
          // Clearing a draft allocates a fresh `input_revision` (never bumping
          // `revision`, so an in-flight publish is unaffected) so two versions
          // with different bytes never end up sharing the same `input_revision`.
          const bumped = await client.query<{ input_revision: number }>(
            `UPDATE user_asns
                SET input_revision = input_revision + 1
              WHERE id = $1
              RETURNING input_revision`,
            [asnId],
          );
          await client.query(
            `UPDATE feed_versions SET input_revision = $2 WHERE id = $1`,
            [now.version_id, bumped.rows[0].input_revision],
          );
        }
      } else if (now.version_input_revision === now.input_revision) {
        // Not a draft yet. Both counters move, as in every write of feed input, so
        // a publish accepted before this one ends `stale`. A record that is a draft
        // already is left alone: a publish of that change may be running.
        await client.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [asnId],
        );
      }
      await client.query("COMMIT");
      return draft;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      client.release(broken ? true : undefined);
    }
  }
}
