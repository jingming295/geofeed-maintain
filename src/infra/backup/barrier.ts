import type { PoolClient } from "pg";

// AD-16's barrier, in one module: one row, held by at most one backup, taken by a
// conditional update and expiring on its own. Everything that could otherwise
// disagree about "is a backup running" asks this file:
//
// - the backup takes it (and writes its run row in the same statement, so
//   `backup_runs.state = 'running'` cannot exist without a window),
// - the collector locks the same row and deletes nothing while a live holder
//   exists, so a file cannot be collected between the dump and the copy,
// - a run that finds it expired cannot be marked successful, so an overrun is
//   reported as `expired` instead of passing as a backup.
//
// The delete side locks the row (`FOR UPDATE`) before reading it, which is also
// how it waits for an in-flight backup to finish: the backup's acquiring update
// needs that lock, so the collector's "no live holder" decision and its deletions
// are one serialized step against the backup's "I am the holder now".

export const barrierKey = "global";

/**
 * The singleton row is absent: the schema predates this command. Its own type so
 * a caller can say "run pg:migrate" for this case only, and let a connection,
 * lock or permission failure surface as itself.
 */
export class BarrierMissingError extends Error {
  constructor() {
    super(
      "The backup barrier row is missing; run npm run pg:migrate before this command.",
    );
    this.name = "BarrierMissingError";
  }
}

/** The window a run holds; copied onto its `backup_runs` row. */
export type BarrierWindow = { acquiredAt: Date; expiresAt: Date };

export type BarrierState = {
  holder: string | null;
  expiresAt: Date | null;
  /** The holder has not expired, i.e. deletions must wait. */
  live: boolean;
};

type Queryable = Pick<PoolClient, "query">;

/**
 * Takes the barrier and registers the run in one statement. `null` means another
 * backup holds an unexpired barrier: nothing was written, because the INSERT
 * selects from the UPDATE's own `RETURNING`, so a busy attempt leaves no row that
 * claims to be running.
 */
export async function beginBackupRun(
  client: Queryable,
  runId: string,
  ttlSeconds: number,
): Promise<BarrierWindow | null> {
  const result = await client.query<{ acquiredAt: Date; expiresAt: Date }>(
    `WITH acquired AS (
       UPDATE backup_barrier
          SET holder = $1::uuid,
              acquired_at = clock_timestamp(),
              expires_at = clock_timestamp() + make_interval(secs => $2::double precision)
        WHERE key = $3
          AND (holder IS NULL OR expires_at <= clock_timestamp())
       RETURNING acquired_at, expires_at
     )
     INSERT INTO backup_runs (id, state, barrier_acquired_at, barrier_expires_at)
     SELECT $1::uuid, 'running', acquired_at, expires_at FROM acquired
     RETURNING barrier_acquired_at AS "acquiredAt",
               barrier_expires_at AS "expiresAt"`,
    [runId, ttlSeconds, barrierKey],
  );
  return result.rows[0] ?? null;
}

/**
 * Marks the run successful only while this run still holds an unexpired barrier.
 * `false` is not a race to retry: the dump's point in time is no longer covered by
 * the barrier, so the run is reported as `expired` (the caller removes the
 * directory it had just published).
 */
export async function completeBackupRun(
  client: Queryable,
  runId: string,
  details: {
    directory: string;
    dumpSha256: string;
    dumpBytes: number;
    manifestDigest: string;
    versionCount: number;
    fileCount: number;
    totalBytes: number;
  },
): Promise<boolean> {
  const result = await client.query(
    `UPDATE backup_runs r
        SET state = 'succeeded', finished_at = clock_timestamp(),
            directory = $2, dump_sha256 = $3, dump_bytes = $4,
            manifest_digest = $5, version_count = $6, file_count = $7,
            total_bytes = $8
      WHERE r.id = $1 AND r.state = 'running'
        AND EXISTS (
          SELECT 1 FROM backup_barrier b
           WHERE b.key = $9 AND b.holder = $1
             AND b.expires_at > clock_timestamp()
        )`,
    [
      runId,
      details.directory,
      details.dumpSha256,
      details.dumpBytes,
      details.manifestDigest,
      details.versionCount,
      details.fileCount,
      details.totalBytes,
      barrierKey,
    ],
  );
  return result.rowCount === 1;
}

/** Terminal failure, with whatever the run managed to measure before it stopped. */
export async function failBackupRun(
  client: Queryable,
  runId: string,
  code: "busy" | "dump_failed" | "corrupt" | "aborted" | "expired",
  details: {
    dumpSha256?: string;
    dumpBytes?: number;
    versionCount?: number;
    fileCount?: number;
    totalBytes?: number;
  } = {},
): Promise<void> {
  await client.query(
    `UPDATE backup_runs
        SET state = 'failed', failure_code = $2, finished_at = clock_timestamp(),
            dump_sha256 = coalesce($3::text, dump_sha256),
            dump_bytes = coalesce($4::bigint, dump_bytes),
            version_count = coalesce($5::integer, version_count),
            file_count = coalesce($6::integer, file_count),
            total_bytes = coalesce($7::bigint, total_bytes)
      WHERE id = $1 AND state = 'running'`,
    [
      runId,
      code,
      details.dumpSha256 ?? null,
      details.dumpBytes ?? null,
      details.versionCount ?? null,
      details.fileCount ?? null,
      details.totalBytes ?? null,
    ],
  );
}

/**
 * Frees the barrier only if this run still holds it: a run whose window expired
 * and was taken over must not free the new holder's barrier.
 */
export async function releaseBarrier(
  client: Queryable,
  runId: string,
): Promise<void> {
  await client.query(
    `UPDATE backup_barrier
        SET holder = NULL, acquired_at = NULL, expires_at = NULL
      WHERE key = $1 AND holder = $2`,
    [barrierKey, runId],
  );
}

/**
 * The delete-side check, taken inside the collector's transaction: the row lock
 * is what excludes a backup acquiring the barrier while files are being removed.
 * `live` is decided by the database clock, never the process's.
 */
export async function lockBarrier(client: Queryable): Promise<BarrierState> {
  const result = await client.query<{
    holder: string | null;
    expiresAt: Date | null;
    live: boolean;
  }>(
    `SELECT holder, expires_at AS "expiresAt",
            holder IS NOT NULL AND expires_at > clock_timestamp() AS live
       FROM backup_barrier
      WHERE key = $1
        FOR UPDATE`,
    [barrierKey],
  );
  const row = result.rows[0];
  if (!row) throw new BarrierMissingError();
  return row;
}

/** The same state without a lock, for reports written by a holder or a reader. */
export async function barrierState(client: Queryable): Promise<BarrierState> {
  const result = await client.query<{
    holder: string | null;
    expiresAt: Date | null;
    live: boolean;
  }>(
    `SELECT holder, expires_at AS "expiresAt",
            holder IS NOT NULL AND expires_at > clock_timestamp() AS live
       FROM backup_barrier WHERE key = $1`,
    [barrierKey],
  );
  return result.rows[0] ?? { holder: null, expiresAt: null, live: false };
}
