import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../db/client";
import { readPostgresConfig, type PostgresConfig } from "../db/config";
import { dropDatabase } from "../db/drop-database";
import { recordAuthority } from "../db/feed-access";
import { FileFeedStore } from "../feed-store/file-store";
import {
  normalizeEmail,
  verifyPlainPassword,
} from "../../modules/identity/application/password";
import { decryptTotp, readMfaKeys, type MfaKeys } from "../security/totp";
import {
  PostgresToolError,
  runPostgresTool,
  toolEnvironment,
} from "./postgres-tools";
import {
  readManifest,
  verifyBackupArtefacts,
  type BackupManifest,
} from "./snapshot";

// FR24's recovery drill: restore one published backup into a scratch database on
// the same host, prove the things a restore has to preserve, and record what was
// measured. It is a drill, not a restore: it never touches the production
// database, it drops the scratch database it created, and it makes no promise
// about how long a real recovery takes — only the duration it measured and the
// dump's own timestamp are reported.
//
// What is proven, in the order a bad backup fails:
//   1. every artefact still matches the manifest (a damaged dump stops here,
//      before a scratch database exists),
//   2. `pg_restore` accepts the dump,
//   3. the account named by DRILL_EMAIL still verifies DRILL_PASSWORD (skipped,
//      and said so, when those are unset),
//   4. every TOTP ciphertext still decrypts under the recovered key set,
//   5. the restored copy holds as many sessions and passkeys as the manifest
//      recorded, so a lost session table or a lost key registration is a failure
//      rather than an invisible gap,
//   6. ownership is intact (no record, prefix, version, dictionary row or pointer
//      without its owner, and no prefix whose owner is not its record's),
//   7. takedown state is consistent (no pointer names a version the read gate
//      would refuse),
//   8. every pointer's bytes are present, and match both the manifest and the
//      version row,
//   9. the restoring role can still read and write the restored database, which
//      a restore into the wrong role would silently break.
//
// The drill refuses to run at all if the scratch database it was about to create
// is the source database: the one write it can never risk is the one that lands
// on production.

export const drillSchemaVersion = 1;

export type DrillFailureCode =
  | "invalid_input"
  | "unreadable"
  | "scratch_failed"
  | "restore_failed"
  | "login_failed"
  | "mfa_unavailable"
  | "access_failed"
  | "mismatch"
  | "cleanup_failed";

export class DrillError extends Error {
  constructor(
    readonly code: DrillFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "DrillError";
  }
}

export type DrillCheckState = "verified" | "skipped" | "none" | "failed";

export type DrillReport = {
  schemaVersion: number;
  state: "succeeded" | "failed";
  failure: DrillFailureCode | null;
  message: string | null;
  backup: {
    directory: string;
    runId: string | null;
    /** The dump's timestamp: the point in time this backup recovers to. */
    pointInTime: string | null;
    dumpSha256: string | null;
    versions: number;
  };
  restore: {
    database: string | null;
    dropped: boolean;
    files: number;
    storageRemoved: boolean;
    durationMs: number | null;
  };
  checks: {
    manifest: { state: DrillCheckState; files: number; bytes: number };
    login: {
      state: DrillCheckState;
      email: string | null;
      accountStatus: string | null;
    };
    mfa: { state: DrillCheckState; credentials: number; decrypted: number };
    /** Restored sessions and passkeys against the manifest's own counts. */
    identity: {
      state: DrillCheckState;
      sessions: number;
      passkeys: number;
      differs: string[];
    };
    ownership: {
      users: number;
      records: number;
      orphans: number;
      /** Prefixes whose `user_id` is not their record's owner. */
      ownerMismatch: number;
    };
    takedown: {
      pointers: number;
      served: number;
      withheld: number;
      inconsistent: number;
      /** The restored rows, which the manifest's counts must equal. */
      deletedUsers: number;
      disabledUsers: number;
      deletedRecords: number;
      blockedRecords: number;
      /** Which of those counts (if any) differ from the manifest. */
      differs: string[];
    };
    pointer: {
      pointers: number;
      verified: number;
      missing: number;
      mismatched: number;
    };
    /** The restoring role's own read and write, on the restored copy. */
    access: { state: DrillCheckState; read: boolean; write: boolean };
  };
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  notes: string[];
};

export type DrillOptions = {
  /** The published backup directory; otherwise `BACKUP_DRILL_DIR`. */
  directory?: string;
  /** A pool on the server the scratch database is created on. */
  pool?: Pool;
  /**
   * In-process test hook: names the scratch database. It exists so the guard that
   * refuses to restore over the source can be exercised; it is never read from
   * the environment, and the guard runs before anything is created.
   */
  scratchName?: string;
};

/** The recovery limits this record may not exceed. */
export const drillNotes = [
  "The duration above is this drill's own measurement on this host, not an RPO or RTO commitment.",
  "The recoverable point in time is the dump's timestamp; anything written after it is not in this backup.",
] as const;

/**
 * The same server, the scratch database's name. Only the database is rewritten:
 * host, port, role, TLS mode and the credential all stay the ones the environment
 * names, so the drill cannot silently restore onto another machine.
 */
export function scratchConfig(
  config: PostgresConfig,
  database: string,
): PostgresConfig {
  const url = new URL("postgresql:///");
  url.hostname = config.host.includes(":") ? `[${config.host}]` : config.host;
  url.port = String(config.port);
  if (config.user) url.username = config.user;
  if (config.password) url.password = config.password;
  url.pathname = `/${database}`;
  if (config.ssl) url.searchParams.set("sslmode", "verify-full");
  return { ...config, database, connectionString: url.toString() };
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

type LoginCheck = DrillReport["checks"]["login"];
type MfaCheck = DrillReport["checks"]["mfa"];

async function checkLogin(
  pool: Pool,
  env: Record<string, string | undefined>,
): Promise<LoginCheck> {
  const rawEmail = env.DRILL_EMAIL?.trim();
  const password = env.DRILL_PASSWORD;
  if (!rawEmail || !password)
    return { state: "skipped", email: rawEmail ?? null, accountStatus: null };
  const email = normalizeEmail(rawEmail);
  const row = (
    await pool.query<{
      password_hash: string;
      credential_scheme: string;
      status: string;
    }>(
      "SELECT password_hash, credential_scheme, status FROM users WHERE email = $1",
      [email],
    )
  ).rows[0];
  if (!row) return { state: "failed", email, accountStatus: null };
  const verified = await verifyPlainPassword(password, {
    passwordHash: row.password_hash,
    credentialScheme: row.credential_scheme as
      "argon2id" | "legacy_double_sha256" | "argon2id_sha256",
  });
  return {
    state: verified ? "verified" : "failed",
    email,
    accountStatus: row.status,
  };
}

async function checkMfa(
  pool: Pool,
  env: Record<string, string | undefined>,
): Promise<{ check: MfaCheck; keysUnavailable: boolean }> {
  const rows = (
    await pool.query<{
      id: string;
      user_id: string;
      key_id: string;
      ciphertext: string;
    }>(
      "SELECT id, user_id, key_id, ciphertext FROM mfa_credentials ORDER BY user_id, id",
    )
  ).rows;
  if (rows.length === 0)
    return {
      check: { state: "none", credentials: 0, decrypted: 0 },
      keysUnavailable: false,
    };
  let keys: MfaKeys;
  try {
    keys = readMfaKeys(env);
  } catch {
    return {
      check: { state: "failed", credentials: rows.length, decrypted: 0 },
      keysUnavailable: true,
    };
  }
  let decrypted = 0;
  for (const row of rows) {
    try {
      // The AAD binds the ciphertext to this account and this factor, so a row
      // that survived while the key set did not decrypts nowhere else either.
      decryptTotp(keys, row.user_id, row.id, row.key_id, row.ciphertext);
      decrypted += 1;
    } catch {
      // Counted, not thrown: the report says how many still open.
    }
  }
  return {
    check: {
      state: decrypted === rows.length ? "verified" : "failed",
      credentials: rows.length,
      decrypted,
    },
    keysUnavailable: false,
  };
}

async function checkOwnership(pool: Pool): Promise<{
  users: number;
  records: number;
  orphans: number;
  ownerMismatch: number;
}> {
  const row = (
    await pool.query<{
      users: number;
      records: number;
      orphans: number;
      ownerMismatch: number;
    }>(
      `SELECT
         (SELECT count(*) FROM users)::int AS users,
         (SELECT count(*) FROM user_asns)::int AS records,
         (
           (SELECT count(*) FROM user_asns a
              LEFT JOIN users u ON u.id = a.user_id WHERE u.id IS NULL)
         + (SELECT count(*) FROM prefixes p
              LEFT JOIN user_asns a ON a.id = p.user_asn_id WHERE a.id IS NULL)
         + (SELECT count(*) FROM feed_versions v
              LEFT JOIN user_asns a ON a.id = v.user_asn_id WHERE a.id IS NULL)
         + (SELECT count(*) FROM feed_pointers p
              LEFT JOIN user_asns a ON a.id = p.user_asn_id WHERE a.id IS NULL)
         + (SELECT count(*) FROM cities c
              LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL)
         + (SELECT count(*) FROM zipcodes z
              LEFT JOIN users u ON u.id = z.user_id WHERE u.id IS NULL)
         )::int AS orphans,
         -- A prefix row belongs to an account and to a record; a restore that
         -- joined them wrongly leaves both rows present and only this comparison
         -- can see it. The current schema's composite key keeps them equal, so
         -- this is what catches a copy restored from before that key existed (or
         -- one whose constraint was dropped on the way): corruption, not a state
         -- any write path can produce.
         (SELECT count(*) FROM prefixes p
            JOIN user_asns a ON a.id = p.user_asn_id
           WHERE p.user_id <> a.user_id)::int AS "ownerMismatch"`,
    )
  ).rows[0];
  return row;
}

async function checkIdentity(
  pool: Pool,
  manifest: BackupManifest,
): Promise<DrillReport["checks"]["identity"]> {
  const row = (
    await pool.query<{ sessions: number; passkeys: number }>(
      `SELECT (SELECT count(*) FROM sessions)::int AS sessions,
              (SELECT count(*) FROM passkey_credentials)::int AS passkeys`,
    )
  ).rows[0];
  const differs = (["sessions", "passkeys"] as const).filter(
    (name) => row[name] !== manifest.identity[name],
  );
  return {
    state: differs.length === 0 ? "verified" : "failed",
    sessions: row.sessions,
    passkeys: row.passkeys,
    differs: [...differs],
  };
}

/**
 * Reads, and *writes*, as the role that restored the copy. A dump restored with
 * `--no-owner` lands owned by that role; if it cannot write, the copy would serve
 * reads while every login, session and publish fails. The write is a real UPDATE
 * against a restored table inside a transaction that is rolled back: a temporary
 * table would be writable by any role with TEMP, so it would prove nothing about
 * the tables this copy actually serves. `WHERE false` touches no row and still
 * needs the UPDATE privilege, and the table is `feed_versions`, never the pointer
 * table — publishing belongs to one writer and this probe is not it.
 *
 * Exported for the suite that proves the difference: the same call against a copy
 * that refuses writes reports `write: false`.
 */
export async function checkRestoredAccess(
  pool: Pool,
): Promise<DrillReport["checks"]["access"]> {
  let read = false;
  let write = false;
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const pointers = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM feed_pointers",
    );
    read = Number.isSafeInteger(Number(pointers.rows[0]?.n));
    // A real write statement: the ACL is checked even when it can match no row,
    // so this answers "may this role write this copy" rather than "may it
    // allocate". Rolled back below, so no version row changes either.
    await client.query(
      "UPDATE feed_versions SET line_count = line_count WHERE false",
    );
    write = true;
  } catch {
    // Reported, not thrown: the report says which half failed, and the drill
    // still cleans up its scratch database on the way out.
  } finally {
    await client?.query("ROLLBACK").catch(() => undefined);
    client?.release();
  }
  return { state: read && write ? "verified" : "failed", read, write };
}

async function checkTakedown(
  pool: Pool,
  manifest: BackupManifest,
): Promise<DrillReport["checks"]["takedown"]> {
  const row = (
    await pool.query<{
      pointers: number;
      served: number;
      withheld: number;
      inconsistent: number;
      deletedUsers: number;
      disabledUsers: number;
      deletedRecords: number;
      blockedRecords: number;
    }>(
      `SELECT count(*)::int AS pointers,
              count(*) FILTER (WHERE ${recordAuthority})::int AS served,
              count(*) FILTER (WHERE NOT (${recordAuthority}))::int AS withheld,
              count(*) FILTER (
                WHERE v.state <> 'successful'
                   OR v.user_asn_id IS DISTINCT FROM p.user_asn_id
              )::int AS inconsistent,
              (SELECT count(*) FROM users WHERE deleted_at IS NOT NULL)::int
                AS "deletedUsers",
              (SELECT count(*) FROM users WHERE status = 'disabled')::int
                AS "disabledUsers",
              (SELECT count(*) FROM user_asns WHERE deleted_at IS NOT NULL)::int
                AS "deletedRecords",
              (SELECT count(*) FROM user_asns WHERE moderation_block)::int
                AS "blockedRecords"
         FROM feed_pointers p
         JOIN user_asns a ON a.id = p.user_asn_id
         JOIN users u ON u.id = a.user_id
         JOIN feed_versions v ON v.id = p.version_id`,
    )
  ).rows[0];
  // Internal consistency is not recovery: a copy that simply lost a block or a
  // disabled account still has every pointer pointing at a servable version. The
  // manifest recorded the takedown state the backup was taken with, so comparing
  // the four counts is what catches a lost flag.
  const differs = (
    [
      "deletedUsers",
      "disabledUsers",
      "deletedRecords",
      "blockedRecords",
    ] as const
  ).filter((name) => row[name] !== manifest.takedown[name]);
  return {
    pointers: row.pointers,
    served: row.served,
    withheld: row.withheld,
    inconsistent: row.inconsistent,
    deletedUsers: row.deletedUsers,
    disabledUsers: row.disabledUsers,
    deletedRecords: row.deletedRecords,
    blockedRecords: row.blockedRecords,
    differs: [...differs],
  };
}

async function checkPointerBytes(
  pool: Pool,
  manifest: BackupManifest,
  store: FileFeedStore,
): Promise<DrillReport["checks"]["pointer"]> {
  const rows = (
    await pool.query<{
      version_id: string;
      content_sha256: string | null;
      byte_size: number | null;
    }>(
      `SELECT p.version_id, v.content_sha256, v.byte_size
         FROM feed_pointers p
         LEFT JOIN feed_versions v ON v.id = p.version_id
         ORDER BY p.user_asn_id`,
    )
  ).rows;
  const entries = new Map(manifest.versions.map((v) => [v.id, v]));
  let verified = 0;
  let missing = 0;
  let mismatched = 0;
  for (const row of rows) {
    const entry = entries.get(row.version_id);
    const bytes = await store.readFeedVersion(row.version_id);
    if (!entry || !bytes || !row.content_sha256) {
      missing += 1;
      continue;
    }
    const digest = sha256(bytes);
    if (
      bytes.byteLength !== entry.bytes ||
      digest !== entry.sha256 ||
      digest !== row.content_sha256 ||
      row.byte_size !== bytes.byteLength
    )
      mismatched += 1;
    else verified += 1;
  }
  return { pointers: rows.length, verified, missing, mismatched };
}

/**
 * One drill. The scratch database and the restored files are removed before this
 * returns, whatever happened; nothing in the production database is written, and
 * an unexpected error is reported as a sanitized failure rather than as a stack.
 */
export async function runBackupDrill(
  env: Record<string, string | undefined> = process.env,
  options: DrillOptions = {},
): Promise<DrillReport> {
  const startedAt = new Date();
  const requested = options.directory ?? env.BACKUP_DRILL_DIR?.trim();
  if (!requested)
    throw new DrillError(
      "invalid_input",
      "Name the backup directory: BACKUP_DRILL_DIR, or the first argument.",
    );
  const directory = resolve(requested);
  const config = readPostgresConfig(env, "migration");
  const notes: string[] = [...drillNotes];

  const checks: DrillReport["checks"] = {
    manifest: { state: "failed", files: 0, bytes: 0 },
    login: { state: "skipped", email: null, accountStatus: null },
    mfa: { state: "skipped", credentials: 0, decrypted: 0 },
    identity: { state: "skipped", sessions: 0, passkeys: 0, differs: [] },
    ownership: { users: 0, records: 0, orphans: 0, ownerMismatch: 0 },
    takedown: {
      pointers: 0,
      served: 0,
      withheld: 0,
      inconsistent: 0,
      deletedUsers: 0,
      disabledUsers: 0,
      deletedRecords: 0,
      blockedRecords: 0,
      differs: [],
    },
    pointer: { pointers: 0, verified: 0, missing: 0, mismatched: 0 },
    access: { state: "skipped", read: false, write: false },
  };

  const admin = options.pool ?? createPostgresPool(config);
  const ownsAdmin = options.pool === undefined;
  const scratchName =
    options.scratchName ??
    `geofeed_drill_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  // The one database this command must never write to. A generated name makes a
  // collision practically impossible; the check is here because "practically" is
  // not a property a restore may rely on.
  if (scratchName === config.database)
    throw new DrillError(
      "invalid_input",
      "The drill's scratch database would be the source database; nothing was created or read.",
    );
  const scratch = scratchConfig(config, scratchName);
  const restore: DrillReport["restore"] = {
    database: null,
    dropped: false,
    files: 0,
    storageRemoved: false,
    durationMs: null,
  };
  // The files are restored through the same store the server reads with, into a
  // directory private to this drill and removed with it.
  const storage = await mkdtemp(join(tmpdir(), "geofeed-drill-"));
  const files = new FileFeedStore(storage);

  let manifest: BackupManifest | null = null;
  let failure: { code: DrillFailureCode; message: string } | null = null;
  let pool: Pool | undefined;
  let created = false;

  try {
    // 1. The artefacts first: a damaged dump fails before anything is created.
    try {
      manifest = await readManifest(directory);
      await verifyBackupArtefacts(directory, manifest);
    } catch {
      throw new DrillError(
        "unreadable",
        "The backup does not match its manifest; nothing was restored.",
      );
    }
    checks.manifest = {
      state: "verified",
      files: manifest.versions.length + 1,
      bytes: manifest.counts.bytes,
    };

    // 2. A scratch database on the same server, never over production.
    try {
      await admin.query(`CREATE DATABASE "${scratchName}"`);
      created = true;
      restore.database = scratchName;
    } catch {
      throw new DrillError(
        "scratch_failed",
        "The drill could not create its scratch database; the role named by PG_DATABASE_URL needs CREATEDB on this host.",
      );
    }

    const restoreStarted = Date.now();
    try {
      await runPostgresTool(
        "pg_restore",
        [
          "--no-owner",
          "--no-privileges",
          "--single-transaction",
          // The database *name* only: the host, role and password stay in the
          // environment, so no credential appears in `ps`.
          "--dbname",
          scratch.database,
          join(directory, manifest.dump.path),
        ],
        toolEnvironment(scratch),
        "pg_restore could not restore the dump; it may be damaged, or made by an incompatible pg_dump.",
      );
    } catch (error) {
      if (error instanceof PostgresToolError && error.reason === "missing")
        notes.push(error.message);
      throw new DrillError(
        "restore_failed",
        error instanceof PostgresToolError
          ? error.message
          : "pg_restore could not restore the dump.",
      );
    }

    // 3. The restored files, written the way the server writes a version.
    for (const entry of manifest.versions) {
      const bytes = await readFile(join(directory, entry.path));
      await files.writeFeedVersion(entry.id, bytes);
      restore.files += 1;
    }
    restore.durationMs = Date.now() - restoreStarted;

    pool = createPostgresPool(scratch);

    // 4. Login material.
    try {
      checks.login = await checkLogin(pool, env);
    } catch {
      checks.login = {
        state: "failed",
        email: env.DRILL_EMAIL?.trim() ?? null,
        accountStatus: null,
      };
    }
    if (checks.login.state === "skipped")
      notes.push(
        "DRILL_EMAIL/DRILL_PASSWORD were not set, so the login check was skipped; every other check still ran.",
      );

    // 5. MFA ciphertext under the recovered key set.
    const mfa = await checkMfa(pool, env);
    checks.mfa = mfa.check;
    if (mfa.keysUnavailable)
      notes.push(
        "IDENTITY_MFA_KEY_ID/IDENTITY_MFA_KEYS could not be read, so no TOTP ciphertext could be proven recoverable.",
      );

    // 6. Identity counts, ownership, takedown, pointer-versus-bytes and the
    // restoring role's own access.
    checks.identity = await checkIdentity(pool, manifest);
    checks.ownership = await checkOwnership(pool);
    checks.takedown = await checkTakedown(pool, manifest);
    checks.pointer = await checkPointerBytes(pool, manifest, files);
    checks.access = await checkRestoredAccess(pool);

    if (checks.login.state === "failed")
      throw new DrillError(
        "login_failed",
        "The account named by DRILL_EMAIL does not verify DRILL_PASSWORD in the restored copy.",
      );
    if (checks.mfa.state === "failed")
      throw new DrillError(
        "mfa_unavailable",
        mfa.keysUnavailable
          ? "The restored copy holds TOTP material but the MFA keys could not be read."
          : "At least one restored TOTP ciphertext did not decrypt under the configured keys.",
      );
    if (checks.identity.differs.length > 0)
      throw new DrillError(
        "mismatch",
        `The restored copy's identity material differs from the backup's: ${checks.identity.differs.join(", ")}.`,
      );
    if (checks.ownership.orphans > 0)
      throw new DrillError(
        "mismatch",
        "The restored copy has rows without an owner.",
      );
    if (checks.ownership.ownerMismatch > 0)
      throw new DrillError(
        "mismatch",
        "A restored prefix belongs to a different account than its record.",
      );
    if (checks.takedown.inconsistent > 0)
      throw new DrillError(
        "mismatch",
        "A restored pointer names a version the read gate would refuse; takedown state is inconsistent.",
      );
    if (checks.takedown.differs.length > 0)
      throw new DrillError(
        "mismatch",
        `The restored copy's takedown state differs from the backup's: ${checks.takedown.differs.join(", ")}.`,
      );
    if (checks.pointer.missing > 0 || checks.pointer.mismatched > 0)
      throw new DrillError(
        "mismatch",
        "A restored pointer's bytes are missing or do not match the manifest.",
      );
    if (checks.access.state === "failed")
      throw new DrillError(
        "access_failed",
        "The restoring role could not read and write the restored copy; it would serve reads and fail every write.",
      );
  } catch (error) {
    failure =
      error instanceof DrillError
        ? { code: error.code, message: error.message }
        : {
            code: "restore_failed",
            message:
              "The restored copy could not be inspected; nothing about it was recorded as verified.",
          };
  } finally {
    // The scratch database and the restored files never outlive the drill, not
    // even when a check above threw.
    await pool?.end().catch(() => undefined);
    if (created)
      await dropDatabase(admin, scratchName)
        .then(() => {
          restore.dropped = true;
        })
        .catch(() => undefined);
    await rm(storage, { recursive: true, force: true })
      .then(() => {
        restore.storageRemoved = true;
      })
      .catch(() => undefined);
    if (ownsAdmin) await admin.end().catch(() => undefined);
  }

  // A drill that cannot remove what it created is not a completed drill: the
  // scratch database and the restored files would be left behind, and the next
  // run would be inspecting someone else's leftovers.
  if (!failure && (!restore.storageRemoved || (created && !restore.dropped)))
    failure = {
      code: "cleanup_failed",
      message:
        "The drill could not remove its scratch database or its restored files; remove them by hand before the next drill.",
    };

  const finishedAt = new Date();
  return {
    schemaVersion: drillSchemaVersion,
    state: failure ? "failed" : "succeeded",
    failure: failure?.code ?? null,
    message: failure?.message ?? null,
    backup: {
      directory,
      runId: manifest?.runId ?? null,
      pointInTime: manifest?.createdAt ?? null,
      dumpSha256: manifest?.dump.sha256 ?? null,
      versions: manifest?.versions.length ?? 0,
    },
    restore,
    checks,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    notes,
  };
}
