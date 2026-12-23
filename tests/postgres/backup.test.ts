import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { Pool } from "pg";
import {
  beginBackupRun,
  failBackupRun,
  releaseBarrier,
} from "../../src/infra/backup/barrier";
import { GcError, runFeedGc } from "../../src/infra/backup/collect";
import {
  checkRestoredAccess,
  runBackupDrill,
} from "../../src/infra/backup/drill";
import {
  artefactDigest,
  manifestFileName,
  runBackup,
  type BackupManifest,
} from "../../src/infra/backup/snapshot";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { eraseAccount } from "../../src/infra/db/erase-account";
import { migrateConnection } from "../../src/infra/db/migrate";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { createTotp } from "../../src/infra/security/totp";
import { hashPlainPassword } from "../../src/modules/identity/application/password";

// Story 6.4 (FR24): the backup, the collector and the recovery drill against a
// real PostgreSQL server and a temporary storage root. The matrix rows are the
// subtests: a clean run, a tampered copy, an interrupted run, an expiry, a busy
// barrier, a collector with and without a live barrier, the compose command
// around a collector, and drills that succeed, skip the login, fail on a damaged
// dump and fail on bytes that disagree with the restored rows.

const rootConfig = readPostgresConfig(process.env, "test");

const password = "backup drill password";
const keyId = "backup-test";
const keys = { active: keyId, keys: { [keyId]: randomBytes(32) } };
const mfaEnvironment = {
  IDENTITY_MFA_KEY_ID: keyId,
  IDENTITY_MFA_KEYS: JSON.stringify({
    [keyId]: keys.keys[keyId].toString("base64"),
  }),
};

function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user);
  const secret = encodeURIComponent(rootConfig.password);
  const host = rootConfig.host.includes(":")
    ? `[${rootConfig.host}]`
    : rootConfig.host;
  const query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

type Database = { name: string; pool: Pool };

async function openDatabase(admin: Pool, label: string): Promise<Database> {
  const name = `geofeed_test_backup_${label}_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const pool = createPostgresPool(
    readPostgresConfig({ PG_TEST_DATABASE_URL: databaseUrl(name) }, "test"),
  );
  const client = await pool.connect();
  try {
    await migrateConnection(client);
  } catch (error) {
    client.release();
    await pool.end().catch(() => undefined);
    await dropDatabase(admin, name)
      .catch(() => undefined);
    throw error;
  }
  client.release();
  return { name, pool };
}

async function closeDatabase(admin: Pool, database: Database): Promise<void> {
  try {
    await database.pool.end();
  } finally {
    await dropDatabase(admin, database.name);
  }
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** The published directories a backup root holds, sorted. */
async function published(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

/** Every file's path, size and digest under one directory, for "untouched". */
async function treeDigest(directory: string): Promise<string> {
  const files: Array<[string, number, string]> = [];
  async function walk(current: string) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const bytes = await readFile(path);
        files.push([
          relative(directory, path).split(sep).join("/"),
          bytes.byteLength,
          sha256(bytes),
        ]);
      }
    }
  }
  await walk(directory);
  return sha256(Buffer.from(JSON.stringify(files), "utf8"));
}

type Seeded = {
  userId: string;
  email: string;
  asnId: string;
  publicId: string;
  versionIds: string[];
};

/**
 * One account with one record, two published versions (the second one current)
 * and one version retention has already evicted. The evicted version keeps its
 * file, which is exactly the file a backup must not copy and a collector may.
 */
async function seedAccount(
  pool: Pool,
  files: FileFeedStore,
  asNumber: number,
  options: { mfa?: boolean } = {},
): Promise<Seeded> {
  const email = `backup.${asNumber}@example.test`;
  const userId = (
    await pool.query(
      `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
       VALUES ($1,$2,'argon2id','active',clock_timestamp(),'email') RETURNING id`,
      [email, await hashPlainPassword(password)],
    )
  ).rows[0].id as string;
  const record = (
    await pool.query(
      "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id, public_id",
      [userId, asNumber],
    )
  ).rows[0];
  const csv = (label: string) =>
    `203.0.113.0/24,US,,${label},\n198.51.100.0/24,DE,,${label},\n`;
  const version = async (
    number: number,
    state: "successful" | "deleting",
    label: string,
    deletingAgo = "0 seconds",
  ) => {
    const bytes = Buffer.from(csv(label), "utf8");
    const id = randomUUID();
    await pool.query(
      `INSERT INTO feed_versions (id,user_asn_id,version,state,content_sha256,byte_size,line_count,deleting_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,
               CASE WHEN $4 = 'deleting' THEN clock_timestamp() - $8::interval END)`,
      [
        id,
        record.id,
        number,
        state,
        sha256(bytes),
        bytes.byteLength,
        csv(label).split("\n").filter(Boolean).length,
        deletingAgo,
      ],
    );
    await files.writeFeedVersion(id, bytes);
    return id;
  };
  const first = await version(1, "deleting", "old", "2 hours");
  const current = await version(2, "successful", "new");
  await pool.query(
    "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
    [record.id, current],
  );
  if (options.mfa) {
    const accountId = randomUUID();
    const material = createTotp(keys, userId, accountId, email);
    await pool.query(
      "INSERT INTO mfa_accounts (id,user_id,enabled) VALUES ($1,$2,true)",
      [accountId, userId],
    );
    await pool.query(
      `INSERT INTO mfa_credentials (id,user_id,key_id,ciphertext,enabled,last_verified_time_step)
       VALUES ($1,$2,$3,$4,true,1)`,
      [accountId, userId, material.keyId, material.ciphertext],
    );
  }
  return {
    userId,
    email,
    asnId: record.id as string,
    publicId: record.public_id as string,
    versionIds: [first, current],
  };
}

/** A version only direct SQL can produce: staged, with an orphaned file. */
async function seedStaged(
  pool: Pool,
  files: FileFeedStore,
  asnId: string,
  createdAgo: string,
): Promise<string> {
  const bytes = Buffer.from("198.51.100.0/24,US,,reserved,\n", "utf8");
  const id = randomUUID();
  await pool.query(
    `INSERT INTO feed_versions (id,user_asn_id,version,state,content_sha256,byte_size,line_count,created_at)
     VALUES ($1,$2,(SELECT coalesce(max(version),0)+1 FROM feed_versions WHERE user_asn_id=$2),'staged',$3,$4,$5,
             clock_timestamp() - $6::interval)`,
    [id, asnId, sha256(bytes), bytes.byteLength, 1, createdAgo],
  );
  await files.writeFeedVersion(id, bytes);
  return id;
}

const exists = async (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const runRow = async (pool: Pool, runId: string) =>
  (
    await pool.query(
      `SELECT state, failure_code, directory, dump_sha256, version_count,
              file_count, total_bytes, finished_at
         FROM backup_runs WHERE id = $1`,
      [runId],
    )
  ).rows[0];

const barrierRow = async (pool: Pool) =>
  (
    await pool.query(
      "SELECT holder, acquired_at, expires_at FROM backup_barrier WHERE key = 'global'",
    )
  ).rows[0];

/**
 * Whether one named scratch database still exists. The suites run in parallel,
 * and fault-injection.test.ts runs drills of its own, so a global list of
 * `geofeed_drill_*` databases is not this drill's to assert on; its own name is.
 */
const drillDatabaseExists = async (
  admin: Pool,
  name: string | null,
): Promise<boolean> =>
  name !== null &&
  (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]))
    .rowCount === 1;

/** A scratch name only this test uses, for a drill that must create nothing. */
const ownScratchName = () =>
  `geofeed_drill_${randomUUID().replaceAll("-", "")}`;

test(
  "same-host backup, collector and restore drill",
  { timeout: 600_000 },
  async (t) => {
    const admin = createPostgresPool(rootConfig);
    const storage = await mkdtemp(join(tmpdir(), "geofeed-backup-store-"));
    const backups = await mkdtemp(join(tmpdir(), "geofeed-backup-out-"));
    const database = await openDatabase(admin, "run");
    const files = new FileFeedStore(storage);
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      const env = {
        ...process.env,
        PG_DATABASE_URL: databaseUrl(database.name),
        ...mfaEnvironment,
      };
      const options = {
        pool: database.pool,
        storageRoot: storage,
        backupDir: backups,
      };

      const alpha = await seedAccount(database.pool, files, 64510, {
        mfa: true,
      });
      const beta = await seedAccount(database.pool, files, 64511);
      // One session and one passkey, so the drill's count comparison has
      // something to compare: a copy that lost either table would otherwise be
      // indistinguishable from a copy that had nothing to lose.
      const account = (
        await database.pool.query(
          "SELECT id FROM mfa_accounts WHERE user_id = $1",
          [alpha.userId],
        )
      ).rows[0].id as string;
      await database.pool.query(
        `INSERT INTO sessions (user_id, token_digest, purpose, auth_version,
                               expires_at, password_verified_at, mfa_verified_at)
         VALUES ($1, $2, 'full', 1, clock_timestamp() + interval '1 day',
                 clock_timestamp(), clock_timestamp())`,
        [alpha.userId, sha256(randomBytes(32))],
      );
      await database.pool.query(
        `INSERT INTO passkey_credentials (id, user_id, account_id, public_key,
                                          counter, backup_eligible, backed_up)
         VALUES ($1, $2, $3, 'test-public-key', 0, true, false)`,
        [`backup-test-${randomUUID()}`, alpha.userId, account],
      );
      // The directory the drill subtests restore, captured where it is created.
      let cleanBackup = "";
      // Seeded by the collector subtest: one record whose eviction is inside its
      // grace period, which the live-barrier subtest then ages past it.
      let fresh: Seeded;
      let recent = "";

      await t.test(
        "a clean run publishes a manifest-verified directory and marks itself succeeded",
        async () => {
          const report = await runBackup(env, options);
          assert.equal(report.state, "succeeded", report.message ?? "");
          assert.equal(report.failure, null);
          assert.ok(report.directory);
          const directory = report.directory!;
          assert.ok(
            (await published(backups)).includes(directory.split("/").pop()!),
          );

          const manifest = JSON.parse(
            (await readFile(
              join(directory, manifestFileName),
              "utf8",
            )) as string,
          ) as BackupManifest;
          assert.equal(manifest.runId, report.runId);
          assert.equal(
            manifest.versions.length,
            2,
            "one successful version each",
          );
          assert.deepEqual(
            manifest.versions.map((version) => version.id).sort(),
            [alpha.versionIds[1], beta.versionIds[1]].sort(),
            "an evicted version's file is not backed up",
          );
          assert.equal(manifest.dump.path, "database.dump");
          assert.equal(
            sha256(await readFile(join(directory, manifest.dump.path))),
            manifest.dump.sha256,
          );
          for (const version of manifest.versions) {
            assert.equal(
              sha256(await readFile(join(directory, version.path))),
              version.sha256,
            );
          }
          assert.equal(
            artefactDigest([manifest.dump, ...manifest.versions]),
            manifest.digest,
          );
          assert.equal(manifest.counts.versions, 2);
          assert.equal(manifest.counts.files, 3);
          assert.equal(
            manifest.createdAt,
            report.manifest?.createdAt,
            "the report names the dump's point in time",
          );
          cleanBackup = directory;

          const row = await runRow(database.pool, report.runId);
          assert.equal(row.state, "succeeded");
          assert.equal(row.failure_code, null);
          assert.equal(row.directory, directory.split("/").pop());
          assert.equal(row.dump_sha256, manifest.dump.sha256);
          assert.equal(row.version_count, 2);
          assert.equal(row.file_count, 3);
          assert.ok(row.finished_at instanceof Date);

          const barrier = await barrierRow(database.pool);
          assert.equal(barrier.holder, null, "the barrier is released");
          assert.equal(
            (await readdir(backups)).filter((name) =>
              name.startsWith(".staging-"),
            ).length,
            0,
            "no staging directory is left behind",
          );
        },
      );

      await t.test(
        "a copy altered after writing fails the run, publishes nothing and leaves the previous backup intact",
        async () => {
          const before = await published(backups);
          assert.equal(before.length, 1);
          const previous = join(backups, before[0]);
          const previousDigest = await treeDigest(previous);

          const report = await runBackup(env, {
            ...options,
            beforeVerification: async ({ staging }) => {
              const manifest = JSON.parse(
                (await readFile(
                  join(staging, manifestFileName),
                  "utf8",
                )) as string,
              ) as BackupManifest;
              const target = join(staging, manifest.versions[0].path);
              await writeFile(target, "203.0.113.0/24,US,,tampered,\n");
            },
          });
          assert.equal(report.state, "failed");
          assert.equal(report.failure, "corrupt");
          assert.match(report.message ?? "", /does not match the manifest/);
          assert.equal(report.directory, null);

          assert.deepEqual(
            await published(backups),
            before,
            "nothing new published",
          );
          assert.equal(await treeDigest(previous), previousDigest);
          const row = await runRow(database.pool, report.runId);
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "corrupt");
          assert.equal(row.directory, null);
          assert.equal((await barrierRow(database.pool)).holder, null);
          assert.equal(
            (await readdir(backups)).filter((name) =>
              name.startsWith(".staging-"),
            ).length,
            0,
          );
        },
      );

      await t.test(
        "a run that dies mid-copy publishes nothing and leaves the barrier to expire instead of wedging it",
        async () => {
          const before = await published(backups);
          const report = await runBackup(env, {
            ...options,
            beforeVerification: async () => {
              throw new Error("simulated process death");
            },
          });
          assert.equal(report.state, "failed");
          assert.equal(report.failure, "aborted");
          assert.equal(report.directory, null);
          assert.deepEqual(await published(backups), before);
          assert.equal(
            (await runRow(database.pool, report.runId)).state,
            "failed",
          );

          // The killed run's record stays `running` with a window that expires on
          // its own; a later run must not need anyone to clean that up first.
          const deadRun = randomUUID();
          await database.pool.query(
            `INSERT INTO backup_runs (id, state, barrier_acquired_at, barrier_expires_at, started_at)
           VALUES ($1,'running', clock_timestamp() - interval '2 hours',
                   clock_timestamp() - interval '1 hour', clock_timestamp() - interval '2 hours')`,
            [deadRun],
          );
          await database.pool.query(
            `UPDATE backup_barrier SET holder = $1,
                  acquired_at = clock_timestamp() - interval '2 hours',
                  expires_at = clock_timestamp() - interval '1 hour'
            WHERE key = 'global'`,
            [deadRun],
          );

          const retry = await runBackup(env, options);
          assert.equal(retry.state, "succeeded", retry.message ?? "");
          assert.equal((await runRow(database.pool, deadRun)).state, "running");
          assert.equal((await barrierRow(database.pool)).holder, null);
          assert.equal((await published(backups)).length, before.length + 1);
        },
      );

      await t.test(
        "a run that outlives its barrier is marked expired even though the bytes verified",
        async () => {
          const before = await published(backups);
          const report = await runBackup(env, {
            ...options,
            beforeVerification: async ({ pool, runId }) => {
              await pool.query(
                `UPDATE backup_barrier
                  SET acquired_at = clock_timestamp() - interval '2 hours',
                      expires_at = clock_timestamp() - interval '1 hour'
                WHERE key = 'global' AND holder = $1`,
                [runId],
              );
            },
          });
          assert.equal(report.state, "failed");
          assert.equal(report.failure, "expired");
          assert.ok(report.dump?.sha256, "the dump was written and hashed");
          assert.equal(report.counts.versions, 2);
          assert.equal(report.directory, null);
          assert.deepEqual(await published(backups), before);
          const row = await runRow(database.pool, report.runId);
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "expired");
          assert.equal(row.directory, null);
          assert.equal((await barrierRow(database.pool)).holder, null);
        },
      );

      await t.test(
        "two backups cannot overlap: the busy run writes no row and publishes nothing",
        async () => {
          const before = await published(backups);
          const holder = randomUUID();
          await database.pool.query(
            `INSERT INTO backup_runs (id, state, barrier_acquired_at, barrier_expires_at)
           VALUES ($1,'running', clock_timestamp(), clock_timestamp() + interval '10 minutes')`,
            [holder],
          );
          await database.pool.query(
            `UPDATE backup_barrier SET holder = $1, acquired_at = clock_timestamp(),
                  expires_at = clock_timestamp() + interval '10 minutes'
            WHERE key = 'global'`,
            [holder],
          );
          try {
            const report = await runBackup(env, options);
            assert.equal(report.state, "failed");
            assert.equal(report.failure, "busy");
            assert.equal(report.directory, null);
            assert.deepEqual(await published(backups), before);
            assert.equal(
              await runRow(database.pool, report.runId),
              undefined,
              "a run that never held the barrier leaves no record",
            );
            assert.equal((await barrierRow(database.pool)).holder, holder);
          } finally {
            await database.pool.query(
              `UPDATE backup_barrier SET holder = NULL, acquired_at = NULL, expires_at = NULL
              WHERE key = 'global'`,
            );
            await database.pool.query(
              "UPDATE backup_runs SET state='failed', failure_code='aborted', finished_at=clock_timestamp() WHERE id=$1",
              [holder],
            );
          }
        },
      );

      await t.test(
        "a backup that waits on the collector's barrier lock reports busy, not aborted",
        async () => {
          // The collector holds the barrier row for a whole transaction; the pool's
          // lock_timeout is what expires while waiting, so the run must learn "busy".
          const collector = await database.pool.connect();
          const shortLock = new Pool({
            host: rootConfig.host,
            port: rootConfig.port,
            user: rootConfig.user,
            password: rootConfig.password,
            database: database.name,
            max: 1,
            options: "-c timezone=UTC -c lock_timeout=250ms",
          });
          shortLock.on("error", () => undefined);
          try {
            await collector.query("BEGIN");
            await collector.query(
              "SELECT 1 FROM backup_barrier WHERE key = 'global' FOR UPDATE",
            );
            const report = await runBackup(env, {
              ...options,
              pool: shortLock,
            });
            assert.equal(report.state, "failed");
            assert.equal(report.failure, "busy");
            assert.equal(report.directory, null);
            assert.equal(await runRow(database.pool, report.runId), undefined);
          } finally {
            await collector.query("ROLLBACK").catch(() => undefined);
            collector.release();
            await shortLock.end();
          }
        },
      );

      await t.test(
        "the collector deletes only past-grace evictions and past-lease staged orphans",
        async () => {
          const stagedOld = await seedStaged(
            database.pool,
            files,
            alpha.asnId,
            "2 hours",
          );
          const stagedNew = await seedStaged(
            database.pool,
            files,
            alpha.asnId,
            "0 seconds",
          );
          const freshAccount = await seedAccount(database.pool, files, 64512);
          fresh = freshAccount;
          const versionsBefore = (
            await database.pool.query(
              "SELECT count(*)::int AS n FROM feed_versions",
            )
          ).rows[0].n as number;
          // A recently evicted version must survive the grace period.
          recent = (
            await database.pool.query(
              `SELECT id FROM feed_versions WHERE user_asn_id = $1 AND state = 'deleting'`,
              [fresh.asnId],
            )
          ).rows[0].id as string;
          await database.pool.query(
            "UPDATE feed_versions SET deleting_at = clock_timestamp() WHERE id = $1",
            [recent],
          );

          const gcEnv = {
            ...env,
            FEED_GC_GRACE_SECONDS: "60",
            FEED_GC_LEASE_SECONDS: "60",
          };
          const report = await runFeedGc(gcEnv, {
            pool: database.pool,
            storageRoot: storage,
          });
          assert.equal(report.state, "collected");
          assert.deepEqual(
            report.deleted.map((item) => item.versionId).sort(),
            [alpha.versionIds[0], beta.versionIds[0], stagedOld].sort(),
            "only past-grace evictions and the past-lease orphan go",
          );
          for (const id of [alpha.versionIds[0], beta.versionIds[0], stagedOld])
            assert.equal(await exists(join(storage, id)), false, id);
          // Everything else survives: the pointers' versions, a `staged` row
          // inside its lease, an eviction inside its grace period, and every
          // `successful` row the collector walked past.
          for (const id of [
            alpha.versionIds[1],
            beta.versionIds[1],
            stagedNew,
            recent,
          ])
            assert.equal(await exists(join(storage, id)), true, id);
          assert.equal(
            (
              await database.pool.query(
                "SELECT count(*)::int AS n FROM feed_versions",
              )
            ).rows[0].n,
            versionsBefore,
            "the collector removes files, never rows",
          );

          // A second pass finds nothing new: an already-collected file is not
          // reported as deleted again.
          const again = await runFeedGc(gcEnv, {
            pool: database.pool,
            storageRoot: storage,
          });
          assert.deepEqual(again.deleted, []);
          assert.equal(again.alreadyGone, 3);
        },
      );

      await t.test(
        "the collector removes a version directory no row names, and only past its grace period",
        async () => {
          const gcEnv = {
            ...env,
            FEED_GC_GRACE_SECONDS: "60",
            FEED_GC_LEASE_SECONDS: "60",
          };
          // The orphan the row-driven scan cannot see: a worker killed between
          // writing the file and committing the finish leaves a directory and no
          // `feed_versions` row at all.
          const orphan = randomUUID();
          await files.writeFeedVersion(
            orphan,
            Buffer.from("192.0.2.0/24,US,,orphan,\n", "utf8"),
          );
          // Same shape, still inside the grace period: a write that may still be
          // about to commit.
          const young = randomUUID();
          await files.writeFeedVersion(
            young,
            Buffer.from("192.0.2.0/24,US,,young,\n", "utf8"),
          );
          // A directory a row *does* name, aged as far as the orphan: naming is
          // what protects it, not its age.
          const named = beta.versionIds[1];
          const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
          await utimes(join(storage, orphan), old, old);
          await utimes(join(storage, named), old, old);

          const report = await runFeedGc(gcEnv, {
            pool: database.pool,
            storageRoot: storage,
          });
          assert.equal(report.state, "collected");
          assert.deepEqual(
            report.orphans.deleted.map((item) => item.versionId),
            [orphan],
            "only the unnamed directory past the grace period goes",
          );
          assert.equal(await exists(join(storage, orphan)), false);
          assert.equal(await exists(join(storage, young)), true);
          assert.equal(
            await exists(join(storage, named)),
            true,
            "a directory a row names is never swept",
          );
          // The sweep never invents or removes rows.
          assert.equal(
            (
              await database.pool.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE id = $1",
                [orphan],
              )
            ).rows[0].n,
            0,
          );
          assert.ok(report.orphans.kept >= 2);

          // A second pass collects nothing: the orphan is gone and the young
          // directory is still inside its window.
          const again = await runFeedGc(gcEnv, {
            pool: database.pool,
            storageRoot: storage,
          });
          assert.deepEqual(again.orphans.deleted, []);
          assert.equal(await exists(join(storage, young)), true);
        },
      );

      await t.test(
        "the collector's windows have a floor and its missing-row advice is specific",
        async () => {
          for (const name of [
            "FEED_GC_GRACE_SECONDS",
            "FEED_GC_LEASE_SECONDS",
          ]) {
            await assert.rejects(
              () =>
                runFeedGc(
                  { ...env, [name]: "0" },
                  { pool: database.pool, storageRoot: storage },
                ),
              (error: unknown) =>
                error instanceof GcError &&
                /must be an integer in 60/.test(error.message),
            );
          }

          // Only an absent row gets the migrate advice; other failures stay theirs.
          await database.pool.query("DELETE FROM backup_barrier");
          try {
            await assert.rejects(
              () =>
                runFeedGc(env, { pool: database.pool, storageRoot: storage }),
              (error: unknown) =>
                error instanceof GcError &&
                /barrier row is missing/.test(error.message),
            );
          } finally {
            await database.pool.query(
              "INSERT INTO backup_barrier (key) VALUES ('global')",
            );
          }
        },
      );

      await t.test(
        "a live backup makes the collector delete nothing and say it skipped",
        async () => {
          const staged = await seedStaged(
            database.pool,
            files,
            beta.asnId,
            "2 hours",
          );
          const evicted = recent;
          await database.pool.query(
            "UPDATE feed_versions SET deleting_at = clock_timestamp() - interval '2 hours' WHERE id = $1",
            [evicted],
          );
          const holder = randomUUID();
          await database.pool.query(
            `INSERT INTO backup_runs (id, state, barrier_acquired_at, barrier_expires_at)
           VALUES ($1,'running', clock_timestamp(), clock_timestamp() + interval '10 minutes')`,
            [holder],
          );
          await database.pool.query(
            `UPDATE backup_barrier SET holder = $1, acquired_at = clock_timestamp(),
                  expires_at = clock_timestamp() + interval '10 minutes'
            WHERE key = 'global'`,
            [holder],
          );
          try {
            const report = await runFeedGc(
              {
                ...env,
                FEED_GC_GRACE_SECONDS: "60",
                FEED_GC_LEASE_SECONDS: "60",
              },
              { pool: database.pool, storageRoot: storage },
            );
            assert.equal(report.state, "skipped");
            assert.equal(report.reason, "backup_live");
            assert.equal(report.barrier.holder, holder);
            assert.deepEqual(report.deleted, []);
            assert.equal(await exists(join(storage, staged)), true);
            assert.equal(await exists(join(storage, evicted)), true);
          } finally {
            await database.pool.query(
              `UPDATE backup_barrier SET holder = NULL, acquired_at = NULL, expires_at = NULL
              WHERE key = 'global'`,
            );
            await database.pool.query(
              "UPDATE backup_runs SET state='failed', failure_code='aborted', finished_at=clock_timestamp() WHERE id=$1",
              [holder],
            );
          }
        },
      );

      await t.test(
        "the compose command runs a collection skipped for a backup again in 5 minutes",
        { timeout: 120_000 },
        async () => {
          // docker-compose.yml's own line, with stand-ins on the PATH: `node
          // worker/feed-gc.mjs` runs the collector from its source and says how
          // it exited, and `sleep` says how long it was asked for, then waits
          // for a line, or ends the loop when no more are coming.
          const compose = await readFile("docker-compose.yml", "utf8");
          const command =
            /^ {2}feed-gc:\n(?: {4}.*\n)*? {4}command: (\[.*\])$/m.exec(
              compose,
            )?.[1];
          assert.ok(command, "the feed-gc command");
          const [shell, ...args] = JSON.parse(command) as string[];
          const bin = await mkdtemp(join(tmpdir(), "geofeed-gc-bin-"));
          await writeFile(
            join(bin, "node"),
            `#!/bin/sh
[ "$1" = worker/feed-gc.mjs ] || exit 127
"$COLLECTOR_NODE" --import tsx scripts/feed-gc.ts
status=$?
echo "exit $status"
exit "$status"
`,
            { mode: 0o755 },
          );
          await writeFile(
            join(bin, "sleep"),
            `#!/bin/sh
echo "sleep $1"
read -r go || kill "$PPID"
`,
            { mode: 0o755 },
          );
          const start = (broken: Record<string, string | undefined> = {}) => {
            const child = spawn(shell, args, {
              env: {
                ...env,
                FEED_STORAGE_DIR: storage,
                ...broken,
                COLLECTOR_NODE: process.execPath,
                PATH: `${bin}:${process.env.PATH}`,
              },
            });
            let errors = "";
            child.stderr.on("data", (chunk) => (errors += String(chunk)));
            const ended = once(child, "exit");
            const lines = createInterface({ input: child.stdout })[
              Symbol.asyncIterator
            ]();
            return {
              /** The stand-ins' next line; the collector's report is passed over. */
              async next(): Promise<string> {
                for (;;) {
                  const { value, done } = await lines.next();
                  assert.ok(!done, `the loop ended: ${errors}`);
                  if (/^(exit|sleep) /.test(value)) return value;
                }
              },
              wake: () => child.stdin.write("\n"),
              async stop() {
                child.stdin.end();
                await ended;
              },
            };
          };

          // What an erased account leaves: a directory no row names, here old
          // enough to collect.
          const orphans: string[] = [];
          const leaveOrphan = async () => {
            const id = randomUUID();
            orphans.push(id);
            await files.writeFeedVersion(
              id,
              Buffer.from("192.0.2.0/24,US,,erased,\n", "utf8"),
            );
            const long = new Date(Date.now() - 2 * 3_600_000);
            await utimes(join(storage, id), long, long);
            return join(storage, id);
          };
          const orphan = await leaveOrphan();
          const holder = randomUUID();
          try {
            assert.ok(await beginBackupRun(database.pool, holder, 600));
            const loop = start();
            try {
              assert.equal(await loop.next(), "exit 75");
              assert.equal(await loop.next(), "sleep 300");
              assert.equal(await exists(orphan), true);
              await releaseBarrier(database.pool, holder);
              loop.wake();
              assert.equal(await loop.next(), "exit 0");
              assert.equal(await loop.next(), "sleep 86400");
              assert.equal(await exists(orphan), false);

              // A backup that was killed never lets go: its window running out
              // is enough.
              const second = await leaveOrphan();
              await database.pool.query(
                `UPDATE backup_barrier
                    SET holder = $1, acquired_at = clock_timestamp() - interval '2 hours',
                        expires_at = clock_timestamp() - interval '1 hour'
                  WHERE key = 'global'`,
                [holder],
              );
              loop.wake();
              assert.equal(await loop.next(), "exit 0");
              assert.equal(await loop.next(), "sleep 86400");
              assert.equal(await exists(second), false);
            } finally {
              await loop.stop();
            }

            // A broken database or storage is a failure, not a turn to wait for.
            for (const broken of [
              { PG_DATABASE_URL: databaseUrl(`${database.name}_missing`) },
              { FEED_STORAGE_DIR: join(bin, "node") },
            ]) {
              const failing = start(broken);
              try {
                assert.equal(await failing.next(), "exit 1");
                assert.equal(await failing.next(), "sleep 300");
              } finally {
                await failing.stop();
              }
            }
          } finally {
            await releaseBarrier(database.pool, holder);
            await failBackupRun(database.pool, holder, "aborted");
            // Left behind by a failure, they would fail the subtests after this one.
            for (const id of orphans) await files.discardFeedVersion(id);
            await rm(bin, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        "the drill restores the backup and proves login, MFA, ownership, takedown and pointer bytes",
        async () => {
          const directory = cleanBackup;
          const report = await runBackupDrill(
            { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
            { directory, pool: admin },
          );
          assert.equal(
            report.state,
            "succeeded",
            `${report.failure}: ${report.message}`,
          );
          assert.equal(report.checks.manifest.state, "verified");
          assert.equal(report.checks.login.state, "verified");
          assert.equal(report.checks.login.accountStatus, "active");
          assert.equal(report.checks.mfa.state, "verified");
          assert.equal(report.checks.mfa.credentials, 1);
          assert.equal(report.checks.mfa.decrypted, 1);
          assert.equal(report.checks.identity.state, "verified");
          assert.equal(report.checks.identity.sessions, 1);
          assert.equal(report.checks.identity.passkeys, 1);
          assert.deepEqual(report.checks.identity.differs, []);
          assert.equal(report.checks.ownership.orphans, 0);
          assert.equal(report.checks.ownership.ownerMismatch, 0);
          assert.equal(report.checks.ownership.records, 2);
          assert.equal(report.checks.access.state, "verified");
          assert.equal(report.checks.access.read, true);
          assert.equal(report.checks.access.write, true);
          assert.equal(report.checks.takedown.inconsistent, 0);
          assert.equal(report.checks.takedown.pointers, 2);
          assert.deepEqual(report.checks.takedown.differs, []);
          assert.equal(report.checks.takedown.deletedUsers, 0);
          assert.equal(report.checks.takedown.disabledUsers, 0);
          assert.equal(report.checks.takedown.deletedRecords, 0);
          assert.equal(report.checks.takedown.blockedRecords, 0);
          assert.equal(report.checks.pointer.pointers, 2);
          assert.equal(report.checks.pointer.missing, 0);
          assert.equal(report.checks.pointer.mismatched, 0);
          assert.equal(report.restore.dropped, true);
          assert.equal(report.restore.storageRemoved, true);
          assert.match(report.restore.database ?? "", /^geofeed_drill_/);
          assert.equal(
            await drillDatabaseExists(admin, report.restore.database),
            false,
            "no scratch database left",
          );
          // The record: the measured duration and the dump's own point in time.
          assert.ok(report.durationMs >= 0);
          assert.ok(report.backup.pointInTime);
          assert.equal(
            report.backup.pointInTime,
            (
              JSON.parse(
                await readFile(join(directory, manifestFileName), "utf8"),
              ) as BackupManifest
            ).createdAt,
          );
          const serialized = JSON.stringify(report);
          assert.doesNotMatch(serialized, /"(rpo|rto)":/i, "no RPO/RTO field");
          assert.ok(
            report.notes.some((note) =>
              /not an RPO or RTO commitment/.test(note),
            ),
            "the report says what it is not",
          );
          assert.ok(
            report.notes.some((note) =>
              /recoverable point in time is the dump's timestamp/.test(note),
            ),
          );
        },
      );

      await t.test(
        "a drill without DRILL_EMAIL/DRILL_PASSWORD skips the login check and says so",
        async () => {
          const directory = cleanBackup;
          const report = await runBackupDrill(
            { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
            { directory, pool: admin },
          );
          assert.equal(
            report.state,
            "succeeded",
            `${report.failure}: ${report.message}`,
          );
          assert.equal(report.checks.login.state, "skipped");
          assert.equal(report.checks.mfa.state, "verified");
          assert.equal(report.checks.pointer.verified, 2);
          assert.equal(
            await drillDatabaseExists(admin, report.restore.database),
            false,
          );
          assert.ok(
            report.notes.some((note) => /login check was skipped/.test(note)),
          );
        },
      );

      await t.test(
        "a damaged dump fails the drill sanitized and leaves no scratch database",
        async () => {
          const source = cleanBackup;
          const damaged = await mkdtemp(
            join(tmpdir(), "geofeed-drill-damaged-"),
          );
          const directory = join(damaged, "backup");
          await cp(source, directory, { recursive: true });
          try {
            await truncate(join(directory, "database.dump"), 512);
            const scratchName = ownScratchName();
            const report = await runBackupDrill(
              { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
              { directory, pool: admin, scratchName },
            );
            assert.equal(report.state, "failed");
            assert.equal(report.failure, "unreadable");
            assert.equal(report.restore.database, null, "nothing was created");
            assert.equal(report.checks.manifest.state, "failed");
            assert.equal(await drillDatabaseExists(admin, scratchName), false);
            assert.doesNotMatch(JSON.stringify(report), new RegExp(password));
          } finally {
            await rm(damaged, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        "a backup whose bytes disagree with the restored rows fails as a mismatch",
        async () => {
          const source = cleanBackup;
          const forged = await mkdtemp(join(tmpdir(), "geofeed-drill-forged-"));
          const directory = join(forged, "backup");
          await cp(source, directory, { recursive: true });
          try {
            // Keep the manifest internally consistent — the only thing left to
            // disagree is the version row the restored database still holds.
            const manifest = JSON.parse(
              await readFile(join(directory, manifestFileName), "utf8"),
            ) as BackupManifest;
            const target = manifest.versions[0];
            const bytes = Buffer.from("203.0.113.0/24,US,,forged,\n", "utf8");
            await writeFile(join(directory, target.path), bytes);
            target.sha256 = sha256(bytes);
            target.bytes = bytes.byteLength;
            manifest.counts.bytes =
              manifest.dump.bytes +
              manifest.versions.reduce(
                (sum, version) => sum + version.bytes,
                0,
              );
            manifest.digest = artefactDigest([
              manifest.dump,
              ...manifest.versions,
            ]);
            await writeFile(
              join(directory, manifestFileName),
              `${JSON.stringify(manifest, null, 2)}\n`,
            );

            const report = await runBackupDrill(
              { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
              { directory, pool: admin },
            );
            assert.equal(report.state, "failed");
            assert.equal(report.failure, "mismatch");
            assert.equal(report.checks.manifest.state, "verified");
            assert.equal(report.checks.pointer.mismatched, 1);
            assert.equal(report.restore.dropped, true);
            assert.equal(
              await drillDatabaseExists(admin, report.restore.database),
              false,
            );
          } finally {
            await rm(forged, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        "a restored copy that lost a takedown flag fails against the recorded counts",
        async () => {
          const lost = await mkdtemp(join(tmpdir(), "geofeed-drill-takedown-"));
          const directory = join(lost, "backup");
          await cp(cleanBackup, directory, { recursive: true });
          try {
            // The counts are not part of the artefact digest, so a manifest that
            // claims a block the dump does not contain still verifies: only the
            // recorded expectation can catch the loss.
            const manifest = JSON.parse(
              await readFile(join(directory, manifestFileName), "utf8"),
            ) as BackupManifest;
            manifest.takedown.blockedRecords += 1;
            await writeFile(
              join(directory, manifestFileName),
              `${JSON.stringify(manifest, null, 2)}\n`,
            );

            const report = await runBackupDrill(
              { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
              { directory, pool: admin },
            );
            assert.equal(report.state, "failed");
            assert.equal(report.failure, "mismatch");
            assert.deepEqual(report.checks.takedown.differs, [
              "blockedRecords",
            ]);
            assert.equal(report.restore.dropped, true);
            assert.equal(
              await drillDatabaseExists(admin, report.restore.database),
              false,
            );
          } finally {
            await rm(lost, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        "a missing drill directory is reported as unreadable and creates nothing",
        async () => {
          const scratchName = ownScratchName();
          const report = await runBackupDrill(
            { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
            {
              directory: join(tmpdir(), `missing-backup-${randomUUID()}`),
              pool: admin,
              scratchName,
            },
          );
          assert.equal(report.state, "failed");
          assert.equal(report.failure, "unreadable");
          assert.equal(report.restore.database, null);
          assert.equal(await drillDatabaseExists(admin, scratchName), false);
        },
      );

      await t.test(
        "the access check writes a restored table and reports a copy that refuses writes",
        async () => {
          const pointerCount = async () =>
            Number(
              (
                await database.pool.query(
                  "SELECT count(*)::int AS n FROM feed_pointers",
                )
              ).rows[0].n,
            );
          const before = await pointerCount();
          // A healthy copy: the restoring role can read and write it.
          const healthy = await checkRestoredAccess(database.pool);
          assert.deepEqual(healthy, {
            state: "verified",
            read: true,
            write: true,
          });
          // This host's test role cannot create roles, so "can read but not
          // write" is a statement-level trigger that refuses every UPDATE: the
          // point under test is that the check issues a real write against a
          // restored table (a temp table would pass here and prove nothing).
          await database.pool.query(
            `CREATE FUNCTION drill_refuse_write() RETURNS trigger
             LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'read-only copy'; END$$`,
          );
          await database.pool.query(
            `CREATE TRIGGER drill_refuse_write BEFORE UPDATE ON feed_versions
             FOR EACH STATEMENT EXECUTE FUNCTION drill_refuse_write()`,
          );
          try {
            const refused = await checkRestoredAccess(database.pool);
            assert.deepEqual(refused, {
              state: "failed",
              read: true,
              write: false,
            });
          } finally {
            await database.pool.query(
              "DROP TRIGGER drill_refuse_write ON feed_versions",
            );
            await database.pool.query("DROP FUNCTION drill_refuse_write()");
          }
          // The rollback left the pointers exactly as they were.
          assert.equal(await pointerCount(), before);
        },
      );

      await t.test(
        "a drill whose scratch database is the source database is refused",
        async () => {
          await assert.rejects(
            () =>
              runBackupDrill(
                { ...env, DRILL_EMAIL: alpha.email, DRILL_PASSWORD: password },
                {
                  directory: cleanBackup,
                  pool: admin,
                  scratchName: database.name,
                },
              ),
            (error: unknown) =>
              (error as { name?: string }).name === "DrillError" &&
              (error as { code?: string }).code === "invalid_input",
          );
          // Its scratch database would have been the source database, which is
          // still there and still readable: the refusal happened before any
          // snapshot, restore or drop.
          assert.equal(await drillDatabaseExists(admin, database.name), true);
          assert.equal(
            (await database.pool.query("SELECT count(*)::int AS n FROM users"))
              .rows[0].n > 0,
            true,
          );
        },
      );

      await t.test(
        "the counts and the dump describe one instant",
        async () => {
          const sessionCount = async () =>
            Number(
              (
                await database.pool.query(
                  "SELECT count(*)::int AS n FROM sessions",
                )
              ).rows[0].n,
            );
          const before = await sessionCount();
          const digest = sha256(randomBytes(32));
          let inserted = false;
          // A login lands once the snapshot is exported, before anything is read
          // in it. The counts and the dump must both miss it: if one of them read
          // past the snapshot they would disagree, and this healthy backup would
          // fail the drill.
          const taken = await runBackup(env, {
            ...options,
            beforeDump: async ({ pool: query }) => {
              const userId = (
                await query.query("SELECT id FROM users ORDER BY id LIMIT 1")
              ).rows[0].id as string;
              await query.query(
                `INSERT INTO sessions (user_id, token_digest, purpose, auth_version,
                                       expires_at, password_verified_at, mfa_verified_at)
                 VALUES ($1,$2,'full',1, clock_timestamp() + interval '1 day',
                         clock_timestamp(), clock_timestamp())`,
                [userId, digest],
              );
              inserted = true;
            },
          });
          try {
            assert.equal(taken.state, "succeeded", taken.message ?? "");
            assert.ok(inserted, "the row was written after the snapshot");
            assert.ok(taken.directory);
            assert.equal(
              await sessionCount(),
              before + 1,
              "the source holds the row the snapshot does not",
            );
            const manifest = JSON.parse(
              await readFile(join(taken.directory, manifestFileName), "utf8"),
            ) as BackupManifest;
            assert.equal(manifest.identity.sessions, before);
            // The proof: a drill of that directory still passes, because the dump
            // and the counts are the same instant.
            const report = await runBackupDrill(
              { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
              { directory: taken.directory, pool: admin },
            );
            assert.equal(
              report.state,
              "succeeded",
              `${report.failure}: ${report.message}`,
            );
            assert.equal(report.checks.identity.state, "verified");
            assert.equal(report.checks.identity.sessions, before);
            assert.equal(
              await drillDatabaseExists(admin, report.restore.database),
              false,
            );
          } finally {
            await database.pool.query(
              "DELETE FROM sessions WHERE token_digest = $1",
              [digest],
            );
          }
        },
      );

      await t.test(
        "an account erased while the backup runs is in it whole, files included",
        async () => {
          const gone = await seedAccount(database.pool, files, 64519, {
            mfa: true,
          });
          const gcEnv = {
            ...env,
            FEED_GC_GRACE_SECONDS: "60",
            FEED_GC_LEASE_SECONDS: "60",
          };
          // Old enough for the collector, the moment no row names them.
          const long = new Date(Date.now() - 2 * 3_600_000);
          for (const id of gone.versionIds)
            await utimes(join(storage, id), long, long);
          // Erased before the version list is read: the list must still name the
          // account's version, which a list read past the snapshot would miss.
          const taken = await runBackup(env, {
            ...options,
            beforeDump: async ({ pool }) => {
              const tx = await pool.connect();
              try {
                await tx.query("BEGIN");
                await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
                  gone.userId,
                ]);
                await eraseAccount(tx, gone.userId, "owner");
                await tx.query("COMMIT");
              } finally {
                tx.release();
              }
              // Its turn comes while the backup still needs the files.
              const early = await runFeedGc(gcEnv, {
                pool,
                storageRoot: storage,
              });
              assert.equal(early.state, "skipped");
            },
          });
          assert.equal(taken.state, "succeeded", taken.message ?? "");
          const owns = async (pool: Pool) =>
            (
              await pool.query(
                "SELECT count(*)::int AS n FROM users WHERE id = $1",
                [gone.userId],
              )
            ).rows[0].n as number;
          assert.equal(await owns(database.pool), 0);
          const manifest = JSON.parse(
            await readFile(join(taken.directory!, manifestFileName), "utf8"),
          ) as BackupManifest;
          const [, current] = gone.versionIds;
          const kept = manifest.versions.find(({ id }) => id === current);
          assert.ok(kept, "the version the dump names is in the manifest");
          assert.equal(
            sha256(await readFile(join(taken.directory!, kept.path))),
            kept.contentSha256,
          );
          // The proof: the restored copy serves every pointer it holds, the
          // erased account's too.
          const report = await runBackupDrill(
            { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
            { directory: taken.directory!, pool: admin },
          );
          assert.equal(
            report.state,
            "succeeded",
            `${report.failure}: ${report.message}`,
          );

          // With the backup over, the collector takes both files, and only the
          // backup still has the current one.
          const collected = await runFeedGc(gcEnv, {
            pool: database.pool,
            storageRoot: storage,
          });
          assert.equal(collected.state, "collected");
          assert.deepEqual(
            collected.orphans.deleted.map((item) => item.versionId).sort(),
            [...gone.versionIds].sort(),
          );
          for (const id of gone.versionIds)
            assert.equal(await exists(join(storage, id)), false, id);
          assert.equal(await exists(join(taken.directory!, kept.path)), true);
        },
      );

      await t.test(
        "a drill with no directory at all is a configuration error",
        async () => {
          await assert.rejects(
            () =>
              runBackupDrill(
                {
                  ...env,
                  BACKUP_DRILL_DIR: undefined,
                  DRILL_EMAIL: alpha.email,
                  DRILL_PASSWORD: password,
                },
                {},
              ),
            (error: unknown) =>
              (error as { name?: string }).name === "DrillError" &&
              (error as { code?: string }).code === "invalid_input",
          );
        },
      );
    } finally {
      await closeDatabase(admin, database);
      await rm(storage, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await rm(backups, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await admin.end();
    }
  },
);
