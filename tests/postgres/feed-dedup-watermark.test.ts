// Red-team E6-F5/E1-F6 regression suite (fix-feed-write-quota and the
// as_number index): publishing identical bytes must not open a new version,
// the disk watermark gate must answer from real filesystem facts, and the
// numeric-address lookup must run on the index, not a table scan.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { quoteSchema } from "../../src/infra/db/migrate";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  storageWatermarkBreached,
  storageWatermarkMinBytes,
} from "../../src/infra/feed-store/watermark";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import type {
  PrefixLookup,
  PrefixOverview,
} from "../../src/modules/publication/ports/generator";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

const fakeLookup = (): PrefixLookup => ({
  async overview(): Promise<PrefixOverview> {
    return { relatedPrefixes: [], originAsn: null };
  },
});

test(
  "feed dedup, disk watermark and the as_number index",
  { timeout: 120_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      name = await testSchema(admin, "feed_dedup_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const jobs = new PostgresFeedJobs(store);
      const queue = new PostgresFeedQueue(pool);
      const source = new PostgresFeedSource(pool);
      const generator = new LegacyFeedGenerator();
      const files = new FileFeedStore(
        await mkdtemp(join(tmpdir(), "geofeed-dedup-")),
      );

      const { user, record: asnRecord, full } = catalogRows(admin, store);
      const userId = await user();
      const asnId = (await asnRecord(userId, 64512)).id;
      const token = await full(userId);
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States')",
      );
      await admin.query(
        `INSERT INTO subdivisions (country_code, code, name)
         VALUES ('US','CA','California')`,
      );
      await admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
       VALUES ($1,$2,'203.0.113.0/24','US')`,
        [userId, asnId],
      );
      const publish = async () => {
        await jobs.enqueue(token, asnId, randomUUID());
        return runOneFeedJob({
          queue,
          source,
          generator,
          lookup: fakeLookup(),
          files,
        });
      };
      const versionCount = async () =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      const pointerVersion = async () =>
        (
          await admin.query(
            "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
            [asnId],
          )
        ).rows[0]?.version_id as string | undefined;
      const jobRow = async (jobId: string) =>
        (
          await admin.query(
            "SELECT state, version_id FROM feed_jobs WHERE id=$1",
            [jobId],
          )
        ).rows[0] as { state: string; version_id: string | null };

      await t.test("identical bytes open no new version", async () => {
        const first = await publish();
        assert.equal(first.state, "succeeded");
        assert.ok(first.versionId);
        assert.equal(await versionCount(), 1);
        const servedBefore = await pointerVersion();

        const second = await publish();
        assert.equal(second.state, "succeeded");
        // The unchanged finish: success, but no new version was written.
        assert.equal(second.versionId, undefined);
        assert.equal(await versionCount(), 1);
        assert.equal(await pointerVersion(), servedBefore);

        // Even when input_revision drifted (e.g. migration-imported NULL or a
        // revert back to identical bytes), an unchanged publish catches up
        // `feed_versions.input_revision` so the record leaves the draft state.
        await admin.query(
          "UPDATE user_asns SET input_revision = input_revision + 1 WHERE id = $1",
          [asnId],
        );
        const third = await publish();
        assert.equal(third.state, "succeeded");
        assert.equal(third.versionId, undefined);
        assert.equal(await versionCount(), 1);
        const revs = (
          await admin.query(
            `SELECT a.input_revision AS asn_rev, v.input_revision AS ver_rev
               FROM user_asns a
               JOIN feed_pointers p ON p.user_asn_id = a.id
               JOIN feed_versions v ON v.id = p.version_id
              WHERE a.id = $1`,
            [asnId],
          )
        ).rows[0] as { asn_rev: number; ver_rev: number };
        assert.equal(Number(revs.ver_rev), Number(revs.asn_rev));
      });

      await t.test("changed bytes still publish a fresh version", async () => {
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
         VALUES ($1,$2,'203.0.114.0/24','US')`,
          [userId, asnId],
        );
        const third = await publish();
        assert.equal(third.state, "succeeded");
        assert.ok(third.versionId);
        assert.equal(await versionCount(), 2);
        assert.equal(await pointerVersion(), third.versionId);
        // The old bytes are back: a fourth publish of the original content is a
        // real change against what is served, so it opens a new version.
        await admin.query(
          "DELETE FROM prefixes WHERE user_asn_id=$1 AND canonical_cidr='203.0.114.0/24'",
          [asnId],
        );
        const fourth = await publish();
        assert.equal(fourth.state, "succeeded");
        assert.ok(fourth.versionId);
        assert.equal(await versionCount(), 3);
      });

      await t.test("completeUnchanged refuses a moved pointer", async () => {
        await jobs.enqueue(token, asnId, randomUUID());
        const claim = await queue.claim();
        assert.ok(claim);
        const served = await queue.currentContentSha(asnId);
        assert.ok(served);
        // A digest that is not what the pointer serves must answer `stale`,
        // never count as a publish.
        const answer = await queue.completeUnchanged(claim, "0".repeat(64));
        assert.equal(answer, "stale");
        const row = await jobRow(claim.id);
        assert.equal(row.state, "running");
      });

      await t.test(
        "the as_number index carries the numeric lookup",
        async () => {
          const indexes = (
            await admin.query(
              "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND indexname='user_asns_as_number_idx'",
              [name],
            )
          ).rows[0];
          assert.ok(
            indexes,
            "the 0026 migration must create user_asns_as_number_idx",
          );
          const plan = (
            await admin.query(
              "EXPLAIN (FORMAT JSON) SELECT id FROM user_asns WHERE as_number = 64512",
            )
          ).rows[0] as { "Query Plan": unknown[] };
          const text = JSON.stringify(plan);
          assert.match(text, /Index (Only )?Scan/);
          assert.doesNotMatch(text, /Seq Scan on user_asns/);
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);

test("storage watermark gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "geofeed-watermark-"));
  const env = { FEED_STORAGE_DIR: dir };

  // Defaults: a floor of 2048 MiB, disabled with 0.
  assert.equal(storageWatermarkMinBytes({ ...env }), 2048 * 1024 * 1024);
  assert.equal(
    storageWatermarkMinBytes({ ...env, FEED_STORAGE_MIN_FREE_MB: "0" }),
    0,
  );
  assert.equal(
    storageWatermarkMinBytes({ ...env, FEED_STORAGE_MIN_FREE_MB: "512" }),
    512 * 1024 * 1024,
  );

  // A real filesystem with plenty free: not breached.
  assert.equal(await storageWatermarkBreached({ ...env }), false);

  // A floor no filesystem can pass: breached — the flood stops here.
  assert.equal(
    await storageWatermarkBreached({
      ...env,
      FEED_STORAGE_MIN_FREE_MB: String(2 ** 20),
    }),
    true,
  );

  // Disabled: never breached.
  assert.equal(
    await storageWatermarkBreached({
      ...env,
      FEED_STORAGE_MIN_FREE_MB: "0",
    }),
    false,
  );

  // A missing root must not shadow the write path's own error.
  assert.equal(
    await storageWatermarkBreached({
      FEED_STORAGE_DIR: "/nonexistent-geofeed-root",
      FEED_STORAGE_MIN_FREE_MB: "1",
    }),
    false,
  );
});
