import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { runFeedGc } from "../../src/infra/backup/collect";
import { runBackupDrill } from "../../src/infra/backup/drill";
import {
  manifestFileName,
  runBackup,
  type BackupManifest,
} from "../../src/infra/backup/snapshot";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  faultCode,
  faultText,
  logLine,
  RedactionError,
  redactAuditMetadata,
  redactionMarker,
} from "../../src/infra/logging/redact";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import type { AuthorizationScope } from "../../src/modules/identity/ports/store";
import {
  LegacyFeedGenerator,
  runClaimedFeedJob,
} from "../../src/modules/publication/application/generate";
import { UpstreamUnavailable } from "../../src/modules/publication/domain/job";
import type {
  PrefixLookup,
  PrefixOverview,
} from "../../src/modules/publication/ports/generator";
import { fixture } from "./catalog-fixture";

// Story 7.2 (FR26): every row of the fault-injection matrix, end to end, against
// one real PostgreSQL database, one real storage root and real backup artefacts.
// The point of the suite is not that a failure is *recorded* — earlier suites
// cover that — but that no injected fault can publish wrong content, reclaim work
// twice, delete what a row names, or carry a secret into a log or an audit row.
//
// Matrix rows, in order: upstream refuses, upstream too slow, generation fault,
// database delay past the deadline, worker killed (lease reclaimed, exactly one
// publish), stale completion after that reclaim, orphan directory collected,
// backup running (nothing collected), restored copy that differs from its
// manifest (sessions/passkeys, prefix owners), and a secret carried by a fault.

const rootConfig = readPostgresConfig(process.env, "test");

/** Rebuild the guarded test URL for an owned per-run database. */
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
  const name = `geofeed_test_fault_${label}_${randomUUID().replaceAll("-", "")}`;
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

/** Whether a version directory is still on disk. */
const exists = (path: string) =>
  readdir(path).then(
    () => true,
    () => false,
  );

/** A lookup that answers "nothing is announced by anyone else", every time. */
function fakeLookup(
  answers: Record<string, PrefixOverview> = {},
): PrefixLookup & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async overview(resource: string) {
      asked.push(resource);
      return answers[resource] ?? { relatedPrefixes: [], originAsn: null };
    },
  };
}

/** Waits until the caller's budget is gone, which is how a slow RIPE behaves. */
const hangingLookup: PrefixLookup = {
  overview(_resource, signal) {
    return new Promise<PrefixOverview>((_resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  },
};

/**
 * Whether one named scratch database still exists. The suites run in parallel, so
 * a global list of `geofeed_drill_*` databases is not this drill's to assert on;
 * its own name is.
 */
const drillDatabaseExists = async (
  admin: Pool,
  name: string | null,
): Promise<boolean> =>
  name !== null &&
  (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]))
    .rowCount === 1;

/** The four secret shapes a fault can carry, as the redaction layer defines them. */
const faultSecrets = {
  password: "hunter2-correct-horse",
  token: randomBytes(32).toString("base64url"),
  // A real TOTP seed: 32 characters of the base32 alphabet `decryptTotp` accepts.
  seed: Array.from(randomBytes(32))
    .map((byte) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[byte % 32])
    .join(""),
  recovery: randomBytes(16).toString("hex").match(/.{8}/g)!.join("-"),
};

test(
  "injected faults never publish wrong content or leak a secret",
  { timeout: 600_000 },
  async (t) => {
    const admin = createPostgresPool(rootConfig);
    const storage = await mkdtemp(join(tmpdir(), "geofeed-fault-store-"));
    const backups = await mkdtemp(join(tmpdir(), "geofeed-fault-backups-"));
    const database = await openDatabase(admin, "run");
    // A second pool on the same database: an assertion must never wait behind the
    // connections a deliberately blocked finish is holding.
    const observer = createPostgresPool(
      readPostgresConfig(
        { PG_TEST_DATABASE_URL: databaseUrl(database.name) },
        "test",
      ),
    );
    const files = new FileFeedStore(storage);
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      t.diagnostic(
        `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
      );

      const store = new PostgresIdentityStore(database.pool);
      const jobs = new PostgresFeedJobs(store);
      const queue = new PostgresFeedQueue(database.pool);
      const source = new PostgresFeedSource(database.pool);
      const generator = new LegacyFeedGenerator();
      const publication = new PostgresPublication(database.pool);
      const accountPassword = "fault-injection-password";
      const passwordHash = await hashPlainPassword(accountPassword);

      const user = async (): Promise<string> =>
        (
          await observer.query(
            `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
             VALUES ($1,$2,'argon2id','active',clock_timestamp(),'email') RETURNING id`,
            [`${randomUUID()}@example.test`, passwordHash],
          )
        ).rows[0].id as string;
      const record = async (
        userId: string,
        asNumber: number,
      ): Promise<{ id: string; publicId: string }> => {
        const row = (
          await observer.query(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id, public_id",
            [userId, asNumber],
          )
        ).rows[0];
        return { id: row.id as string, publicId: row.public_id as string };
      };
      const annotate = (userId: string, asnId: string, cidr: string) =>
        observer.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
           VALUES ($1,$2,$3,'US')`,
          [userId, asnId, cidr],
        );

      const pointer = async (asnId: string): Promise<string | null> =>
        (
          await observer.query(
            "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
            [asnId],
          )
        ).rows[0]?.version_id ?? null;
      const versionCount = async (asnId: string): Promise<number> =>
        Number(
          (
            await observer.query(
              "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      /** The bytes the public link serves right now, or null when unpublished. */
      const served = async (publicId: string) => {
        const feed = await publication.currentFeed(publicId);
        if (!feed) return null;
        const bytes = await files.readFeedVersion(feed.versionId);
        assert.ok(bytes);
        return { feed, bytes: Buffer.from(bytes) };
      };
      /** Enqueues a job and claims it, without running anything. */
      const claimOne = async (asnId: string, token: string) => {
        const { job } = await jobs.enqueue(token, asnId, randomUUID());
        const claim = await queue.claim();
        assert.ok(claim, "the job was not claimable");
        assert.equal(claim.id, job.id);
        return { job, claim };
      };
      /** Publishes one version directly, the way the worker would have. */
      const publish = async (
        asnId: string,
        token: string,
        csv: string,
      ): Promise<string> => {
        const { claim } = await claimOne(asnId, token);
        const bytes = Buffer.from(csv, "utf8");
        const versionId = randomUUID();
        await files.writeFeedVersion(versionId, bytes);
        assert.equal(
          await queue.complete(claim, {
            id: versionId,
            contentSha256: sha256(bytes),
            byteSize: bytes.byteLength,
            lineCount: csv.split("\r\n").filter(Boolean).length,
          }),
          "ok",
        );
        return versionId;
      };

      await observer.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States')",
      );

      const owner = await user();
      const token = await store
        .issueSession(owner, "password_verified", fixture)
        .then((limited) => store.rotateSession(limited.token, "full", fixture));

      await t.test(
        "an upstream refusal ends the job as upstream_unavailable and leaves the published bytes alone",
        async () => {
          const target = await record(owner, 64520);
          await annotate(owner, target.id, "203.0.113.0/24");
          const csv = "203.0.113.0/24,US,,Washington,\r\n";
          const published = await publish(target.id, token.token, csv);
          const before = await served(target.publicId);
          assert.ok(before);
          assert.equal(before.feed.versionId, published);

          const { claim } = await claimOne(target.id, token.token);
          const outcome = await runClaimedFeedJob(
            {
              queue,
              source,
              generator,
              lookup: {
                async overview() {
                  // What the adapter raises for a refusal or a timeout: the
                  // registry did not answer. A body it cannot parse would be a
                  // plain error and a `generation_failed` job instead.
                  throw new UpstreamUnavailable();
                },
              },
              files,
            },
            claim,
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "upstream_unavailable",
          });
          const job = (
            await observer.query(
              "SELECT state, failure_code, version_id, lease_until FROM feed_jobs WHERE id=$1",
              [claim.id],
            )
          ).rows[0];
          assert.equal(job.state, "failed");
          assert.equal(job.failure_code, "upstream_unavailable");
          assert.equal(job.version_id, null);
          assert.equal(job.lease_until, null);
          // The pointer never moved and the link still serves the same bytes,
          // byte for byte.
          assert.equal(await pointer(target.id), published);
          assert.equal(await versionCount(target.id), 1);
          const after = await served(target.publicId);
          assert.ok(after);
          assert.equal(after.feed.versionId, published);
          assert.equal(after.bytes.equals(before.bytes), true);
        },
      );

      await t.test(
        "an upstream that never answers ends as deadline_exceeded with no version",
        async () => {
          const target = await record(owner, 64521);
          await annotate(owner, target.id, "203.0.113.0/24");
          const csv = "203.0.113.0/24,US,,Denver,\r\n";
          const published = await publish(target.id, token.token, csv);
          const before = await served(target.publicId);
          assert.ok(before);
          const directoriesBefore = (await readdir(storage)).sort();

          const { job, claim } = await claimOne(target.id, token.token);
          // Three seconds of budget, two of which the pipeline keeps for the
          // finish: the hanging lookup is aborted after about one second.
          await observer.query(
            `UPDATE feed_jobs SET
               received_at = clock_timestamp() - interval '57 seconds',
               deadline_at = clock_timestamp() + interval '3 seconds'
             WHERE id=$1`,
            [job.id],
          );
          const outcome = await runClaimedFeedJob(
            { queue, source, generator, lookup: hangingLookup, files },
            { ...claim, deadlineAt: new Date(Date.now() + 3_000) },
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "deadline_exceeded",
          });
          const row = (
            await observer.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "deadline_exceeded");
          assert.equal(row.version_id, null);
          // No version row, no leftover file, and the previous bytes still serve.
          assert.equal(await versionCount(target.id), 1);
          assert.deepEqual(
            (await readdir(storage)).sort(),
            directoriesBefore,
            "the aborted run left no directory",
          );
          assert.equal(await pointer(target.id), published);
          const after = await served(target.publicId);
          assert.ok(after);
          assert.equal(after.bytes.equals(before.bytes), true);
        },
      );

      await t.test(
        "a generation fault is generation_failed and publishes nothing",
        async () => {
          // No annotated prefix at all: the upstream is never asked, and the
          // generator refuses to produce an empty artefact.
          const target = await record(owner, 64522);
          const { claim } = await claimOne(target.id, token.token);
          const lookup = fakeLookup();
          const outcome = await runClaimedFeedJob(
            { queue, source, generator, lookup, files },
            claim,
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "generation_failed",
          });
          assert.deepEqual(lookup.asked, [], "the registry was never asked");
          assert.equal(await versionCount(target.id), 0);
          assert.equal(await served(target.publicId), null);
          const row = (
            await observer.query(
              "SELECT state, failure_code FROM feed_jobs WHERE id=$1",
              [claim.id],
            )
          ).rows[0];
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "generation_failed");
        },
      );

      await t.test(
        "a database delay that carries a job past its deadline refuses the finish",
        async () => {
          const target = await record(owner, 64523);
          await annotate(owner, target.id, "203.0.113.0/24");
          const csv = "203.0.113.0/24,US,,Austin,\r\n";
          const published = await publish(target.id, token.token, csv);
          const before = await served(target.publicId);
          assert.ok(before);

          const { job, claim } = await claimOne(target.id, token.token);
          // Two seconds left, and the record's row held by another transaction for
          // longer than that: the finish waits on the lock exactly the way a slow
          // database would make it wait.
          await observer.query(
            `UPDATE feed_jobs SET
               received_at = clock_timestamp() - interval '58 seconds',
               deadline_at = clock_timestamp() + interval '2 seconds'
             WHERE id=$1`,
            [job.id],
          );
          const blocker = await database.pool.connect();
          try {
            await blocker.query("BEGIN");
            await blocker.query(
              "SELECT 1 FROM user_asns WHERE id=$1 FOR UPDATE",
              [target.id],
            );
            const attempt = queue.complete(claim, {
              id: randomUUID(),
              contentSha256: "0".repeat(64),
              byteSize: 1,
              lineCount: 1,
            });
            await new Promise((resolve) => setTimeout(resolve, 2_500));
            await blocker.query("COMMIT");
            // The matrix calls this a stale finish, meaning a result that is no
            // longer allowed to write; the queue's own word for it is `lost`,
            // which the worker records as `deadline_exceeded`.
            assert.equal(await attempt, "lost");
          } finally {
            blocker.release();
          }
          assert.equal(await pointer(target.id), published);
          assert.equal(await versionCount(target.id), 1);
          const after = await served(target.publicId);
          assert.ok(after);
          assert.equal(after.feed.versionId, published);
          assert.equal(after.bytes.equals(before.bytes), true);
          // The sweep the worker would run next is what finishes the row.
          await queue.sweep();
          const row = (
            await observer.query(
              "SELECT state, failure_code FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "deadline_exceeded");
        },
      );

      await t.test(
        "a killed worker's job is reclaimed and publishes exactly once",
        async () => {
          const target = await record(owner, 64524);
          await annotate(owner, target.id, "203.0.113.0/24");
          const { job, claim } = await claimOne(target.id, token.token);
          // The worker dies here: nothing renews the lease, and the next claim
          // takes the job over long before the deadline.
          await observer.query(
            "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [job.id],
          );
          const reclaimed = await queue.claim();
          assert.ok(
            reclaimed,
            "an unclaimed job with time left is reclaimable",
          );
          assert.equal(reclaimed.id, job.id);
          assert.ok(reclaimed.attempts > claim.attempts);
          assert.ok(
            reclaimed.deadlineAt.getTime() - Date.now() > 30_000,
            "the reclaim happens with most of the minute still unused",
          );
          const csv = "203.0.113.0/24,US,,Portland,\r\n";
          const bytes = Buffer.from(csv, "utf8");
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          assert.equal(
            await queue.complete(reclaimed, {
              id: versionId,
              contentSha256: sha256(bytes),
              byteSize: bytes.byteLength,
              lineCount: 1,
            }),
            "ok",
          );
          // Exactly one version and exactly one pointer, naming the winner.
          assert.equal(await versionCount(target.id), 1);
          assert.equal(await pointer(target.id), versionId);
          const pointers = await observer.query(
            "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id=$1",
            [target.id],
          );
          assert.equal(Number(pointers.rows[0].n), 1);
          const after = await served(target.publicId);
          assert.ok(after);
          assert.equal(after.feed.versionId, versionId);
          assert.equal(after.bytes.equals(bytes), true);
        },
      );

      await t.test(
        "a stale completion after the reclaim is refused and the winner's version stays",
        async () => {
          const target = await record(owner, 64525);
          await annotate(owner, target.id, "203.0.113.0/24");
          const { job, claim: stale } = await claimOne(target.id, token.token);
          await observer.query(
            "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [job.id],
          );
          const winner = await queue.claim();
          assert.ok(winner);
          const csv = "203.0.113.0/24,US,,Boise,\r\n";
          const bytes = Buffer.from(csv, "utf8");
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          assert.equal(
            await queue.complete(winner, {
              id: versionId,
              contentSha256: sha256(bytes),
              byteSize: bytes.byteLength,
              lineCount: 1,
            }),
            "ok",
          );
          // The killed attempt comes back with its own bytes: the fence refuses
          // it, and the winner's version is untouched.
          const late = randomUUID();
          const lateBytes = Buffer.from(
            "198.51.100.0/24,US,,stale,\r\n",
            "utf8",
          );
          await files.writeFeedVersion(late, lateBytes);
          assert.equal(
            await queue.complete(stale, {
              id: late,
              contentSha256: sha256(lateBytes),
              byteSize: lateBytes.byteLength,
              lineCount: 1,
            }),
            "lost",
          );
          assert.equal(await queue.fail(stale, "generation_failed"), false);
          await files.discardFeedVersion(late);
          assert.equal(await pointer(target.id), versionId);
          assert.equal(await versionCount(target.id), 1);
          const row = (
            await observer.query(
              "SELECT state, version_id, attempts FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(row.state, "succeeded");
          assert.equal(row.version_id, versionId);
          assert.equal(Number(row.attempts), 2);
        },
      );

      await t.test(
        "an orphan directory past its grace period is collected, a named one is not",
        async () => {
          // What a worker killed between the write and the commit leaves behind:
          // a version directory the row-driven scan cannot see.
          const orphan = randomUUID();
          await files.writeFeedVersion(
            orphan,
            Buffer.from("192.0.2.0/24,US,,orphan,\r\n", "utf8"),
          );
          const named = randomUUID();
          const namedBytes = Buffer.from("192.0.2.0/24,US,,named,\r\n", "utf8");
          await files.writeFeedVersion(named, namedBytes);
          const target = await record(owner, 64526);
          await observer.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,1,'successful',$3,$4,1)`,
            [named, target.id, sha256(namedBytes), namedBytes.byteLength],
          );
          await observer.query(
            "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
            [target.id, named],
          );
          const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
          await utimes(join(storage, orphan), old, old);
          await utimes(join(storage, named), old, old);

          const report = await runFeedGc(
            {
              ...process.env,
              FEED_GC_GRACE_SECONDS: "60",
              FEED_GC_LEASE_SECONDS: "60",
            },
            { pool: database.pool, storageRoot: storage },
          );
          assert.equal(report.state, "collected");
          assert.deepEqual(
            report.orphans.deleted.map((item) => item.versionId),
            [orphan],
          );
          assert.equal(await exists(join(storage, orphan)), false);
          assert.equal(await exists(join(storage, named)), true);
          // The pointer's bytes are still the ones it names.
          const after = await served(target.publicId);
          assert.ok(after);
          assert.equal(after.feed.versionId, named);
        },
      );

      await t.test(
        "a running backup makes the orphan sweep delete nothing and say it skipped",
        async () => {
          const orphan = randomUUID();
          await files.writeFeedVersion(
            orphan,
            Buffer.from("192.0.2.0/24,US,,held,\r\n", "utf8"),
          );
          const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
          await utimes(join(storage, orphan), old, old);
          const holder = randomUUID();
          await observer.query(
            `INSERT INTO backup_runs (id, state, barrier_acquired_at, barrier_expires_at)
             VALUES ($1,'running', clock_timestamp(), clock_timestamp() + interval '10 minutes')`,
            [holder],
          );
          await observer.query(
            `UPDATE backup_barrier SET holder = $1, acquired_at = clock_timestamp(),
                    expires_at = clock_timestamp() + interval '10 minutes'
              WHERE key = 'global'`,
            [holder],
          );
          try {
            const report = await runFeedGc(
              {
                ...process.env,
                FEED_GC_GRACE_SECONDS: "60",
                FEED_GC_LEASE_SECONDS: "60",
              },
              { pool: database.pool, storageRoot: storage },
            );
            assert.equal(report.state, "skipped");
            assert.equal(report.reason, "backup_live");
            assert.deepEqual(report.orphans.deleted, []);
            assert.equal(report.orphans.kept >= 1, true);
            assert.equal(await exists(join(storage, orphan)), true);
          } finally {
            await observer.query(
              `UPDATE backup_barrier SET holder = NULL, acquired_at = NULL, expires_at = NULL
               WHERE key = 'global'`,
            );
            await observer.query(
              "UPDATE backup_runs SET state='failed', failure_code='aborted', finished_at=clock_timestamp() WHERE id=$1",
              [holder],
            );
            // This subtest's own litter: the backup taken next must not carry it.
            await files.discardFeedVersion(orphan);
          }
        },
      );

      // A session and a passkey, so the drill's identity comparison has counts
      // that can actually be lost. No TOTP material: the MFA check then reports
      // "none" and needs no keys.
      const passkeyAccount = randomUUID();
      await observer.query(
        "INSERT INTO mfa_accounts (id, user_id, enabled) VALUES ($1,$2,false)",
        [passkeyAccount, owner],
      );
      await observer.query(
        `INSERT INTO passkey_credentials (id, user_id, account_id, public_key, counter, backup_eligible, backed_up)
         VALUES ($1,$2,$3,'fault-test-public-key',0,true,false)`,
        [`fault-passkey-${randomUUID()}`, owner, passkeyAccount],
      );
      await observer.query(
        `INSERT INTO sessions (user_id, token_digest, purpose, auth_version,
                               expires_at, password_verified_at, mfa_verified_at)
         VALUES ($1,$2,'full',1, clock_timestamp() + interval '1 day',
                 clock_timestamp(), clock_timestamp())`,
        [owner, sha256(randomBytes(32))],
      );

      const env = {
        ...process.env,
        PG_DATABASE_URL: databaseUrl(database.name),
      };

      await t.test(
        "a drill over the extended checks passes, then fails when the restored identity counts differ",
        async () => {
          const report = await runBackup(env, {
            pool: database.pool,
            storageRoot: storage,
            backupDir: backups,
          });
          assert.equal(report.state, "succeeded", report.message ?? "");
          assert.ok(report.directory);
          const cleanBackup = report.directory;
          const manifest = JSON.parse(
            await readFile(join(cleanBackup, manifestFileName), "utf8"),
          ) as BackupManifest;
          assert.equal(manifest.schemaVersion, 2);
          const sourceCounts = (
            await observer.query(
              `SELECT (SELECT count(*) FROM sessions)::int AS sessions,
                      (SELECT count(*) FROM passkey_credentials)::int AS passkeys,
                      (SELECT count(*) FROM users)::int AS users,
                      (SELECT count(*) FROM feed_pointers)::int AS pointers`,
            )
          ).rows[0];
          assert.deepEqual(manifest.identity, {
            sessions: sourceCounts.sessions,
            passkeys: sourceCounts.passkeys,
          });
          assert.ok(sourceCounts.sessions > 0);
          assert.equal(sourceCounts.passkeys, 1);

          const clean = await runBackupDrill(
            { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
            { directory: cleanBackup, pool: admin },
          );
          assert.equal(
            clean.state,
            "succeeded",
            `${clean.failure}: ${clean.message}`,
          );
          assert.equal(clean.checks.identity.state, "verified");
          assert.equal(clean.checks.identity.sessions, sourceCounts.sessions);
          assert.equal(clean.checks.identity.passkeys, sourceCounts.passkeys);
          assert.deepEqual(clean.checks.identity.differs, []);
          assert.equal(clean.checks.ownership.ownerMismatch, 0);
          assert.equal(clean.checks.access.state, "verified");
          assert.equal(clean.checks.access.read, true);
          assert.equal(clean.checks.access.write, true);
          assert.equal(clean.restore.dropped, true);
          assert.equal(
            await drillDatabaseExists(admin, clean.restore.database),
            false,
            "the drill's own scratch database is gone",
          );

          // The counts are not part of the artefact digest, exactly like the
          // takedown counts: only the recorded expectation catches a loss.
          const forged = await mkdtemp(
            join(tmpdir(), "geofeed-drill-identity-"),
          );
          const directory = join(forged, "backup");
          await cp(cleanBackup, directory, { recursive: true });
          try {
            const patched = JSON.parse(
              await readFile(join(directory, manifestFileName), "utf8"),
            ) as BackupManifest;
            patched.identity.sessions += 1;
            patched.identity.passkeys += 1;
            await writeFile(
              join(directory, manifestFileName),
              `${JSON.stringify(patched, null, 2)}\n`,
            );
            const failed = await runBackupDrill(
              { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
              { directory, pool: admin },
            );
            assert.equal(failed.state, "failed");
            assert.equal(failed.failure, "mismatch");
            assert.deepEqual(failed.checks.identity.differs, [
              "sessions",
              "passkeys",
            ]);
            assert.equal(failed.checks.identity.state, "failed");
            assert.equal(failed.restore.dropped, true);
            assert.equal(
              await drillDatabaseExists(admin, failed.restore.database),
              false,
              "no scratch database survived",
            );
          } finally {
            await rm(forged, { recursive: true, force: true });
          }
          // The source database was never written by the drill: the same counts
          // it held before the drill are the ones it holds after it.
          const afterCounts = (
            await observer.query(
              `SELECT (SELECT count(*) FROM users)::int AS users,
                      (SELECT count(*) FROM sessions)::int AS sessions,
                      (SELECT count(*) FROM passkey_credentials)::int AS passkeys,
                      (SELECT count(*) FROM feed_pointers)::int AS pointers`,
            )
          ).rows[0];
          assert.deepEqual(afterCounts, sourceCounts);
        },
      );

      await t.test(
        "a restored prefix whose owner is not its record's owner fails the drill",
        async () => {
          // Only direct SQL can produce this: the row survives, its record
          // survives, and the two disagree about who owns the prefix. The current
          // schema's composite foreign key makes the state unreachable in a live
          // database, which is exactly why the drill checks it: a backup taken
          // before that constraint existed restores without it.
          const victim = await record(owner, 64527);
          const otherOwner = await user();
          await observer.query(
            "ALTER TABLE prefixes DROP CONSTRAINT prefixes_owner_asn_fk",
          );
          await observer.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'198.51.100.0/24','US')`,
            [otherOwner, victim.id],
          );
          const report = await runBackup(env, {
            pool: database.pool,
            storageRoot: storage,
            backupDir: backups,
          });
          assert.equal(report.state, "succeeded", report.message ?? "");
          assert.ok(report.directory);
          try {
            const drill = await runBackupDrill(
              { ...env, DRILL_EMAIL: undefined, DRILL_PASSWORD: undefined },
              { directory: report.directory, pool: admin },
            );
            assert.equal(drill.state, "failed");
            assert.equal(drill.failure, "mismatch");
            assert.equal(drill.checks.ownership.ownerMismatch, 1);
            assert.equal(drill.checks.ownership.orphans, 0);
            assert.equal(drill.restore.dropped, true);
            assert.equal(
              await drillDatabaseExists(admin, drill.restore.database),
              false,
            );
          } finally {
            // Leaves the shared database as the rest of the suite expects it:
            // the row goes first, then the constraint the live schema always has.
            await observer.query(
              "DELETE FROM prefixes WHERE user_asn_id=$1 AND canonical_cidr='198.51.100.0/24'",
              [victim.id],
            );
            await observer.query(
              `ALTER TABLE prefixes ADD CONSTRAINT prefixes_owner_asn_fk
                 FOREIGN KEY (user_id, user_asn_id)
                 REFERENCES user_asns (user_id, id)`,
            );
          }
        },
      );

      await t.test(
        "a secret carried by a fault never reaches a log line or an audit row",
        async () => {
          // 1. The layer itself: a fault text naming every shape the product
          // creates, and a nested object that names a secret by its key.
          const line = logLine("feed-worker", "failed", {
            state: "failed",
            failureCode: "generation_failed",
            error: `upstream said password=${faultSecrets.password} token=${faultSecrets.token} seed=${faultSecrets.seed} recovery_code=${faultSecrets.recovery}`,
            nested: { password: faultSecrets.password },
          });
          for (const secret of Object.values(faultSecrets))
            assert.equal(
              line.includes(secret),
              false,
              `the log line must not carry ${secret}`,
            );
          assert.ok(line.includes(redactionMarker));
          const logged = JSON.parse(line) as Record<string, unknown>;
          assert.equal(logged.scope, "feed-worker");
          assert.equal(logged.event, "failed");
          // A key nobody allowlisted keeps its name and loses its value.
          assert.equal(logged.nested, redactionMarker);

          // A connection string in a fault message: the credentials go, the rest
          // of the sentence stays readable. This is the shape the worker's outer
          // catch prints.
          const dsn = `postgresql://geofeed:${faultSecrets.password}@db.internal:5432/geofeed`;
          const dsnLine = logLine("feed-worker", "failed", {
            error: faultText(new Error(`could not connect: ${dsn}`)),
          });
          assert.equal(dsnLine.includes(faultSecrets.password), false);
          assert.match(dsnLine, /postgresql:\/\/geofeed:\[redacted\]@db\.internal/);
          assert.equal(
            JSON.parse(dsnLine).error.includes(faultSecrets.password),
            false,
          );

          // The clean-up of stale accounts says how many and which codes. A
          // fault's own words never get there, and neither does whose account
          // it was.
          const address = "somebody@example.test";
          assert.deepEqual(
            [
              Object.assign(new Error(`Key (email)=(${address}) exists`), {
                code: "23505",
              }),
              new TypeError(address),
              address,
              undefined,
            ].map(faultCode),
            ["23505", "TypeError", "unknown", "unknown"],
          );
          // The driver's faults that come with no code get a word each, for
          // the whole message and nothing that merely holds it.
          assert.deepEqual(
            [
              "timeout exceeded when trying to connect",
              "Connection terminated due to connection timeout",
              "timeout expired",
              "Connection terminated unexpectedly",
              "Client has encountered a connection error and is not queryable",
              `timeout expired for ${address}`,
              `${address}: Connection terminated unexpectedly`,
            ].map((message) => faultCode(new Error(message))),
            [
              "connect_timeout",
              "connect_timeout",
              "connect_timeout",
              "connection_lost",
              "connection_lost",
              "Error",
              "Error",
            ],
          );
          const counts = {
            erased: 2,
            failed: 1,
            overdue: 1,
            errors: { "23505": 1 },
            durationMs: 7,
          };
          const { at, ...cleanup } = JSON.parse(
            logLine("account-cleanup", "finished", {
              ...counts,
              email: address,
              userId: owner,
            }),
          );
          assert.ok(Date.parse(at));
          assert.deepEqual(cleanup, {
            scope: "account-cleanup",
            event: "finished",
            ...counts,
            email: redactionMarker,
            userId: redactionMarker,
          });

          // 2. The audit writer: metadata with an unvetted key is refused before
          // the row is written, and a free-text justification is scrubbed.
          assert.throws(
            () => redactAuditMetadata({ password: faultSecrets.password }),
            (error: unknown) => error instanceof RedactionError,
          );
          assert.throws(
            () =>
              redactAuditMetadata({ before: { secret: faultSecrets.token } }),
            (error: unknown) => error instanceof RedactionError,
          );
          // A list only under the keys that hold ids (Replace…'s deleted
          // entries), and there only a list of ids (ticket 4, AC9): anything
          // else under them is refused in words that say so, and another key
          // holding a list keeps its own refusal.
          const refused = (metadata: Record<string, unknown>, text: string) =>
            assert.throws(
              () => redactAuditMetadata(metadata),
              (error: unknown) =>
                error instanceof RedactionError && error.message === text,
              String(Object.keys(metadata)),
            );
          for (const key of ["asnId", "before"])
            refused(
              { [key]: ["a"] },
              `Audit metadata key "${key}" may not hold a list.`,
            );
          const id = "c0a80101-0000-4000-8000-000000000001";
          // A hole, where a dense list has an item.
          const holey: string[] = [];
          holey[1] = id;
          const notIds: [string, unknown][] = [
            ["cityIds", id],
            ["zipcodeIds", { 0: id, length: 1 }],
            ["cityIds", holey],
            ["zipcodeIds", [id, undefined]],
            ["cityIds", [null]],
            ["zipcodeIds", [7]],
            ["cityIds", [{ secret: faultSecrets.token }]],
            ["zipcodeIds", [faultSecrets.token]],
            ["cityIds", [id.toUpperCase()]],
            ["zipcodeIds", [` ${id}`]],
          ];
          for (const [key, value] of notIds)
            refused(
              { [key]: value },
              `Audit metadata key "${key}" must hold a list of ids.`,
            );
          // A list of ids is stored as it is, an empty one too.
          assert.deepEqual(
            redactAuditMetadata({ asnId: id, cityIds: [id], zipcodeIds: [] }),
            { asnId: id, cityIds: [id], zipcodeIds: [] },
          );
          // In a write, the refusal rolls back the change it was audited with,
          // and no row is written. (`record` is this test's worker line below.)
          const probe = (
            await observer.query(
              "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64528) RETURNING id",
              [owner],
            )
          ).rows[0].id as string;
          const written = async () =>
            (
              await observer.query(
                `SELECT (SELECT revision FROM user_asns WHERE id = $1) AS revision,
                        (SELECT count(*)::int FROM identity_audit_events
                          WHERE action = 'replace_delete_locations'
                            AND target_user_id = $2) AS audits`,
                [probe, owner],
              )
            ).rows[0] as { revision: number; audits: number };
          const audited = (cityIds: unknown) => {
            const scope: AuthorizationScope = {};
            return store.authorizedWrite(token.token, scope, async (tx) => {
              await tx.query(
                "UPDATE user_asns SET revision = revision + 1 WHERE id = $1",
                [probe],
              );
              scope.audit = {
                action: "replace_delete_locations",
                metadata: { asnId: probe, cityIds, zipcodeIds: [] },
              };
            });
          };
          const unwritten = await written();
          for (const cityIds of [id, holey, [id.toUpperCase()]]) {
            await assert.rejects(
              audited(cityIds),
              (error: unknown) =>
                error instanceof RedactionError &&
                error.message ===
                  'Audit metadata key "cityIds" must hold a list of ids.',
            );
            assert.deepEqual(await written(), unwritten);
          }
          await audited([id]);
          assert.deepEqual(await written(), {
            revision: unwritten.revision + 1,
            audits: unwritten.audits + 1,
          });

          const target = await user();
          await observer.query(
            "UPDATE users SET role='platform_admin' WHERE id=$1",
            [owner],
          );
          try {
            const operator = await store
              .issueSession(owner, "password_verified", fixture)
              .then((limited) =>
                store.rotateSession(limited.token, "full", fixture),
              );
            const reason = `verified by phone; password=${faultSecrets.password} token=${faultSecrets.token}`;
            await store.resetAccountMfa(
              operator.token,
              target,
              { reason, verification: `seed ${faultSecrets.seed}` },
              async () => undefined,
            );
            const audit = (
              await observer.query(
                "SELECT metadata FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
                [target],
              )
            ).rows[0].metadata as Record<string, unknown>;
            const stored = JSON.stringify(audit);
            for (const secret of Object.values(faultSecrets))
              assert.equal(stored.includes(secret), false, secret);
            assert.match(String(audit.reason), /\[redacted\]/);
            assert.match(String(audit.verification), /\[redacted\]/);
          } finally {
            await observer.query("UPDATE users SET role='user' WHERE id=$1", [
              owner,
            ]);
          }

          // 3. Every audit row this suite produced, scanned as one blob.
          const all = JSON.stringify(
            (
              await observer.query(
                "SELECT metadata FROM identity_audit_events WHERE metadata IS NOT NULL",
              )
            ).rows,
          );
          for (const secret of Object.values(faultSecrets))
            assert.equal(all.includes(secret), false, secret);
          assert.doesNotMatch(all, /\$argon2id\$/);
          assert.doesNotMatch(all, /[A-Z2-7]{32}/);

          // 4. The real worker command, with a credential in its environment: its
          // own output is scanned, and it must still print one JSON line.
          const secret = `worker-${faultSecrets.password}`;
          const output = await new Promise<string>((resolve) => {
            execFile(
              process.execPath,
              ["--import", "tsx", "scripts/feed-worker.ts"],
              {
                timeout: 60_000,
                env: {
                  ...process.env,
                  PG_DATABASE_URL: `postgresql://worker:${encodeURIComponent(secret)}@127.0.0.1:59999/geofeed_dev`,
                },
              },
              (error, stdout, stderr) =>
                resolve(`${stdout}${stderr}${error ? "" : ""}`),
            );
          });
          assert.equal(output.includes(secret), false, "the worker echoed it");
          assert.equal(output.includes(accountPassword), false);
          const workerLines = output
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("{"));
          assert.ok(workerLines.length > 0, "the worker prints a JSON line");
          const record = JSON.parse(workerLines.at(-1)!) as Record<
            string,
            unknown
          >;
          assert.equal(record.scope, "feed-worker");
          assert.equal(record.event, "failed");

          // 5. The same command as both sites run it, with no database to reach:
          // the clean-up of stale accounts says so in one line and waits for its
          // next hour, while the publishing goes on asking for work.
          const { ended, looped } = await new Promise<{
            ended: boolean;
            looped: string;
          }>((resolve) => {
            const child = execFile(
              process.execPath,
              ["--import", "tsx", "scripts/feed-worker.ts", "--loop"],
              {
                timeout: 60_000,
                env: {
                  ...process.env,
                  FEED_WORKER_TICK_MS: "100",
                  PG_DATABASE_URL: `postgresql://worker:${encodeURIComponent(secret)}@127.0.0.1:59999/geofeed_dev`,
                },
              },
              (error, stdout, stderr) =>
                resolve({ ended: !error, looped: `${stdout}${stderr}` }),
            );
            let asked = 0;
            child.stderr!.on("data", (chunk) => {
              asked += String(chunk).split("ECONNREFUSED").length - 1;
              if (asked >= 3 && !child.killed) child.kill("SIGTERM");
            });
          });
          assert.ok(ended, "it stops when it is told to");
          assert.equal(looped.includes(secret), false, "the worker echoed it");
          const said = looped
            .split("\n")
            .filter((line) => line.includes('"account-cleanup"'))
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          assert.equal(said.length, 1);
          assert.equal(said[0].event, "failed");
          assert.equal(said[0].overdue, null);
          assert.deepEqual(said[0].errors, { ECONNREFUSED: 1 });
        },
      );

      // The suite's own invariant, checked once at the end: no failover path left
      // a job in a non-terminal state, and no pointer names another record's
      // version.
      const leftovers = (
        await observer.query(
          `SELECT (SELECT count(*) FROM feed_jobs WHERE state IN ('queued','running'))::int AS active,
                  (SELECT count(*) FROM feed_pointers p
                     JOIN feed_versions v ON v.id = p.version_id
                    WHERE v.user_asn_id <> p.user_asn_id)::int AS crossed`,
        )
      ).rows[0];
      assert.equal(leftovers.active, 0);
      assert.equal(leftovers.crossed, 0);
    } finally {
      await observer.end().catch(() => undefined);
      await closeDatabase(admin, database);
      await rm(storage, { recursive: true, force: true });
      await rm(backups, { recursive: true, force: true });
      await admin.end();
    }
  },
);
