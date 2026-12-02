import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresFeedHistory } from "../../src/infra/db/feed-history";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { feedHistoryLimit } from "../../src/modules/publication/domain/feed";
import { feedHistoryHandlers } from "../../src/server/catalog/feed-history-http";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const versionsUrl = (asnId: string) =>
  `https://catalog.example/api/manage/asns/${asnId}/feed-versions`;
const restoreUrl = (asnId: string, versionId: string) =>
  `${versionsUrl(asnId)}/${versionId}/restore`;
const cookie = (token: string) => ({ cookie: `geofeed_pg_session=${token}` });

type VersionView = {
  id: string;
  version: number;
  createdAt: string;
  lineCount: number;
  current: boolean;
};

// Distinct payloads per version: a restore that moved the wrong pointer, or one
// that re-generated content, is visible as the wrong bytes.
const csv = (label: string) =>
  `203.0.113.0/24,US,,${label},\n198.51.100.0/24,US,,${label},\n`;

test("PostgreSQL feed version history", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-feed-history-"));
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
    name = await testSchema(admin, "feed_history_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const { user, record, full } = catalogRows(admin, store);
    const jobs = new PostgresFeedJobs(store);
    const queue = new PostgresFeedQueue(pool);
    const history = new PostgresFeedHistory(store);
    const files = new FileFeedStore(storage);
    const publication = new PostgresPublication(pool);
    const handlers = feedHistoryHandlers(() => ({ history, origin }));

    // Jobs are enqueued through the owner store, which is where a click lands;
    // the anchor route only helps the browser and no case here needs it.
    const drainQueue = () =>
      admin.query(
        `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
           finished_at=clock_timestamp(), lease_until=NULL
         WHERE state IN ('queued', 'running')`,
      );
    async function publish(
      asnId: string,
      token: string,
      content: string,
    ): Promise<string> {
      const { job } = await jobs.enqueue(token, asnId, randomUUID());
      const claim = await queue.claim();
      assert.ok(claim, "the job was not claimable");
      assert.equal(claim.id, job.id);
      const bytes = Buffer.from(content, "utf8");
      const versionId = randomUUID();
      await files.writeFeedVersion(versionId, bytes);
      assert.equal(
        await queue.complete(claim, {
          id: versionId,
          contentSha256: createHash("sha256").update(bytes).digest("hex"),
          byteSize: bytes.byteLength,
          lineCount: content.split("\n").filter(Boolean).length,
        }),
        "ok",
      );
      return versionId;
    }
    // Seeds a state only direct SQL can produce: a record whose successful set is
    // already larger than the limit, or whose pointer names an older version.
    async function seedVersion(
      asnId: string,
      version: number,
      content: string,
      state: "successful" | "deleting" | "staged" = "successful",
    ): Promise<string> {
      const bytes = Buffer.from(content, "utf8");
      const id = randomUUID();
      await admin.query(
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count, deleting_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $4 = 'deleting' THEN clock_timestamp() END)`,
        [
          id,
          asnId,
          version,
          state,
          createHash("sha256").update(bytes).digest("hex"),
          bytes.byteLength,
          content.split("\n").filter(Boolean).length,
        ],
      );
      await files.writeFeedVersion(id, bytes);
      return id;
    }
    const seedPointer = (asnId: string, versionId: string) =>
      admin.query(
        `INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)
         ON CONFLICT (user_asn_id) DO UPDATE SET version_id = excluded.version_id, updated_at = now()`,
        [asnId, versionId],
      );
    const pointer = async (asnId: string): Promise<string | null> =>
      (
        await admin.query(
          "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
          [asnId],
        )
      ).rows[0]?.version_id ?? null;
    const states = async (asnId: string): Promise<Array<[number, string]>> =>
      (
        await admin.query(
          "SELECT version, state FROM feed_versions WHERE user_asn_id=$1 ORDER BY version",
          [asnId],
        )
      ).rows.map((row) => [Number(row.version), row.state as string]);
    // Every publish or restore row of this record, oldest first (AD-7).
    const feedAudits = async (asnId: string) =>
      (
        await admin.query(
          `SELECT actor_user_id, target_user_id, action, metadata
             FROM identity_audit_events
            WHERE action IN ('publish_feed', 'restore_feed')
              AND metadata->>'asnId' = $1
            ORDER BY created_at`,
          [asnId],
        )
      ).rows;
    const servedBytes = async (publicId: string): Promise<Buffer | null> => {
      const feed = await publication.currentFeed(publicId);
      if (!feed) return null;
      const bytes = await files.readFeedVersion(feed.versionId);
      return bytes ? Buffer.from(bytes) : null;
    };

    const listRequest = (asnId: string, token?: string) =>
      new Request(versionsUrl(asnId), {
        headers: token ? cookie(token) : {},
      });
    const restoreRequest = (
      asnId: string,
      versionId: string,
      options: {
        token?: string;
        origin?: string | null;
        body?: string;
        contentType?: string;
      } = {},
    ) => {
      const headers: Record<string, string> = {
        "content-type": options.contentType ?? "application/json",
      };
      const requestOrigin =
        options.origin === undefined ? origin : options.origin;
      if (requestOrigin !== null) headers.origin = requestOrigin;
      if (options.token) headers.cookie = cookie(options.token).cookie;
      return new Request(restoreUrl(asnId, versionId), {
        method: "POST",
        headers,
        body: options.body ?? "{}",
      });
    };
    const restore = (
      asnId: string,
      versionId: string,
      options: Parameters<typeof restoreRequest>[2] = {},
    ) =>
      handlers.restore(
        restoreRequest(asnId, versionId, options),
        asnId,
        versionId,
      );
    async function versionsOf(
      asnId: string,
      token: string,
    ): Promise<VersionView[]> {
      const response = await handlers.list(listRequest(asnId, token), asnId);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = (await response.json()) as {
        code: number;
        data: { versions: VersionView[] };
      };
      assert.equal(body.code, 0);
      return body.data.versions;
    }

    const owner = await user();
    const other = await user();
    const token = await full(owner);
    const otherToken = await full(other);
    // Version ids of a foreign record, used by the "indistinguishable" case.
    const foreignAsn = await record(other, 64500);
    const foreignVersion = await publish(
      foreignAsn.id,
      otherToken,
      csv("foreign"),
    );

    await t.test(
      "six publishes keep five versions and mark the older ones deleting",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65001);
        const ids: string[] = [];
        for (let index = 1; index <= 6; index++)
          ids.push(await publish(recordAsn.id, token, csv(`v${index}`)));

        assert.deepEqual(await states(recordAsn.id), [
          [1, "deleting"],
          [2, "successful"],
          [3, "successful"],
          [4, "successful"],
          [5, "successful"],
          [6, "successful"],
        ]);
        // The pointer names the sixth version and retention never touched it.
        assert.equal(await pointer(recordAsn.id), ids[5]);
        // Exactly five are listed, newest first, and only one is flagged current.
        const listed = await versionsOf(recordAsn.id, token);
        assert.deepEqual(
          listed.map((version) => version.version),
          [6, 5, 4, 3, 2],
        );
        assert.deepEqual(
          listed.filter((version) => version.current).map((v) => v.version),
          [6],
        );
        // The evicted version is only marked: its row and its immutable file are
        // still there, byte for byte.
        const evicted = (
          await admin.query(
            "SELECT version, state, content_sha256, byte_size, line_count FROM feed_versions WHERE id=$1",
            [ids[0]],
          )
        ).rows[0];
        assert.equal(evicted.state, "deleting");
        const keptBytes = await files.readFeedVersion(ids[0]);
        assert.ok(keptBytes, "the evicted version's file must still exist");
        assert.equal(Buffer.from(keptBytes).toString(), csv("v1"));
        assert.equal(
          evicted.content_sha256,
          createHash("sha256")
            .update(Buffer.from(csv("v1")))
            .digest("hex"),
        );
        // The public link serves the newest version's bytes.
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("v6"),
        );
      },
    );

    await t.test(
      "the list keeps the pointer plus the four newest, never more",
      async () => {
        const recordAsn = await record(owner, 65002);
        const ids: string[] = [];
        for (let index = 1; index <= 6; index++)
          ids.push(await seedVersion(recordAsn.id, index, csv(`s${index}`)));
        // A pointer that names the oldest version is only reachable by direct
        // SQL today (a migration can produce it), and it is the case that proves
        // the current version is ordered ahead of the newest ones.
        await seedPointer(recordAsn.id, ids[0]);
        // Neither a `deleting` nor a `staged` row is retained or listed.
        await seedVersion(recordAsn.id, 7, csv("gone"), "deleting");
        await seedVersion(recordAsn.id, 8, csv("reserved"), "staged");

        const listed = await versionsOf(recordAsn.id, token);
        assert.equal(listed.length, feedHistoryLimit);
        assert.deepEqual(
          listed.map((version) => version.version),
          [6, 5, 4, 3, 1],
        );
        assert.deepEqual(
          listed.map((version) => version.current),
          [false, false, false, false, true],
        );
        assert.equal(listed[4].id, ids[0]);
        assert.equal(listed[0].lineCount, 2);
        assert.ok(Number.isFinite(Date.parse(listed[0].createdAt)));
      },
    );

    await t.test(
      "a successful version outside the kept set is one identical 404",
      async () => {
        // Six successful versions with the pointer on the oldest: the kept set is
        // {1, 6, 5, 4, 3}, so version 2 is `successful` yet not offered by the
        // list. Restore must agree with the list instead of being a second,
        // wider answer.
        const recordAsn = await record(owner, 65011);
        const ids: string[] = [];
        for (let index = 1; index <= 6; index++)
          ids.push(await seedVersion(recordAsn.id, index, csv(`k${index}`)));
        await seedPointer(recordAsn.id, ids[0]);

        const outside = await restore(recordAsn.id, ids[1], { token });
        const unknown = await restore(recordAsn.id, randomUUID(), { token });
        assert.equal(outside.status, 404);
        assert.equal(unknown.status, 404);
        assert.equal(await outside.text(), await unknown.text());
        assert.equal(await pointer(recordAsn.id), ids[0]);
        assert.equal(
          Number(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                recordAsn.id,
              ])
            ).rows[0].revision,
          ),
          1,
        );

        // A kept version still restores, so the 404 above is about the set and
        // not about the record.
        const kept = await restore(recordAsn.id, ids[2], { token });
        assert.equal(kept.status, 200);
        assert.equal(await pointer(recordAsn.id), ids[2]);
        // The kept set is recomputed around the new pointer: the restored
        // version is first, then the four newest *other* versions — so version 2
        // replaces version 1 as the fifth row.
        assert.deepEqual(
          (await versionsOf(recordAsn.id, token)).map((version) => [
            version.version,
            version.current,
          ]),
          [
            [6, false],
            [5, false],
            [4, false],
            [3, true],
            [2, false],
          ],
        );
      },
    );

    await t.test(
      "a restore makes an in-flight publish stale instead of being undone",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65012);
        const first = await publish(recordAsn.id, token, csv("flight1"));
        await publish(recordAsn.id, token, csv("flight2"));

        // A click accepted under revision N, then a restore that bumps it: the
        // finish must refuse rather than switch the pointer back over the
        // restore the owner just asked for (AD-7).
        const { job } = await jobs.enqueue(token, recordAsn.id, randomUUID());
        const claim = await queue.claim();
        assert.ok(claim);
        assert.equal(claim.id, job.id);
        const bytes = Buffer.from(csv("flight3"), "utf8");
        const third = randomUUID();
        await files.writeFeedVersion(third, bytes);

        const restored = await restore(recordAsn.id, first, { token });
        assert.equal(restored.status, 200);
        assert.equal(await pointer(recordAsn.id), first);

        assert.equal(
          await queue.complete(claim, {
            id: third,
            contentSha256: createHash("sha256").update(bytes).digest("hex"),
            byteSize: bytes.byteLength,
            lineCount: 2,
          }),
          "stale",
        );
        assert.equal(await pointer(recordAsn.id), first);
        assert.deepEqual(await states(recordAsn.id), [
          [1, "successful"],
          [2, "successful"],
        ]);
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("flight1"),
        );
        // The attempt still owns the job, so it can record the refusal and free
        // the single-flight slot for the next case.
        assert.equal(await queue.fail(claim, "stale"), true);
        assert.equal(
          (
            await admin.query(
              "SELECT failure_code FROM feed_jobs WHERE id=$1",
              [claim.id],
            )
          ).rows[0].failure_code,
          "stale",
        );
      },
    );

    await t.test(
      "a restore moves the pointer and the public link serves the older bytes",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65003);
        await admin.query(
          "INSERT INTO countries (code, name) VALUES ('US','United States')",
        );
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at, country_code)
           VALUES ($1,$2,'203.0.113.0/24',true,clock_timestamp(),'US')`,
          [owner, recordAsn.id],
        );
        const snapshot = async () => ({
          revision: Number(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                recordAsn.id,
              ])
            ).rows[0].revision,
          ),
          inputRevision: Number(
            (
              await admin.query(
                "SELECT input_revision FROM user_asns WHERE id=$1",
                [recordAsn.id],
              )
            ).rows[0].input_revision,
          ),
          prefixes: (
            await admin.query(
              `SELECT id, canonical_cidr::text AS cidr, country_code, subdivision_code,
                      city_id, zipcode_id, route_active, last_seen_at, updated_at
                 FROM prefixes WHERE user_asn_id=$1 ORDER BY id`,
              [recordAsn.id],
            )
          ).rows,
        });

        const first = await publish(recordAsn.id, token, csv("first"));
        await publish(recordAsn.id, token, csv("second"));
        const third = await publish(recordAsn.id, token, csv("third"));
        assert.equal(await pointer(recordAsn.id), third);
        // A real publish stamps its version with the input it was built from.
        assert.equal(
          (
            await admin.query(
              `SELECT fv.input_revision = ua.input_revision AS matches
                 FROM feed_versions fv JOIN user_asns ua ON ua.id = fv.user_asn_id
                WHERE fv.id = $1`,
              [third],
            )
          ).rows[0].matches,
          true,
        );
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("third"),
        );
        const before = await snapshot();

        const response = await restore(recordAsn.id, first, { token });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const body = (await response.json()) as {
          code: number;
          data: { version: { versionId: string; version: number } };
        };
        assert.equal(body.code, 0);
        assert.deepEqual(body.data.version, { versionId: first, version: 1 });
        // The pointer names the restored version, and the anonymous link serves
        // its bytes again without any file or version row being rewritten.
        assert.equal(await pointer(recordAsn.id), first);
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("first"),
        );
        assert.deepEqual(await states(recordAsn.id), [
          [1, "successful"],
          [2, "successful"],
          [3, "successful"],
        ]);
        assert.deepEqual(
          (await versionsOf(recordAsn.id, token)).map((version) => [
            version.version,
            version.current,
          ]),
          [
            [3, false],
            [2, false],
            [1, true],
          ],
        );
        // Restore never rolls prefixes or annotations back; it is a revision
        // write (AD-7), so the record revision advances exactly once per restore.
        const afterRestore = await snapshot();
        assert.equal(afterRestore.revision, before.revision + 1);
        assert.deepEqual(afterRestore.prefixes, before.prefixes);
        // The feed's input did not move, so the pending mark (input revision
        // against the live version's) can tell a restore back to matching
        // bytes from a real draft.
        assert.equal(afterRestore.inputRevision, before.inputRevision);

        // Restoring the version already current is a no-op, not a revision
        // write: nothing the owner can see moved, so bumping `revision` would
        // cancel a generation running right now (its finish would answer
        // `stale`) for a click that changed nothing.
        const again = await restore(recordAsn.id, first, { token });
        assert.equal(again.status, 200);
        assert.equal(await pointer(recordAsn.id), first);
        const afterAgain = await snapshot();
        assert.equal(afterAgain.revision, before.revision + 1);
        assert.deepEqual(afterAgain.prefixes, before.prefixes);
      },
    );

    await t.test(
      "a restore writes one audit row, and a refused or repeated one writes none",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65014);
        const first = await publish(recordAsn.id, token, csv("audit1"));
        const second = await publish(recordAsn.id, token, csv("audit2"));
        assert.equal(
          (await restore(recordAsn.id, first, { token })).status,
          200,
        );
        // The same version again moves nothing; an unknown one and another
        // account's click are refused.
        assert.equal(
          (await restore(recordAsn.id, first, { token })).status,
          200,
        );
        assert.equal(
          (await restore(recordAsn.id, randomUUID(), { token })).status,
          404,
        );
        assert.equal(
          (await restore(recordAsn.id, second, { token: otherToken })).status,
          404,
        );
        const rows = await feedAudits(recordAsn.id);
        assert.deepEqual(
          rows.map((row) => row.action),
          ["publish_feed", "publish_feed", "restore_feed"],
        );
        assert.deepEqual(rows[2], {
          actor_user_id: owner,
          target_user_id: owner,
          action: "restore_feed",
          metadata: {
            asnId: recordAsn.id,
            asNumber: 65014,
            versionId: first,
            version: 1,
            previousVersionId: second,
          },
        });
      },
    );

    await t.test(
      "a restore whose audit row cannot be written moves nothing",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65015);
        const first = await publish(recordAsn.id, token, csv("rollback1"));
        const second = await publish(recordAsn.id, token, csv("rollback2"));
        const revision = async () =>
          Number(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                recordAsn.id,
              ])
            ).rows[0].revision,
          );
        const before = await revision();
        await admin.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT test_restore_audit_failure CHECK (action <> 'restore_feed') NOT VALID",
        );
        try {
          assert.equal(
            (await restore(recordAsn.id, first, { token })).status,
            503,
          );
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_restore_audit_failure",
          );
        }
        assert.equal(await pointer(recordAsn.id), second);
        assert.equal(await revision(), before);
        assert.equal((await feedAudits(recordAsn.id)).length, 2);
      },
    );

    await t.test(
      "a zero-byte version is refused by restore instead of being pointed at",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65013);
        const first = await publish(recordAsn.id, token, csv("sized"));
        // Only direct SQL can produce this: an empty artefact whose row says
        // `successful`. The public gate refuses it, so pointing at it would report
        // a success and turn the link into a 404 that reads like a takedown.
        const empty = await seedVersion(recordAsn.id, 2, "");
        const response = await restore(recordAsn.id, empty, { token });
        assert.equal(response.status, 404);
        assert.equal(await pointer(recordAsn.id), first);
      },
    );

    await t.test(
      "evicted, foreign, unknown, blocked and deleted are one identical 404",
      async () => {
        await drainQueue();
        // A record already past the limit, so its first version is evicted.
        const evictedOwner = await record(owner, 65004);
        const ids: string[] = [];
        for (let index = 1; index <= 6; index++)
          ids.push(await publish(evictedOwner.id, token, csv(`e${index}`)));

        const blocked = await record(owner, 65005);
        const blockedVersion = await publish(blocked.id, token, csv("blocked"));
        await admin.query(
          "UPDATE user_asns SET moderation_block = true WHERE id=$1",
          [blocked.id],
        );

        const deleted = await record(owner, 65006);
        const deletedVersion = await publish(deleted.id, token, csv("deleted"));
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
          [deleted.id],
        );

        const pointerBefore = await pointer(evictedOwner.id);
        const responses = [
          // Evicted: retained no more, and indistinguishable from unknown.
          await restore(evictedOwner.id, ids[0], { token }),
          // Unknown id on a record this account owns.
          await restore(evictedOwner.id, randomUUID(), { token }),
          // Another account's version named on this account's record.
          await restore(evictedOwner.id, foreignVersion, { token }),
          // Another account's record and version.
          await restore(foreignAsn.id, foreignVersion, { token }),
          // Unknown record.
          await restore(randomUUID(), randomUUID(), { token }),
          // Blocked record, with a version that is otherwise retained.
          await restore(blocked.id, blockedVersion, { token }),
          // Soft-deleted record.
          await restore(deleted.id, deletedVersion, { token }),
        ];
        const bodies = await Promise.all(
          responses.map((response) => response.text()),
        );
        for (const [index, response] of responses.entries()) {
          assert.equal(response.status, 404, bodies[index]);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal(
            bodies[index],
            bodies[0],
            "miss bodies must be identical",
          );
        }
        assert.equal(JSON.parse(bodies[0]).code, "not_found");
        // No miss moved any pointer.
        assert.equal(await pointer(evictedOwner.id), pointerBefore);
        assert.equal(await pointer(blocked.id), blockedVersion);
        assert.equal(await pointer(deleted.id), deletedVersion);
        assert.equal(await pointer(foreignAsn.id), foreignVersion);

        // A malformed version id is a client error, not a miss.
        const malformed = await restore(evictedOwner.id, "not-a-uuid", {
          token,
        });
        assert.equal(malformed.status, 400);
        assert.equal((await malformed.json()).code, "invalid_request");

        // Lifting the block makes the same restore work again, which proves the
        // 404 above came from the record's state and not from the version.
        await admin.query(
          "UPDATE user_asns SET moderation_block = false WHERE id=$1",
          [blocked.id],
        );
        const lifted = await restore(blocked.id, blockedVersion, { token });
        assert.equal(lifted.status, 200);
        assert.equal(await pointer(blocked.id), blockedVersion);
      },
    );

    await t.test(
      "the list is owner-scoped and empty for an unpublished record",
      async () => {
        const recordAsn = await record(owner, 65007);
        assert.deepEqual(await versionsOf(recordAsn.id, token), []);
        // Bytes were never published, so nothing can be restored either.
        assert.equal(await pointer(recordAsn.id), null);

        const anonymous = await handlers.list(
          listRequest(recordAsn.id),
          recordAsn.id,
        );
        assert.equal(anonymous.status, 401);
        assert.equal((await anonymous.json()).code, "unauthenticated");

        const cases = [
          await handlers.list(listRequest(foreignAsn.id, token), foreignAsn.id),
          await handlers.list(listRequest(randomUUID(), token), randomUUID()),
        ];
        const bodies = await Promise.all(
          cases.map((response) => response.text()),
        );
        for (const [index, response] of cases.entries()) {
          assert.equal(response.status, 404, bodies[index]);
          assert.equal(bodies[index], bodies[0]);
          assert.equal(JSON.parse(bodies[index]).code, "not_found");
        }
        const malformed = await handlers.list(
          listRequest("not-a-uuid", token),
          "not-a-uuid",
        );
        assert.equal(malformed.status, 400);
      },
    );

    await t.test(
      "a restore waits for the record lock a publish holds",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65008);
        const first = await publish(recordAsn.id, token, csv("lock1"));
        await publish(recordAsn.id, token, csv("lock2"));

        // Holding the record row is what a publish transaction does first, so
        // this is the exact lock a restore has to queue behind.
        const client = await pool!.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT 1 FROM user_asns WHERE id=$1 FOR UPDATE", [
            recordAsn.id,
          ]);
          const pending = history.restore(token, recordAsn.id, first);
          const settled = await Promise.race([
            pending.then(() => "done" as const),
            new Promise<"waiting">((resolve) =>
              setTimeout(() => resolve("waiting"), 300),
            ),
          ]);
          assert.equal(
            settled,
            "waiting",
            "the restore did not wait for the lock",
          );
          await client.query("ROLLBACK");
          assert.equal((await pending).versionId, first);
        } finally {
          client.release();
        }
        assert.equal(await pointer(recordAsn.id), first);
      },
    );

    await t.test(
      "a restore racing a publish leaves one consistent pointer",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65009);
        const first = await publish(recordAsn.id, token, csv("race1"));
        await publish(recordAsn.id, token, csv("race2"));

        const { job } = await jobs.enqueue(token, recordAsn.id, randomUUID());
        const claim = await queue.claim();
        assert.ok(claim);
        assert.equal(claim.id, job.id);
        const bytes = Buffer.from(csv("race3"), "utf8");
        const third = randomUUID();
        await files.writeFeedVersion(third, bytes);
        const [completion, restored] = await Promise.allSettled([
          queue.complete(claim, {
            id: third,
            contentSha256: createHash("sha256").update(bytes).digest("hex"),
            byteSize: bytes.byteLength,
            lineCount: 2,
          }),
          history.restore(token, recordAsn.id, first),
        ]);
        assert.equal(completion.status, "fulfilled");
        assert.equal(restored.status, "fulfilled");
        // Both orders are legal, and both keep every version that was committed.
        // The two transactions serialize on the record lock: if the restore wins
        // it, the finish legitimately answers `stale` (the revision moved under it)
        // and registers no version; if the finish wins it, it answers `ok` and the
        // restore then moves the pointer back. The assertions branch on which
        // happened instead of pinning one interleaving, which made this case flaky.
        const finishedFirst = completion.value === "ok";
        assert.ok(
          finishedFirst || completion.value === "stale",
          `unexpected finish ${String(completion.value)}`,
        );
        // The restore is the last writer either way, so it owns the pointer.
        assert.equal(await pointer(recordAsn.id), first);
        assert.deepEqual(
          await states(recordAsn.id),
          finishedFirst
            ? [
                [1, "successful"],
                [2, "successful"],
                [3, "successful"],
              ]
            : [
                [1, "successful"],
                [2, "successful"],
              ],
        );
        // Exactly one pointer row, and the public link serves what it names.
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id=$1",
                [recordAsn.id],
              )
            ).rows[0].n,
          ),
          1,
        );
        const feed = await publication.currentFeed(recordAsn.publicId);
        assert.ok(feed);
        assert.equal(feed.versionId, first);
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("race1"),
        );
      },
    );

    await t.test(
      "a cross-site, oversize or non-empty restore is rejected before any write",
      async () => {
        await drainQueue();
        const recordAsn = await record(owner, 65010);
        const first = await publish(recordAsn.id, token, csv("abuse1"));
        const second = await publish(recordAsn.id, token, csv("abuse2"));
        const before = await pointer(recordAsn.id);
        assert.equal(before, second);

        const wrongOrigin = await restore(recordAsn.id, first, {
          token,
          origin: "https://evil.example",
        });
        assert.equal(wrongOrigin.status, 403);
        assert.equal((await wrongOrigin.json()).code, "origin_not_allowed");
        const noOrigin = await restore(recordAsn.id, first, {
          token,
          origin: null,
        });
        assert.equal(noOrigin.status, 403);
        assert.equal(await pointer(recordAsn.id), before);

        const oversize = await restore(recordAsn.id, first, {
          token,
          body: JSON.stringify({ padding: "x".repeat(9_000) }),
        });
        assert.equal(oversize.status, 413);
        assert.equal((await oversize.json()).code, "body_too_large");
        assert.equal(await pointer(recordAsn.id), before);

        // A restore has no body of its own: anything but an empty object is a
        // client error, so no request can name a different target than the path.
        for (const body of [
          JSON.stringify({ versionId: first }),
          JSON.stringify({ restore: true }),
          JSON.stringify({ version: 1 }),
        ]) {
          const response = await restore(recordAsn.id, first, { token, body });
          assert.equal(response.status, 400, body);
          assert.equal((await response.json()).code, "invalid_request");
        }
        // Arrays, scalars, non-JSON and a non-JSON content type never reach the
        // store either.
        for (const [body, contentType] of [
          ["[]", "application/json"],
          ["null", "application/json"],
          ['"restore"', "application/json"],
          ["not json", "application/json"],
          ["{}", "text/plain"],
        ] as const) {
          const response = await restore(recordAsn.id, first, {
            token,
            body,
            contentType,
          });
          assert.equal(response.status, 400, body);
        }
        // Anonymous: refused before the body is read, and no pointer move.
        const anonymous = await restore(recordAsn.id, first);
        assert.equal(anonymous.status, 401);
        assert.equal(await pointer(recordAsn.id), before);
        // The public link still serves what it served before the abuse.
        assert.equal(
          (await servedBytes(recordAsn.publicId))?.toString(),
          csv("abuse2"),
        );
      },
    );
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
    await rm(storage, { recursive: true, force: true });
  }
});
