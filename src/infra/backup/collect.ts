import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../db/client";
import { readPostgresConfig } from "../db/config";
import { FileFeedStore } from "../feed-store/file-store";
import { feedStorageRoot } from "../feed-store/root";
import { BarrierMissingError, lockBarrier } from "./barrier";
import { filesystemErrorMessage } from "./storage-errors";

// AD-9's collector, the only thing allowed to remove a version file:
//
//   lock the barrier row → if a live backup holds it, delete nothing and say so →
//   remove the file of every `deleting` version past its grace period and of
//   every `staged` orphan past its lease → remove every version-shaped directory
//   no `feed_versions` row names at all, past the same grace period → commit.
//
// The row lock is the whole concurrency story. A backup's acquiring update needs
// that same lock, so it either finishes before this transaction reads the row
// (and the snapshot it takes afterwards cannot contain a file deleted here) or it
// waits until these deletions have committed. Nothing is deleted for a version a
// pointer names, nothing `successful` is ever a candidate, and a `staged` row
// inside its lease is left alone: its transaction may still be about to publish.
//
// The directory sweep is for the orphans no row can describe. A worker killed
// between writing the file and committing the finish leaves a directory with no
// version row, and so does every version of an account that was erased (ticket
// 10); the row-driven scan can see neither. It is only ever a directory no row
// names, only past the grace period (so a write that is still happening is never
// touched) and never while a backup holds the barrier.

export const gcSchemaVersion = 1;

/** Fixed wording only: this module never surfaces a driver message. */
export class GcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GcError";
  }
}

/** How long a version stays readable after retention marked it `deleting`. */
export const defaultGraceSeconds = 3_600;
/** How long a `staged` reservation may stay visible before it is an orphan. */
export const defaultLeaseSeconds = 900;
/**
 * The floor for both windows, the same order as the backup barrier's own minimum:
 * a zero grace or lease would delete exactly what those windows exist to protect —
 * the freshest eviction a reader may be opening, and the reservation another
 * transaction may still be about to publish.
 */
export const minimumWindowSeconds = 60;

export type GcReport = {
  schemaVersion: number;
  at: string;
  state: "collected" | "skipped";
  reason: "backup_live" | null;
  barrier: { holder: string | null; expiresAt: string | null };
  thresholds: { graceSeconds: number; leaseSeconds: number };
  scanned: { deleting: number; staged: number; directories: number };
  deleted: Array<{
    versionId: string;
    userAsnId: string;
    state: "deleting" | "staged";
    bytes: number;
  }>;
  /**
   * The directories the row-driven scan cannot see: version-shaped names with no
   * `feed_versions` row at all. `kept` is what a row names or what is still
   * inside the grace period, so the report distinguishes "nothing to do" from
   * "everything was protected".
   */
  orphans: {
    deleted: Array<{ versionId: string; bytes: number }>;
    kept: number;
  };
  /** Candidates whose file was already gone (a previous run collected it). */
  alreadyGone: number;
  durationMs: number;
};

export type GcOptions = {
  pool?: Pool;
  storageRoot?: string;
};

type Candidate = {
  id: string;
  user_asn_id: string;
  state: "deleting" | "staged";
};

function integer(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new GcError(`${name} must be an integer in ${min}..${max}.`);
  return value;
}

async function candidates(
  client: PoolClient,
  graceSeconds: number,
  leaseSeconds: number,
): Promise<Candidate[]> {
  const result = await client.query<Candidate>(
    `SELECT v.id, v.user_asn_id, v.state
       FROM feed_versions v
      WHERE NOT EXISTS (
              SELECT 1 FROM feed_pointers p WHERE p.version_id = v.id
            )
        AND (
              (
                v.state = 'deleting'
                AND v.deleting_at IS NOT NULL
                AND v.deleting_at <= clock_timestamp()
                                    - make_interval(secs => $1::double precision)
              )
              OR (
                v.state = 'staged'
                AND v.created_at <= clock_timestamp()
                                   - make_interval(secs => $2::double precision)
              )
            )
      ORDER BY v.created_at, v.id`,
    [graceSeconds, leaseSeconds],
  );
  return result.rows;
}

async function scanCounts(
  client: PoolClient,
): Promise<{ deleting: number; staged: number }> {
  const result = await client.query<{ deleting: number; staged: number }>(
    `SELECT count(*) FILTER (WHERE state = 'deleting')::int AS deleting,
            count(*) FILTER (WHERE state = 'staged')::int AS staged
       FROM feed_versions`,
  );
  return result.rows[0] ?? { deleting: 0, staged: 0 };
}

/**
 * The directory names the sweep may remove: no `feed_versions` row names them and
 * their own modification time is past the grace period. The comparison is the
 * database's clock, like every other window in this module — the rows and the
 * files live on the same host, and taking the time from one place is what keeps
 * "outside the grace period" from meaning two different things in one run.
 */
async function unclaimedDirectories(
  client: PoolClient,
  directories: Array<{ id: string; modifiedAt: Date }>,
  graceSeconds: number,
): Promise<string[]> {
  if (directories.length === 0) return [];
  const result = await client.query<{ name: string }>(
    `SELECT d.name
       FROM unnest($1::text[], $2::timestamptz[])
              AS d(name, modified_at)
      WHERE d.modified_at <= clock_timestamp()
                           - make_interval(secs => $3::double precision)
        AND NOT EXISTS (
              SELECT 1 FROM feed_versions v WHERE v.id = d.name::uuid
            )
      ORDER BY d.modified_at, d.name`,
    [
      directories.map((entry) => entry.id),
      directories.map((entry) => entry.modifiedAt),
      graceSeconds,
    ],
  );
  return result.rows.map((row) => row.name);
}

/**
 * One collection pass. Idempotent: a file already removed simply counts as
 * `alreadyGone`, and no version row is deleted here, so a restore can still tell
 * what once existed.
 */
export async function runFeedGc(
  env: Record<string, string | undefined> = process.env,
  options: GcOptions = {},
): Promise<GcReport> {
  const startedAt = Date.now();
  const graceSeconds = integer(
    env,
    "FEED_GC_GRACE_SECONDS",
    defaultGraceSeconds,
    minimumWindowSeconds,
    2_592_000,
  );
  const leaseSeconds = integer(
    env,
    "FEED_GC_LEASE_SECONDS",
    defaultLeaseSeconds,
    minimumWindowSeconds,
    2_592_000,
  );
  const storageRoot = options.storageRoot ?? feedStorageRoot(env);
  const pool = options.pool ?? createPostgresPool(readPostgresConfig(env));
  const ownsPool = options.pool === undefined;
  const store = new FileFeedStore(storageRoot);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // This transaction spans every file deletion, which can outlast the pool's
    // 30-second idle-in-transaction timeout and would then be killed mid-pass with
    // files already removed. It is safe to lift here because the span is bounded
    // by the barrier row lock, not by inactivity: no backup can start until this
    // transaction commits or rolls back.
    await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    // Serialized against a backup's acquisition: holding this lock is what makes
    // "no live holder" true for the whole transaction, deletions included.
    let barrier;
    try {
      barrier = await lockBarrier(client);
    } catch (error) {
      // Only an absent row means the schema is old; a connection, lock or
      // permission failure must surface as itself, not as that advice.
      if (error instanceof BarrierMissingError)
        throw new GcError(error.message);
      throw error;
    }
    const scanned = await scanCounts(client);
    // Listed before the barrier decision so a skipped run still reports how much
    // there was to sweep — it just deletes nothing.
    const directories = await store.listFeedVersions();
    const reported = {
      holder: barrier.holder,
      expiresAt: barrier.expiresAt?.toISOString() ?? null,
    };
    if (barrier.live) {
      await client.query("COMMIT");
      return {
        schemaVersion: gcSchemaVersion,
        at: new Date().toISOString(),
        state: "skipped",
        reason: "backup_live",
        barrier: reported,
        thresholds: { graceSeconds, leaseSeconds },
        scanned: { ...scanned, directories: directories.length },
        deleted: [],
        orphans: { deleted: [], kept: directories.length },
        alreadyGone: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    const deleted: GcReport["deleted"] = [];
    let alreadyGone = 0;
    for (const candidate of await candidates(
      client,
      graceSeconds,
      leaseSeconds,
    )) {
      const bytes = await store.readFeedVersion(candidate.id);
      if (!bytes) {
        // A previous run removed it: nothing to delete, and counting it again
        // would report the same file as collected on every pass.
        alreadyGone += 1;
        continue;
      }
      await store.discardFeedVersion(candidate.id);
      deleted.push({
        versionId: candidate.id,
        userAsnId: candidate.user_asn_id,
        state: candidate.state,
        bytes: bytes.byteLength,
      });
    }
    // The directories no row names: a crash between the write and the commit, or
    // an erased account.
    // The candidate list came from the same transaction that holds the barrier,
    // so a backup cannot have started between the decision and these deletions.
    const orphans: GcReport["orphans"] = { deleted: [], kept: 0 };
    const unclaimed = await unclaimedDirectories(
      client,
      directories,
      graceSeconds,
    );
    orphans.kept = directories.length - unclaimed.length;
    for (const versionId of unclaimed) {
      // A directory with no file at all is still an orphan: the crash may have
      // happened before the bytes were renamed into place.
      const bytes = await store.readFeedVersion(versionId);
      await store.discardFeedVersion(versionId);
      orphans.deleted.push({ versionId, bytes: bytes?.byteLength ?? 0 });
    }
    await client.query("COMMIT");

    return {
      schemaVersion: gcSchemaVersion,
      at: new Date().toISOString(),
      state: "collected",
      reason: null,
      barrier: reported,
      thresholds: { graceSeconds, leaseSeconds },
      scanned: { ...scanned, directories: directories.length },
      deleted,
      orphans,
      alreadyGone,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // A storage failure is reported as one: "check PostgreSQL connectivity" would
    // be the wrong instruction for a full or read-only volume.
    const storage = filesystemErrorMessage(error);
    if (storage) throw new GcError(storage);
    throw error;
  } finally {
    client.release();
    if (ownsPool) await pool.end().catch(() => undefined);
  }
}
