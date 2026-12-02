import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { runFeedGc } from "../../src/infra/backup/collect";
import { runCutoverCheck } from "../../src/infra/cutover/check";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresFeedHistory } from "../../src/infra/db/feed-history";
import { PostgresFeedQueue } from "../../src/infra/db/feed-jobs";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { runMigrationImport } from "../../src/infra/migration/import";
import {
  asnDeleteBlockedMessage,
  asnDeleteGoneMessage,
} from "../../src/modules/catalog/messages";
import { catalogHandlers } from "../../src/server/catalog/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

/*
 * The owner's hard delete (SPEC-user-asn-delete, CAP-1..CAP-7). One row of the
 * spec's I/O matrix per subtest: the happy path that removes every dependent row,
 * the indistinguishable misses, the takedown refusal, the request edges, the
 * publish race, the number-level tombstone, the re-add, the GC handoff and the
 * migration/cutover terminal state.
 */

const rootConfig = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const api = "https://catalog.example/api/manage/asns";

/** Rebuild the guarded test URL for one database name. */
function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user),
    secret = encodeURIComponent(rootConfig.password),
    host = rootConfig.host.includes(":")
      ? `[${rootConfig.host}]`
      : rootConfig.host,
    query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

const csv = "203.0.113.0/24,US,US-CA,San Jose,94107\r\n";

test("owner hard delete of an ASN record", { timeout: 180_000 }, async (t) => {
  const root = createPostgresPool(rootConfig);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-hard-delete-"));
  const dataDir = await mkdtemp(join(tmpdir(), "geofeed-hard-delete-data-"));
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
    );
    name = await testSchema(admin, "asn_delete_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const identity = new PostgresIdentityStore(pool);
    const asns = new PostgresUserAsns(identity);
    const handlers = catalogHandlers(() => ({ asns, origin }));
    const publication = new PostgresPublication(pool);
    const files = new FileFeedStore(storage);
    const queue = new PostgresFeedQueue(pool);
    const rows = catalogRows(admin, identity);
    const newUser = () => rows.user();
    const record = (userId: string, asNumber: number) =>
      rows.record(userId, asNumber);
    const full = (userId: string) => rows.full(userId);

    const count = async (sql: string, values: unknown[] = []) =>
      Number((await admin.query(sql, values)).rows[0].n);

    const deleteRequest = (
      asnId: string,
      options: {
        token?: string;
        origin?: string;
        body?: string;
        contentType?: string;
      } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return handlers.remove(
        new Request(`${api}/${asnId}/delete`, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        }),
        asnId,
      );
    };

    const auditsFor = (userId: string) =>
      count(
        "SELECT count(*)::int AS n FROM identity_audit_events WHERE target_user_id = $1",
        [userId],
      );

    const tombstoneOf = async (asNumber: number) =>
      (
        await admin.query(
          "SELECT as_number, retired_by_user_id FROM retired_as_numbers WHERE as_number = $1",
          [asNumber],
        )
      ).rows[0];

    /** A migration run, so aliases and map rows have a parent to name. */
    async function migrationRun(): Promise<string> {
      return (
        await admin.query(
          "INSERT INTO migration_runs (source_sha256) VALUES (repeat('a', 64)) RETURNING id",
        )
      ).rows[0].id as string;
    }

    /** One version row plus the immutable file the pointer would serve. */
    async function version(
      userAsnId: string,
      bytes: Buffer,
      options: { pointer?: boolean; number?: number } = {},
    ): Promise<string> {
      const id = randomUUID();
      await files.writeFeedVersion(id, bytes);
      await admin.query(
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
           VALUES ($1, $2, $3, 'successful', $4, $5, 1)`,
        [id, userAsnId, options.number ?? 1, sha256(bytes), bytes.byteLength],
      );
      if (options.pointer)
        await admin.query(
          "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
          [userAsnId, id],
        );
      return id;
    }

    /**
     * Every dependent row the matrix names, under one record: prefixes, two
     * versions with a pointer, a queued job, a pending sync candidate, the
     * migration alias and the map rows that name them.
     */
    async function seeded(
      userId: string,
      asNumber: number,
    ): Promise<{
      recordId: string;
      publicId: string;
      prefixIds: string[];
      versionIds: string[];
      versionId: string;
      runId: string;
    }> {
      const asn = await record(userId, asNumber);
      const prefixIds: string[] = [];
      for (const cidr of ["192.0.2.0/24", "198.51.100.0/24"]) {
        prefixIds.push(
          (
            await admin.query(
              "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1,$2,$3::cidr) RETURNING id",
              [userId, asn.id, cidr],
            )
          ).rows[0].id as string,
        );
      }
      const versionIds = [
        await version(asn.id, Buffer.from(csv), { number: 1 }),
        await version(asn.id, Buffer.from(csv), {
          number: 2,
          pointer: true,
        }),
      ];
      const versionId = versionIds[1];
      await admin.query(
        `INSERT INTO feed_jobs (user_asn_id, requested_by, idempotency_key,
             requester_auth_version, owner_auth_version, record_revision, deadline_at)
           SELECT $1, $2, $3, auth_version, auth_version, 1,
                  clock_timestamp() + interval '60 seconds'
             FROM users WHERE id = $2`,
        [asn.id, userId, randomUUID().replaceAll("-", "")],
      );
      await admin.query(
        `INSERT INTO prefix_sync_candidates
             (user_asn_id, record_revision, input_digest, affected_prefix_ids, expires_at)
           VALUES ($1, 1, $2, ARRAY[$3]::uuid[], clock_timestamp() + interval '15 minutes')`,
        [asn.id, "b".repeat(64), prefixIds[0]],
      );
      const runId = await migrationRun();
      await admin.query(
        "INSERT INTO legacy_feed_aliases (as_number, user_asn_id, run_id) VALUES ($1,$2,$3)",
        [asNumber, asn.id, runId],
      );
      const mapRow = (table: string, legacyId: number, targetId: string) =>
        admin.query(
          "INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id) VALUES ($1,$2,$3,$4,$5)",
          [table, legacyId, userId, targetId, runId],
        );
      await mapRow("ASNs", 90, asn.id);
      await mapRow("Prefixes", 91, prefixIds[0]);
      await mapRow("Feeds", 92, versionId);
      return {
        recordId: asn.id,
        publicId: asn.publicId,
        prefixIds,
        versionIds,
        versionId,
        runId,
      };
    }

    await t.test(
      "the happy path removes every dependent row, keeps the file and writes one audit",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const seed = await seeded(owner, 64500);
        const before = await auditsFor(owner);
        const response = await deleteRequest(seed.recordId, { token });
        assert.equal(response.status, 200);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "ASN deleted.",
          data: { asnId: seed.recordId, asNumber: 64500 },
        });

        for (const [sql, values] of [
          [
            "SELECT count(*)::int AS n FROM user_asns WHERE id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM prefixes WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM prefix_sync_candidates WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM legacy_feed_aliases WHERE user_asn_id = $1",
            [seed.recordId],
          ],
          [
            "SELECT count(*)::int AS n FROM legacy_id_map WHERE target_id = $1",
            [seed.recordId],
          ],
        ] as const)
          assert.equal(await count(sql, [...values]), 0, sql);
        // The prefixes' and version's own map rows point nowhere now.
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM legacy_id_map WHERE target_id = ANY($1::uuid[])",
            [[seed.prefixIds[0], seed.versionId]],
          ),
          0,
        );

        const tombstone = await tombstoneOf(64500);
        assert.equal(tombstone.retired_by_user_id, owner);
        // The bytes are the file tree's problem: deletion removes the row, not
        // the artefact, and only `feed-gc` may unlink it (AD-9).
        assert.deepEqual(
          (await readdir(join(storage, seed.versionId))).sort(),
          ["geofeed.csv"],
        );
        assert.equal((await auditsFor(owner)) - before, 1);
        const audit = (
          await admin.query(
            `SELECT actor_user_id, target_user_id, action, metadata
                 FROM identity_audit_events WHERE target_user_id = $1`,
            [owner],
          )
        ).rows[0];
        assert.equal(audit.actor_user_id, owner);
        assert.equal(audit.action, "hard_delete_asn");
        assert.deepEqual(audit.metadata, {
          asnId: seed.recordId,
          asNumber: 64500,
        });
        // Nothing serves the record, and the list no longer holds it.
        assert.equal(await publication.currentFeed(seed.publicId), null);
        const listed = await handlers.list(
          new Request(api, {
            headers: { cookie: `geofeed_pg_session=${token}` },
          }),
        );
        assert.deepEqual(
          ((await listed.json()).data as { asns: unknown[] }).asns,
          [],
        );
      },
    );

    await t.test(
      "an unknown, foreign or already deleted id is one 404 with nothing written",
      async () => {
        const owner = await newUser();
        const other = await newUser();
        const token = await full(owner);
        const foreign = await record(other, 64502);
        const own = await record(owner, 64503);
        assert.equal(
          (await deleteRequest(own.id, { token })).status,
          200,
          "the owner's own record goes first",
        );
        const auditBefore = await auditsFor(other);
        const ownerAudits = await auditsFor(owner);

        const bodies: string[] = [];
        for (const asnId of [foreign.id, randomUUID(), own.id]) {
          const response = await deleteRequest(asnId, { token });
          assert.equal(response.status, 404);
          noStore(response);
          const body = await response.text();
          assert.equal(JSON.parse(body).message, asnDeleteGoneMessage);
          bodies.push(body);
        }
        assert.equal(new Set(bodies).size, 1, "one indistinguishable body");
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM user_asns WHERE id = $1",
            [foreign.id],
          ),
          1,
        );
        assert.equal(await auditsFor(other), auditBefore, "zero audits");
        assert.equal(await auditsFor(owner), ownerAudits, "zero audits");
        assert.equal(await tombstoneOf(64502), undefined);
      },
    );

    await t.test(
      "a blocked record is refused with 409 and nothing is written",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const asn = await record(owner, 64504);
        await admin.query(
          "UPDATE user_asns SET moderation_block = true WHERE id = $1",
          [asn.id],
        );
        const before = await auditsFor(owner);
        const response = await deleteRequest(asn.id, { token });
        assert.equal(response.status, 409);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: "conflict",
          message: asnDeleteBlockedMessage,
        });
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM user_asns WHERE id = $1",
            [asn.id],
          ),
          1,
        );
        assert.equal(await auditsFor(owner), before);
        assert.equal(await tombstoneOf(64504), undefined);
      },
    );

    await t.test(
      "the request edges are ordered: origin, then cookie, then body, then path",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const asn = await record(owner, 64505);

        for (const options of [
          { token, origin: "https://evil.example" },
          { origin: "https://evil.example", body: "not json" },
        ]) {
          const response = await deleteRequest(asn.id, options);
          assert.equal(response.status, 403, JSON.stringify(options));
          noStore(response);
          assert.equal((await response.json()).code, "origin_not_allowed");
        }

        const anonymous = await deleteRequest(asn.id, { body: "not json" });
        assert.equal(anonymous.status, 401);

        const restricted = await identity.issueSession(
          owner,
          "password_verified",
          fixture,
        );
        const limited = await deleteRequest(asn.id, {
          token: restricted.token,
        });
        assert.equal(limited.status, 403);
        assert.equal((await limited.json()).code, "forbidden");

        const notJson = await deleteRequest(asn.id, {
          token,
          body: "{not json",
        });
        assert.equal(notJson.status, 400);
        noStore(notJson);

        const notEmpty = await deleteRequest(asn.id, {
          token,
          body: JSON.stringify({ asnId: randomUUID() }),
        });
        assert.equal(notEmpty.status, 400);
        assert.equal((await notEmpty.json()).code, "invalid_request");

        const oversized = await deleteRequest(asn.id, {
          token,
          body: JSON.stringify({ pad: "x".repeat(9000) }),
        });
        assert.equal(oversized.status, 413);
        noStore(oversized);

        const wrongPath = await deleteRequest("not-a-uuid", { token });
        assert.equal(wrongPath.status, 400);

        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM user_asns WHERE id = $1",
            [asn.id],
          ),
          1,
          "no edge wrote anything",
        );
        assert.equal(await auditsFor(owner), 0);
      },
    );

    await t.test(
      "a delete during a publish makes the worker's finish `lost`",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const asn = await record(owner, 64506);
        await admin.query(
          `INSERT INTO feed_jobs (user_asn_id, requested_by, idempotency_key,
               requester_auth_version, owner_auth_version, record_revision, deadline_at)
             SELECT $1, $2, $3, auth_version, auth_version, 1,
                    clock_timestamp() + interval '60 seconds'
               FROM users WHERE id = $2`,
          [asn.id, owner, randomUUID().replaceAll("-", "")],
        );
        const claim = await queue.claim();
        assert.ok(claim, "the job was claimable");
        assert.equal(claim.userAsnId, asn.id);

        assert.equal((await deleteRequest(asn.id, { token })).status, 200);

        const bytes = Buffer.from(csv);
        const versionId = randomUUID();
        await files.writeFeedVersion(versionId, bytes);
        assert.equal(
          await queue.complete(claim, {
            id: versionId,
            contentSha256: sha256(bytes),
            byteSize: bytes.byteLength,
            lineCount: 1,
          }),
          "lost",
        );
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id = $1",
            [asn.id],
          ),
          0,
          "no version row",
        );
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id = $1",
            [asn.id],
          ),
          0,
          "no pointer",
        );
      },
    );

    await t.test(
      "the publish and restore audit rows stay readable after the delete",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const asn = await record(owner, 64511);
        const versionIds: string[] = [];
        for (let index = 0; index < 2; index++) {
          await admin.query(
            `INSERT INTO feed_jobs (user_asn_id, requested_by, idempotency_key,
                 requester_auth_version, owner_auth_version, record_revision, deadline_at)
               SELECT $1, $2, $3, auth_version, auth_version, 1,
                      clock_timestamp() + interval '60 seconds'
                 FROM users WHERE id = $2`,
            [asn.id, owner, randomUUID().replaceAll("-", "")],
          );
          const claim = await queue.claim();
          assert.ok(claim, "the job was claimable");
          assert.equal(claim.userAsnId, asn.id);
          const bytes = Buffer.from(csv);
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          assert.equal(
            await queue.complete(claim, {
              id: versionId,
              contentSha256: sha256(bytes),
              byteSize: bytes.byteLength,
              lineCount: 1,
            }),
            "ok",
          );
          versionIds.push(versionId);
        }
        await new PostgresFeedHistory(identity).restore(
          token,
          asn.id,
          versionIds[0],
        );

        assert.equal((await deleteRequest(asn.id, { token })).status, 200);

        const rows = (
          await admin.query(
            `SELECT actor_user_id, action, metadata->>'asnId' AS asn_id,
                    metadata->>'versionId' AS version_id
               FROM identity_audit_events
              WHERE target_user_id = $1 ORDER BY created_at`,
            [owner],
          )
        ).rows;
        assert.deepEqual(
          rows.map((row) => [row.action, row.version_id]),
          [
            ["publish_feed", versionIds[0]],
            ["publish_feed", versionIds[1]],
            ["restore_feed", versionIds[0]],
            ["hard_delete_asn", null],
          ],
        );
        for (const row of rows) {
          assert.equal(row.actor_user_id, owner);
          assert.equal(row.asn_id, asn.id);
        }
      },
    );

    await t.test(
      "another account's same-number record keeps the number managed, and only its own delete retires it",
      async () => {
        const first = await newUser();
        const second = await newUser();
        const firstToken = await full(first);
        const secondToken = await full(second);
        const mine = await record(first, 64507);
        const theirs = await record(second, 64507);
        const legacy = join(dataDir, "geofeed", "64507");
        await mkdir(legacy, { recursive: true });
        await writeFile(join(legacy, "geofeed.csv"), csv);
        const gate = () => publication.legacyAddress(64507);

        assert.deepEqual(await gate(), { kind: "file" });
        assert.equal(
          (await deleteRequest(mine.id, { token: firstToken })).status,
          200,
        );
        // The number is still managed, so the store keeps its answer and this
        // delete must not write a tombstone. With no migration alias the digit
        // address serves nothing either way: the SQLite-era file on disk is not
        // read any more (retired 2026-11-21).
        assert.equal(await tombstoneOf(64507), undefined);
        assert.deepEqual(await gate(), { kind: "file" });
        const served = await legacyGeofeedResponse("64507", gate);
        assert.equal(served.status, 404);
        assert.deepEqual(await served.json(), {
          message: "CSV file not found, please build the geofeed first",
        });
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM user_asns WHERE id = $1",
            [theirs.id],
          ),
          1,
        );

        // The last record of the number is the one whose delete retires it.
        assert.equal(
          (await deleteRequest(theirs.id, { token: secondToken })).status,
          200,
        );
        assert.equal((await tombstoneOf(64507))?.retired_by_user_id, second);
        assert.deepEqual(await gate(), { kind: "hidden" });
        // The pre-migration file is still on disk and is never read.
        assert.equal(
          (await readFile(join(legacy, "geofeed.csv"))).length,
          Buffer.byteLength(csv),
        );
        const gone = await legacyGeofeedResponse("64507", gate);
        assert.equal(gone.status, 404);
        assert.deepEqual(await gone.json(), {
          message: "CSV file not found, please build the geofeed first",
        });
      },
    );

    await t.test(
      "re-adding the number creates a new record and a new public id, and the digit address stays dark",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const first = await seeded(owner, 64508);
        assert.equal(
          (await deleteRequest(first.recordId, { token })).status,
          200,
        );
        const added = await handlers.add(
          new Request(api, {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/json",
              cookie: `geofeed_pg_session=${token}`,
            },
            body: JSON.stringify({ asNumber: 64508 }),
          }),
        );
        assert.equal(added.status, 201);
        const next = (await added.json()).data.asn as {
          id: string;
          asNumber: number;
          publicId: string;
        };
        assert.equal(next.asNumber, 64508);
        assert.notEqual(next.id, first.recordId);
        assert.notEqual(next.publicId, first.publicId);
        // Retirement is permanent: the old address never comes back, and the
        // tombstone is not refreshed by the new record.
        assert.deepEqual(await publication.legacyAddress(64508), {
          kind: "hidden",
        });
        assert.equal(
          (await tombstoneOf(64508))?.retired_by_user_id,
          owner,
          "one tombstone, from the first deletion",
        );
      },
    );

    await t.test(
      "the collector removes the unnamed version directory only past the grace period",
      async () => {
        const owner = await newUser();
        const token = await full(owner);
        const seed = await seeded(owner, 64509);
        assert.equal(
          (await deleteRequest(seed.recordId, { token })).status,
          200,
        );
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM feed_versions WHERE id = $1",
            [seed.versionId],
          ),
          0,
        );
        // Inside the grace period nothing goes: a reader may still be opening it.
        const gcEnv = {
          ...process.env,
          FEED_GC_GRACE_SECONDS: "60",
          FEED_GC_LEASE_SECONDS: "60",
        };
        const young = await runFeedGc(gcEnv, { pool, storageRoot: storage });
        assert.equal(young.state, "collected");
        assert.equal(
          young.orphans.deleted.some(
            (item) => item.versionId === seed.versionId,
          ),
          false,
        );
        // A live backup barrier skips the whole pass and reports it instead of
        // failing.
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        for (const id of seed.versionIds)
          await utimes(join(storage, id), old, old);
        await admin.query(
          `UPDATE backup_barrier
                SET holder = $1, acquired_at = clock_timestamp(),
                    expires_at = clock_timestamp() + interval '5 minutes'
              WHERE key = 'global'`,
          [randomUUID()],
        );
        try {
          const skipped = await runFeedGc(gcEnv, {
            pool,
            storageRoot: storage,
          });
          assert.equal(skipped.state, "skipped");
          assert.equal(skipped.reason, "backup_live");
          assert.deepEqual(skipped.orphans.deleted, []);
          assert.deepEqual(
            (await readdir(join(storage, seed.versionId))).sort(),
            ["geofeed.csv"],
          );
        } finally {
          await admin.query(
            `UPDATE backup_barrier
                  SET holder = NULL, acquired_at = NULL, expires_at = NULL
                WHERE key = 'global'`,
          );
        }
        const collected = await runFeedGc(gcEnv, {
          pool,
          storageRoot: storage,
        });
        assert.equal(collected.state, "collected");
        // Other subtests share this storage root and may leave their own unnamed
        // directories; this one proves its two are collected, not that they are the
        // only ones a slow suite has aged past the grace period.
        const collectedIds = collected.orphans.deleted.map(
          (item) => item.versionId,
        );
        for (const versionId of seed.versionIds)
          assert.ok(
            collectedIds.includes(versionId),
            `${versionId} was not collected`,
          );
        await assert.rejects(readdir(join(storage, seed.versionId)));
      },
    );

    await t.test(
      "an import cannot resurrect a retired number and the cutover gate does not block on it",
      async () => {
        // A minimal frozen copy: one account, one live record, one prefix, and a
        // published file in the old tree.
        const copy = join(dataDir, "legacy.sqlite");
        const live = `${copy}.live`;
        const db = new DatabaseSync(live);
        try {
          db.exec("PRAGMA journal_mode=WAL");
          db.exec(`
              CREATE TABLE Users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL, is_active INTEGER NOT NULL);
              CREATE TABLE ASNs (id INTEGER PRIMARY KEY, as_number TEXT NOT NULL, user_id INTEGER NOT NULL, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
              CREATE TABLE Prefixes (id INTEGER PRIMARY KEY, prefix TEXT NOT NULL, asn_id INTEGER NOT NULL, country_id INTEGER, subdivision_id INTEGER, city_id INTEGER, zipcode_id INTEGER, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
              CREATE TABLE Countries (id INTEGER PRIMARY KEY, alpha_2_code TEXT NOT NULL, name TEXT NOT NULL, is_deleted INTEGER NOT NULL);
              CREATE TABLE Subdivisions (id INTEGER PRIMARY KEY, code_3166_2 TEXT NOT NULL, name TEXT, country_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
              CREATE TABLE Cities (id INTEGER PRIMARY KEY, name TEXT, subdivision_id INTEGER, country_id INTEGER, is_deleted INTEGER NOT NULL);
              CREATE TABLE Zipcodes (id INTEGER PRIMARY KEY, name TEXT, city_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
            `);
          db.prepare(
            "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
          ).run(
            1,
            "retired@example.test",
            sha256(sha256("retired password") + "m/tK+e3N:Pdn:SIwo4CN"),
            1,
          );
          db.prepare(
            "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(?,?,?,?,?)",
          ).run(1, "64510", 1, 1, 0);
          db.prepare(
            "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,?,?,?,?,?,?,?)",
          ).run(1, "203.0.113.0/24", 1, null, null, null, null, 1, 0);
          copyFileSync(live, copy);
          copyFileSync(`${live}-wal`, `${copy}-wal`);
        } finally {
          db.close();
        }
        for (const suffix of ["", "-wal", "-shm"])
          rmSync(`${live}${suffix}`, { force: true });

        const legacy = join(dataDir, "geofeed", "64510");
        await mkdir(legacy, { recursive: true });
        await writeFile(join(legacy, "geofeed.csv"), csv);
        // The dictionaries the import refuses to run without.
        await admin.query(
          "INSERT INTO countries (code, name) VALUES ('US', 'United States') ON CONFLICT DO NOTHING",
        );
        await admin.query(
          "INSERT INTO subdivisions (country_code, code, name) VALUES ('US', 'CA', 'California') ON CONFLICT DO NOTHING",
        );
        // The number an owner retired on the new system.
        const owner = await newUser();
        await admin.query(
          "INSERT INTO retired_as_numbers (as_number, retired_by_user_id) VALUES (64510, $1)",
          [owner],
        );

        const env = {
          PG_DATABASE_URL: databaseUrl(rootConfig.database),
          LEGACY_SQLITE_PATH: copy,
          DATA_DIR: dataDir,
          FEED_STORAGE_DIR: storage,
        };
        const report = await runMigrationImport(env, { searchPath: name! });
        assert.equal(report.state, "succeeded");
        assert.deepEqual(
          report.skipped.map((row) => `${row.table}:${row.id}:${row.reason}`),
          ["ASNs:1:retired", "Prefixes:1:orphan"],
          "the record is retired and its prefix has no record to hang off",
        );
        assert.deepEqual(report.differences, []);
        assert.equal(
          await count("SELECT count(*)::int AS n FROM legacy_feed_aliases"),
          0,
          "no alias",
        );
        assert.equal(
          await count("SELECT count(*)::int AS n FROM feed_versions"),
          0,
          "no version",
        );
        assert.equal(
          await count(
            "SELECT count(*)::int AS n FROM user_asns WHERE as_number = 64510",
          ),
          0,
          "no record",
        );
        // The tombstone is untouched: an import never retires or un-retires.
        assert.equal((await tombstoneOf(64510))?.retired_by_user_id, owner);

        const check = await runCutoverCheck(env, { searchPath: name! });
        assert.equal(
          check.checks.database.isolation.mismatchedAccounts,
          0,
          "a retired record is not an account missing rows the copy expects",
        );
        assert.deepEqual(
          check.differences.filter((difference) => difference.blocking),
          [],
          "a legal retirement is not a blocking difference",
        );
        assert.equal(
          check.differences.some(
            (difference) =>
              difference.kind === "missing_record" ||
              difference.kind === "alias",
          ),
          false,
        );
      },
    );
  } finally {
    if (pool) await pool.end().catch(() => undefined);
    if (name) await admin.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await admin.release();
    await root.end().catch(() => undefined);
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    await rm(storage, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});
