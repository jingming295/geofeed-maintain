import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../db/client";
import { readPostgresConfig, type PostgresConfig } from "../db/config";
import { FileFeedStore } from "../feed-store/file-store";
import { feedStorageRoot } from "../feed-store/root";
import {
  barrierState,
  beginBackupRun,
  completeBackupRun,
  failBackupRun,
  releaseBarrier,
  type BarrierWindow,
} from "./barrier";
import {
  PostgresToolError,
  runPostgresTool,
  toolEnvironment,
} from "./postgres-tools";

// FR24/AD-16's same-host backup, as one run:
//
//   take the barrier → pg_dump → copy exactly the files that dump serves → write
//   a manifest with one sha256 per artefact → verify every hash from disk →
//   publish by renaming a fresh directory into place → mark the run successful →
//   release the barrier.
//
// Every step is ordered so that a failure leaves the previous backup untouched:
// the run works in `.staging-<runId>` and only renames it after the hashes match,
// a failed run removes its own staging directory and marks its row `failed`, and
// a run that outlived its barrier publishes nothing and is marked `expired`
// rather than successful — the bytes being fine does not make a backup that
// nothing excluded deletion for.
//
// The version set is read in the dump's own snapshot, so it is exactly the set the
// dump names. Read afterwards it could miss some: an account that is erased while
// the dump is taken takes its version rows with it (ticket 10). Their files are
// still there to copy, because the collector removes none while the barrier is
// held.

export const backupSchemaVersion = 2;

/** The longest window a run may hold; the run itself decides nothing longer. */
export const defaultBarrierSeconds = 3_600;

export type BackupFailureCode =
  "busy" | "dump_failed" | "corrupt" | "aborted" | "expired";

/** Fixed wording only: a failure message never carries a driver or tool detail. */
export class BackupError extends Error {
  constructor(
    readonly code: BackupFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

export type ManifestEntry = { path: string; sha256: string; bytes: number };

export type BackupManifest = {
  schemaVersion: number;
  runId: string;
  /** When the dump finished: the recoverable point in time, in UTC. */
  createdAt: string;
  /** The source database's name, never its host, role or URL. */
  database: string;
  barrier: { acquiredAt: string; expiresAt: string };
  dump: ManifestEntry;
  versions: Array<ManifestEntry & { id: string; contentSha256: string }>;
  counts: { versions: number; files: number; bytes: number };
  /**
   * The takedown state this backup was taken with. The drill compares these
   * against the restored rows: a pointer can be internally consistent while a
   * restored copy has lost a block or a disabled account, and only a recorded
   * expectation can see that.
   */
  takedown: {
    deletedUsers: number;
    disabledUsers: number;
    deletedRecords: number;
    blockedRecords: number;
  };
  /**
   * The identity material this backup was taken with, as two counts. Read with
   * the takedown counts inside the snapshot the dump itself uses, so a login or a
   * logout landing afterwards is in neither and cannot fail a healthy drill.
   */
  identity: { sessions: number; passkeys: number };
  /** One digest over every artefact, in the order the manifest lists them. */
  digest: string;
};

export type BackupReport = {
  schemaVersion: number;
  runId: string;
  state: "succeeded" | "failed";
  failure: BackupFailureCode | null;
  message: string | null;
  directory: string | null;
  dump: { path: string; sha256: string; bytes: number } | null;
  manifest: { digest: string; createdAt: string } | null;
  counts: { versions: number; files: number; bytes: number };
  barrier: { acquiredAt: string; expiresAt: string } | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
};

export type BackupOptions = {
  pool?: Pool;
  storageRoot?: string;
  backupDir?: string;
  /**
   * Runs right after the snapshot is exported, before anything is read in it.
   * The only caller is the test suite, which writes and erases here to show that
   * the counts, the version list and the dump all read that one snapshot.
   */
  beforeDump?: (context: { pool: Pool; snapshot: string }) => Promise<void>;
  /**
   * Runs after the dump and the copies, before the hashes are verified against
   * the manifest. The only caller is the test suite, which needs a copy to be
   * altered (or the barrier to expire) inside a run it cannot otherwise reach.
   */
  beforeVerification?: (context: {
    staging: string;
    pool: Pool;
    runId: string;
  }) => Promise<void>;
};

export const dumpFileName = "database.dump";
export const manifestFileName = "manifest.json";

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
    throw new BackupError(
      "aborted",
      `${name} must be an integer in ${min}..${max}.`,
    );
  return value;
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** A file's digest, streamed: a dump can be larger than the heap should hold. */
async function hashFile(file: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

/**
 * The ordered multi-input digest `legacy-sqlite.ts` uses for the legacy copy:
 * each artefact contributes its path, its length and its digest in a fixed order,
 * so two different sets cannot share one digest.
 */
export function artefactDigest(entries: ManifestEntry[]): string {
  const digest = createHash("sha256");
  for (const entry of entries) {
    digest.update(`${entry.path}\0${entry.bytes}\0`, "utf8");
    digest.update(entry.sha256, "utf8");
  }
  return digest.digest("hex");
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `20261027T031500Z`, the stamp the published directory is named after. */
function stamp(at: Date): string {
  return at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

type VersionRow = {
  id: string;
  content_sha256: string;
  byte_size: number;
};

export type TakedownCounts = BackupManifest["takedown"];

/** Anything that can run a query: the pool, or the snapshot's transaction. */
type Queryable = Pick<PoolClient, "query">;

/**
 * What the takedown gates currently hold, as four counts: account deletion,
 * account disablement, record deletion and the record-level block. Read inside
 * the exported snapshot the dump also uses, so the counts and the dump describe
 * one instant; a takedown landing after that instant is in neither, and the drill
 * stays the authority on what the backup actually contains.
 */
async function takedownCounts(client: Queryable): Promise<TakedownCounts> {
  const result = await client.query<TakedownCounts>(
    `SELECT
       (SELECT count(*) FROM users WHERE deleted_at IS NOT NULL)::int AS "deletedUsers",
       (SELECT count(*) FROM users WHERE status = 'disabled')::int AS "disabledUsers",
       (SELECT count(*) FROM user_asns WHERE deleted_at IS NOT NULL)::int AS "deletedRecords",
       (SELECT count(*) FROM user_asns WHERE moderation_block)::int AS "blockedRecords"`,
  );
  return result.rows[0];
}

export type IdentityCounts = BackupManifest["identity"];

/**
 * How many sessions and passkeys the dump should contain. The drill compares the
 * restored rows with these numbers, so a copy that lost a session row or a
 * registered key cannot pass as recovered just because every pointer still
 * serves bytes. Read from the same exported snapshot as the dump: a login or a
 * logout that lands between the two would otherwise make a healthy backup fail
 * the drill.
 */
async function identityCounts(client: Queryable): Promise<IdentityCounts> {
  const result = await client.query<IdentityCounts>(
    `SELECT
       (SELECT count(*) FROM sessions)::int AS "sessions",
       (SELECT count(*) FROM passkey_credentials)::int AS "passkeys"`,
  );
  return result.rows[0];
}

/**
 * The versions this dump serves: every `successful` row, plus anything a pointer
 * names (which the read gate only ever points at a `successful` version, but the
 * query does not assume it). `deleting` and `staged` rows are not backed up: the
 * first is already garbage, the second is a reservation inside another
 * transaction and has no bytes. Read from the same exported snapshot as the dump,
 * so an account erased meanwhile cannot leave the dump naming files the backup
 * does not hold.
 */
async function referencedVersions(client: Queryable): Promise<VersionRow[]> {
  const result = await client.query<VersionRow>(
    `SELECT v.id, v.content_sha256, v.byte_size
       FROM feed_versions v
      WHERE v.state = 'successful'
         OR EXISTS (SELECT 1 FROM feed_pointers p WHERE p.version_id = v.id)
      ORDER BY v.user_asn_id, v.version, v.id`,
  );
  return result.rows;
}

async function dumpDatabase(
  config: PostgresConfig,
  target: string,
  snapshot: string,
): Promise<void> {
  // The dump runs in its own transaction, but against the snapshot exported by
  // the caller: `pg_dump --snapshot` imports that snapshot instead of taking a
  // fresh one, so the archive is exactly the instant the counts were read at.
  // The barrier — not the dump — is what keeps the files it names from being
  // collected underneath it.
  try {
    await runPostgresTool(
      "pg_dump",
      ["--format=custom", "--snapshot", snapshot, "--file", target],
      toolEnvironment(config),
      "pg_dump could not dump the database; check the role's read access and that the server is reachable.",
    );
  } catch (error) {
    if (error instanceof PostgresToolError && error.reason === "missing")
      throw new BackupError("dump_failed", error.message);
    throw new BackupError(
      "dump_failed",
      error instanceof PostgresToolError
        ? error.message
        : "pg_dump could not dump the database.",
    );
  }
  await chmod(target, 0o600);
}

export async function verifyBackupArtefacts(
  directory: string,
  manifest: BackupManifest,
): Promise<void> {
  for (const entry of [manifest.dump, ...manifest.versions]) {
    const file = join(directory, entry.path);
    let actual: string;
    try {
      const info = await stat(file);
      if (info.size !== entry.bytes)
        throw new BackupError(
          "corrupt",
          `${entry.path} does not match the manifest: size differs.`,
        );
      actual = await hashFile(file);
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(
        "corrupt",
        `${entry.path} does not match the manifest: the file could not be read.`,
      );
    }
    if (actual !== entry.sha256)
      throw new BackupError(
        "corrupt",
        `${entry.path} does not match the manifest: hash differs.`,
      );
  }
  if (artefactDigest([manifest.dump, ...manifest.versions]) !== manifest.digest)
    throw new BackupError("corrupt", "The manifest digest does not match.");
}

/**
 * One backup run. Never writes to the source database beyond its own barrier and
 * run rows, never overwrites or prunes a directory it did not create, and never
 * marks a run successful without a live barrier and matching hashes.
 */
export async function runBackup(
  env: Record<string, string | undefined> = process.env,
  options: BackupOptions = {},
): Promise<BackupReport> {
  const startedAt = new Date();
  const config = readPostgresConfig(env, "migration");
  const backupDir = resolve(
    options.backupDir ?? (env.BACKUP_DIR?.trim() || "./backups"),
  );
  const storageRoot = options.storageRoot ?? feedStorageRoot(env);
  const barrierSeconds = integer(
    env,
    "BACKUP_BARRIER_SECONDS",
    defaultBarrierSeconds,
    60,
    86_400,
  );
  const runId = randomUUID();
  const pool = options.pool ?? createPostgresPool(config);
  const ownsPool = options.pool === undefined;

  let window: BarrierWindow | null = null;
  let directory: string | null = null;
  let manifest: BackupManifest | null = null;
  let dump: { path: string; sha256: string; bytes: number } | null = null;
  let counts = { versions: 0, files: 0, bytes: 0 };
  let failure: { code: BackupFailureCode; message: string } | null = null;
  const staging = join(backupDir, `.staging-${runId}`);

  try {
    try {
      window = await beginBackupRun(pool, runId, barrierSeconds);
    } catch (error) {
      // A collector holds the barrier row while it deletes files, so this
      // statement waits on that lock and the pool's lock_timeout can expire. That
      // is the same "someone else is in there" the docs promise as `busy`, not an
      // aborted run.
      if ((error as { code?: unknown }).code === "55P03")
        throw new BackupError(
          "busy",
          "Another process holds the GC barrier; nothing was read and no run was recorded.",
        );
      throw error;
    }
    if (!window)
      throw new BackupError(
        "busy",
        "Another backup holds the GC barrier; nothing was read and no run was recorded.",
      );

    // A fresh directory per run: the published tree only ever contains renamed
    // directories, so an interrupted run leaves nothing that looks like a backup.
    await mkdir(staging, { recursive: true, mode: 0o700 });

    const dumpPath = join(staging, dumpFileName);
    // Counts, versions and dump from one exported snapshot: the manifest's
    // expectations and the archive it describes are the same instant, so a login,
    // a logout, a takedown or an erased account that lands in between is in
    // neither and cannot make a healthy backup fail the drill. The transaction has
    // to stay open while pg_dump runs, which is why the pool's idle-in-transaction
    // timeout is lifted for it.
    const exporter = await pool.connect();
    let takedown: TakedownCounts;
    let identity: IdentityCounts;
    let named: VersionRow[];
    try {
      await exporter.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await exporter.query("SET LOCAL idle_in_transaction_session_timeout = 0");
      const snapshot = (
        await exporter.query<{ id: string }>(
          "SELECT pg_export_snapshot() AS id",
        )
      ).rows[0].id;
      if (options.beforeDump) await options.beforeDump({ pool, snapshot });
      takedown = await takedownCounts(exporter);
      identity = await identityCounts(exporter);
      named = await referencedVersions(exporter);
      await dumpDatabase(config, dumpPath, snapshot);
      await exporter.query("COMMIT");
    } catch (error) {
      await exporter.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      exporter.release();
    }
    const dumpAt = new Date();
    const dumpBytes = (await stat(dumpPath)).size;
    dump = {
      path: dumpFileName,
      sha256: await hashFile(dumpPath),
      bytes: dumpBytes,
    };

    const source = new FileFeedStore(storageRoot);
    const copies = new FileFeedStore(join(staging, "feed"));
    const versions: BackupManifest["versions"] = [];
    for (const row of named) {
      const bytes = await source.readFeedVersion(row.id);
      if (!bytes)
        throw new BackupError(
          "corrupt",
          `feed version ${row.id} is marked successful but has no file; the backup names a version it cannot restore.`,
        );
      const digest = sha256(bytes);
      if (digest !== row.content_sha256)
        throw new BackupError(
          "corrupt",
          `feed version ${row.id} does not match its recorded digest; the store is damaged.`,
        );
      await copies.writeFeedVersion(row.id, bytes);
      versions.push({
        id: row.id,
        contentSha256: row.content_sha256,
        path: `feed/${row.id}/geofeed.csv`,
        sha256: digest,
        bytes: bytes.byteLength,
      });
    }

    const totalBytes =
      dumpBytes + versions.reduce((sum, version) => sum + version.bytes, 0);
    counts = {
      versions: versions.length,
      files: versions.length + 1,
      bytes: totalBytes,
    };
    const draft: BackupManifest = {
      schemaVersion: backupSchemaVersion,
      runId,
      createdAt: dumpAt.toISOString(),
      database: config.database,
      barrier: {
        acquiredAt: window.acquiredAt.toISOString(),
        expiresAt: window.expiresAt.toISOString(),
      },
      dump,
      versions,
      counts,
      takedown,
      identity,
      digest: "",
    };
    draft.digest = artefactDigest([draft.dump, ...draft.versions]);
    await writeFile(
      join(staging, manifestFileName),
      `${JSON.stringify(draft, null, 2)}\n`,
      { mode: 0o600 },
    );

    if (options.beforeVerification)
      await options.beforeVerification({ staging, pool, runId });

    await verifyBackupArtefacts(staging, draft);

    // The barrier must still be this run's and still live before anything is
    // published; the successful marking below repeats the check in its WHERE.
    const state = await barrierState(pool);
    if (!(state.holder === runId && state.live))
      throw new BackupError(
        "expired",
        "The barrier expired before the run finished; the bytes were verified but the run is not a successful backup.",
      );

    const name = `${stamp(dumpAt)}-${runId.slice(0, 8)}`;
    const published = join(backupDir, name);
    if (await exists(published))
      throw new BackupError(
        "aborted",
        "The backup directory for this run already exists; nothing was replaced.",
      );
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    await rename(staging, published);
    directory = published;
    manifest = draft;

    const marked = await completeBackupRun(pool, runId, {
      directory: name,
      dumpSha256: draft.dump.sha256,
      dumpBytes: draft.dump.bytes,
      manifestDigest: draft.digest,
      versionCount: counts.versions,
      fileCount: counts.files,
      totalBytes: counts.bytes,
    });
    if (!marked) {
      // Published a moment ago, and owned by this run: removing it is not
      // "pruning a backup this run did not create", and an unmarked directory
      // must not be left where a restore would trust it.
      await rm(published, { recursive: true, force: true });
      directory = null;
      throw new BackupError(
        "expired",
        "The barrier expired as the run finished; the directory was withdrawn and the run is marked failed.",
      );
    }
  } catch (error) {
    failure = {
      code: error instanceof BackupError ? error.code : "aborted",
      message:
        error instanceof BackupError
          ? error.message
          : "The backup stopped unexpectedly; nothing was published.",
    };
  } finally {
    if (window) {
      // This run's own staging directory only: a failed run leaves no directory
      // that could be mistaken for a published backup.
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (failure)
        await failBackupRun(pool, runId, failure.code, {
          dumpSha256: dump?.sha256,
          dumpBytes: dump?.bytes,
          versionCount: counts.versions,
          fileCount: counts.files,
          totalBytes: counts.bytes,
        }).catch(() => undefined);
      await releaseBarrier(pool, runId).catch(() => undefined);
    }
    if (ownsPool) await pool.end().catch(() => undefined);
  }

  const finishedAt = new Date();
  return {
    schemaVersion: backupSchemaVersion,
    runId,
    state: failure ? "failed" : "succeeded",
    failure: failure?.code ?? null,
    message: failure?.message ?? null,
    directory,
    dump,
    manifest: manifest
      ? { digest: manifest.digest, createdAt: manifest.createdAt }
      : null,
    counts,
    barrier: window
      ? {
          acquiredAt: window.acquiredAt.toISOString(),
          expiresAt: window.expiresAt.toISOString(),
        }
      : null,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  };
}

/** The manifest as the drill reads it back, before it verifies anything. */
export async function readManifest(directory: string): Promise<BackupManifest> {
  const bytes = await readFile(join(directory, manifestFileName));
  const parsed = JSON.parse(bytes.toString("utf8")) as BackupManifest;
  if (
    parsed.schemaVersion !== backupSchemaVersion ||
    !Array.isArray(parsed.versions) ||
    !parsed.dump
  )
    throw new BackupError(
      "corrupt",
      "The backup manifest has an unexpected shape.",
    );
  // The paths are what the drill joins to the directory and reads, so they are
  // checked rather than trusted: a dump named by a bare file name, and one
  // artefact per version, in the layout this backup always writes.
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const artefactPath = new RegExp(`^feed/(${uuid})/geofeed\\.csv$`);
  if (
    !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?$/.test(parsed.dump.path) ||
    !/^[0-9a-f]{64}$/.test(parsed.dump.sha256 ?? "") ||
    !/^[0-9a-f]{64}$/.test(parsed.digest ?? "") ||
    ![
      parsed.dump.bytes,
      parsed.counts?.versions,
      parsed.counts?.files,
      parsed.counts?.bytes,
      parsed.takedown?.deletedUsers,
      parsed.takedown?.disabledUsers,
      parsed.takedown?.deletedRecords,
      parsed.takedown?.blockedRecords,
      parsed.identity?.sessions,
      parsed.identity?.passkeys,
    ].every(Number.isSafeInteger) ||
    !parsed.versions.every((version) => {
      const match = artefactPath.exec(version.path);
      return (
        match !== null &&
        match[1] === version.id &&
        Number.isSafeInteger(version.bytes) &&
        /^[0-9a-f]{64}$/.test(version.sha256)
      );
    })
  )
    throw new BackupError(
      "corrupt",
      "The backup manifest names artefacts this backup could not have written.",
    );
  return parsed;
}
