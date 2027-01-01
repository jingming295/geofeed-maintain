import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import {
  PublicationFailure,
  feedNotFound,
  isPublicFeedSegment,
  parsePublicFeedId,
  publicFeedPath,
} from "../../src/modules/publication/domain/feed";
import { UpstreamUnavailable } from "../../src/modules/publication/domain/job";
import type { FeedContentStore } from "../../src/modules/publication/ports/store";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const routeFile = "src/app/geofeed/[id]/geofeed.csv/route.ts";

// Two distinct payloads: a leak or a crossed pointer is visible as the wrong
// bytes, not merely as an unexpected status.
const csvA =
  "203.0.113.0/24,US,US-CA,San Francisco,94107\n198.51.100.0/24,US,US-NY,New York,10001\n";
const csvB = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\n";

test("PostgreSQL public feed read", { timeout: 90_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-public-feed-"));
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
    name = await testSchema(admin, "public_feed_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    // Counts every file read, so "a miss touches no file" is provable instead of
    // inferred from a status code.
    const files = new FileFeedStore(storage);
    const identity = new PostgresIdentityStore(pool);
    let reads = 0;
    const countedFiles: FeedContentStore = {
      async readFeedVersion(versionId) {
        reads += 1;
        return files.readFeedVersion(versionId);
      },
    };
    const handlers = publicationHandlers(() => ({
      feeds: new PostgresPublication(pool!),
      files: countedFiles,
    }));

    const { user, record } = catalogRows(admin, identity);
    // Seeds what 3.2 will eventually write: an immutable file, the version row
    // and the pointer that makes it current.
    async function publish(
      userAsnId: string,
      csv: string,
      options: {
        state?: string;
        pointer?: boolean;
        file?: boolean;
        byteSize?: number;
      } = {},
    ): Promise<string> {
      const bytes = Buffer.from(csv, "utf8");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const lineCount = csv.split("\n").filter(Boolean).length;
      const version = (
        await admin.query(
          "SELECT coalesce(max(version),0)+1 AS next FROM feed_versions WHERE user_asn_id=$1",
          [userAsnId],
        )
      ).rows[0].next as number;
      const id = (
        await admin.query(
          `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count, deleting_at)
           VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $3 = 'deleting' THEN clock_timestamp() END) RETURNING id`,
          [
            userAsnId,
            version,
            options.state ?? "successful",
            digest,
            options.byteSize ?? bytes.length,
            lineCount,
          ],
        )
      ).rows[0].id as string;
      if (options.file !== false) {
        await mkdir(join(storage, id));
        await writeFile(join(storage, id, "geofeed.csv"), bytes);
      }
      if (options.pointer !== false)
        await admin.query(
          `INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)
           ON CONFLICT (user_asn_id) DO UPDATE SET version_id = excluded.version_id, updated_at = now()`,
          [userAsnId, id],
        );
      return id;
    }

    const a = await user();
    const b = await user();
    const asnA = await record(a, 64500);
    const asnB = await record(b, 64500);
    const versionA = await publish(asnA.id, csvA);
    await publish(asnB.id, csvB);

    await t.test(
      "the segment predicate sends only f_ ids to the public read",
      () => {
        // The route branches on this predicate, so the legacy URL's answers depend
        // on it: digits and any other segment must stay with the legacy reader.
        assert.equal(isPublicFeedSegment(asnA.publicId), true);
        assert.equal(isPublicFeedSegment("64500"), false);
        assert.equal(isPublicFeedSegment("0"), false);
        assert.equal(isPublicFeedSegment("abc"), false);
        assert.equal(isPublicFeedSegment("F_" + randomUUID()), false);
        // A malformed `f_` value is still the public path; the parser rejects it.
        assert.equal(isPublicFeedSegment("f_abc"), true);
      },
    );

    await t.test("domain parsing accepts only f_ plus a lowercase uuid", () => {
      assert.deepEqual(parsePublicFeedId(asnA.publicId), asnA.publicId);
      assert.equal(
        publicFeedPath(asnA.publicId),
        `/geofeed/${asnA.publicId}/geofeed.csv`,
      );
      // The literal body, not the function compared with itself: the miss copy
      // is part of the outward contract and an equality of two calls could never
      // fail.
      assert.deepEqual(feedNotFound(), {
        code: "not_found",
        message: "No feed is published at this address.",
      });
      for (const value of [
        "",
        "abc",
        "64500",
        randomUUID(),
        `f_${randomUUID().toUpperCase()}`,
        `f_${randomUUID()}`.replace("f_", "F_"),
        `${asnA.publicId} `,
        `${asnA.publicId}x`,
        "f_123",
      ])
        assert.throws(
          () => parsePublicFeedId(value),
          (error: unknown) =>
            error instanceof PublicationFailure &&
            error.code === "invalid_request",
          value,
        );
    });

    await t.test(
      "a published version is served byte-for-byte with the exact headers",
      async () => {
        const before = Number(
          (await admin.query("SELECT count(*)::int AS n FROM sessions")).rows[0]
            .n,
        );
        const response = await handlers.read(asnA.publicId);
        assert.equal(response.status, 200);
        // Exact strings, not a prefix match: a browser or proxy must revalidate
        // every request so the gate runs again after a takedown.
        assert.equal(
          response.headers.get("content-type"),
          "application/geofeed+csv",
        );
        assert.equal(
          response.headers.get("cache-control"),
          "no-cache, must-revalidate",
        );
        // The bytes are user-controlled text served from this origin, so they are
        // never sniffed into another type, never executed or framed, and always a
        // download rather than a document.
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.equal(
          response.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.equal(
          response.headers.get("content-disposition"),
          'attachment; filename="geofeed.csv"',
        );
        assert.equal(response.headers.get("x-robots-tag"), "noindex");
        // Anonymous: no session is required, created or echoed.
        assert.equal(response.headers.get("set-cookie"), null);
        const body = Buffer.from(await response.arrayBuffer());
        assert.equal(body.equals(Buffer.from(csvA, "utf8")), true);
        assert.equal(reads, 1);
        const after = Number(
          (await admin.query("SELECT count(*)::int AS n FROM sessions")).rows[0]
            .n,
        );
        assert.equal(after, before);
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE id=$1",
                [versionA],
              )
            ).rows[0].n,
          ),
          1,
        );
      },
    );

    await t.test(
      "every miss answers one byte-identical 404 and reads no file",
      async () => {
        const unknown = `f_${randomUUID()}`;
        const neverPublished = await record(a, 64501);
        const disabledOwner = await user();
        const ownerDisabled = await record(disabledOwner, 64502);
        await publish(ownerDisabled.id, csvA);
        await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
          disabledOwner,
        ]);
        const ownerDeletedAsn = await record(await user(), 64503);
        await publish(ownerDeletedAsn.id, csvA);
        await admin.query(
          "UPDATE users SET deleted_at = clock_timestamp() WHERE id=(SELECT user_id FROM user_asns WHERE id=$1)",
          [ownerDeletedAsn.id],
        );
        const asnDeleted = await record(a, 64504);
        await publish(asnDeleted.id, csvA);
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
          [asnDeleted.id],
        );
        const asnBlocked = await record(a, 64505);
        await publish(asnBlocked.id, csvA);
        await admin.query(
          "UPDATE user_asns SET moderation_block = true WHERE id=$1",
          [asnBlocked.id],
        );
        const staged = await record(a, 64506);
        await publish(staged.id, csvA, { state: "staged" });
        const deleting = await record(a, 64507);
        await publish(deleting.id, csvA, { state: "deleting" });
        const detached = await record(a, 64508);
        await publish(detached.id, csvA, { pointer: false });
        // A zero-length artefact is not a publication even when the pointer,
        // the state and the file are all present.
        const empty = await record(a, 64509);
        await publish(empty.id, csvA, { byteSize: 0 });

        const before = reads;
        const responses = [
          await handlers.read(unknown),
          await handlers.read(neverPublished.publicId),
          await handlers.read(ownerDisabled.publicId),
          await handlers.read(ownerDeletedAsn.publicId),
          await handlers.read(asnDeleted.publicId),
          await handlers.read(asnBlocked.publicId),
          await handlers.read(staged.publicId),
          await handlers.read(deleting.publicId),
          await handlers.read(detached.publicId),
          await handlers.read(empty.publicId),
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
        // Nothing read from disk: a takedown never becomes a file lookup.
        assert.equal(reads, before);
        assert.equal(JSON.parse(bodies[0]).code, "not_found");
      },
    );

    await t.test("a malformed id is a 400 that reads nothing", async () => {
      // A dependency that throws proves parsing runs before any adapter: if the
      // handler reached the store or the file tree this would be a 503.
      const unreachable = publicationHandlers(() => {
        throw new Error("postgres://secret@private-host");
      });
      for (const id of [
        "",
        "abc",
        randomUUID(),
        `f_${randomUUID()}z`,
        "f_" + "0".repeat(36),
      ]) {
        const response = await handlers.read(id);
        assert.equal(response.status, 400, id);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal((await response.json()).code, "invalid_request");
        const guarded = await unreachable.read(id);
        assert.equal(guarded.status, 400, id);
      }
    });

    await t.test(
      "a pointer without its file is a sanitized 503, not a 404",
      async () => {
        const orphan = await record(a, 64510);
        const versionId = await publish(orphan.id, csvA, { file: false });
        const response = await handlers.read(orphan.publicId);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const text = await response.text();
        assert.equal(JSON.parse(text).code, "unavailable");
        // Nothing operational is echoed back to an anonymous reader.
        for (const secret of [versionId, storage, "geofeed.csv", orphan.id])
          assert.ok(!text.includes(secret), secret);
      },
    );

    await t.test(
      "a file whose length differs from the recorded size is a sanitized 503",
      async () => {
        const truncated = await record(a, 64511);
        const versionId = await publish(truncated.id, csvA);
        // Simulates a truncated artefact: the row still records the original
        // length, so the shorter file must not be served as a normal 200.
        await writeFile(
          join(storage, versionId, "geofeed.csv"),
          "203.0.113.0/24,US\n",
        );
        const response = await handlers.read(truncated.publicId);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const text = await response.text();
        assert.equal(JSON.parse(text).code, "unavailable");
        for (const secret of [versionId, storage, truncated.id])
          assert.ok(!text.includes(secret), secret);

        // A file longer than the record is the same fault, not a newer version.
        const extended = await record(a, 64512);
        const extendedVersion = await publish(extended.id, csvB);
        await writeFile(
          join(storage, extendedVersion, "geofeed.csv"),
          csvB + csvA,
        );
        assert.equal((await handlers.read(extended.publicId)).status, 503);
      },
    );

    await t.test("each account's link serves only its own bytes", async () => {
      const mine = await handlers.read(asnA.publicId);
      const theirs = await handlers.read(asnB.publicId);
      assert.equal(mine.status, 200);
      assert.equal(theirs.status, 200);
      const mineBody = Buffer.from(await mine.arrayBuffer());
      const theirsBody = Buffer.from(await theirs.arrayBuffer());
      assert.equal(mineBody.equals(Buffer.from(csvA, "utf8")), true);
      assert.equal(theirsBody.equals(Buffer.from(csvB, "utf8")), true);
      assert.notEqual(mineBody.toString(), theirsBody.toString());

      // Removing one pointer leaves the other link untouched.
      await admin.query("DELETE FROM feed_pointers WHERE user_asn_id=$1", [
        asnB.id,
      ]);
      assert.equal((await handlers.read(asnB.publicId)).status, 404);
      const stillMine = await handlers.read(asnA.publicId);
      assert.equal(stillMine.status, 200);
      assert.equal(
        Buffer.from(await stillMine.arrayBuffer()).equals(
          Buffer.from(csvA, "utf8"),
        ),
        true,
      );
    });

    await t.test(
      "a newer pointer replaces the served version without touching the old file",
      async () => {
        const version = await publish(asnA.id, csvB);
        const response = await handlers.read(asnA.publicId);
        assert.equal(response.status, 200);
        assert.equal(
          Buffer.from(await response.arrayBuffer()).equals(
            Buffer.from(csvB, "utf8"),
          ),
          true,
        );
        // The previous version's file is immutable: it still holds its own bytes.
        const old = await files.readFeedVersion(versionA);
        assert.ok(old);
        assert.equal(Buffer.from(old).toString(), csvA);
        // Restoring only switches the pointer back; no file is copied.
        await admin.query(
          "UPDATE feed_pointers SET version_id=$1 WHERE user_asn_id=$2",
          [versionA, asnA.id],
        );
        const restored = await handlers.read(asnA.publicId);
        assert.equal(
          Buffer.from(await restored.arrayBuffer()).equals(
            Buffer.from(csvA, "utf8"),
          ),
          true,
        );
        assert.ok(version);
      },
    );

    await t.test(
      "one account's publish leaves the other account's pointer and bytes alone",
      async () => {
        const jobs = new PostgresFeedJobs(identity);
        const queue = new PostgresFeedQueue(pool!);
        const mineOwner = await user();
        const theirsOwner = await user();
        const mine = await record(mineOwner, 64600);
        const theirs = await record(theirsOwner, 64600);
        const pointerOf = async (asnId: string) =>
          (
            await admin.query(
              "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0]?.version_id ?? null;
        // Both records will hold the same bytes on purpose: a crossed pointer
        // would not show up as different content, so the pointer itself is
        // asserted, not just the body.
        const versionMine = await publish(mine.id, csvB);
        assert.equal(await pointerOf(mine.id), versionMine);
        assert.equal(await pointerOf(theirs.id), null);
        const mineBefore = await new PostgresPublication(pool!).currentFeed(
          mine.publicId,
        );
        assert.ok(mineBefore);
        assert.equal(mineBefore.versionId, versionMine);
        // The served bytes are read through the public handler before and after,
        // so the second read really re-resolves the pointer instead of comparing
        // an immutable version file with itself.
        const mineLinkBefore = await handlers.read(mine.publicId);
        assert.equal(mineLinkBefore.status, 200);
        const mineBytes = Buffer.from(await mineLinkBefore.arrayBuffer());
        assert.equal(mineBytes.equals(Buffer.from(csvB, "utf8")), true);

        // The other record has no publication yet: its link is the same 404 as
        // an unknown id, and no pointer row exists to be moved later.
        const miss = await handlers.read(theirs.publicId);
        const unknown = await handlers.read(`f_${randomUUID()}`);
        assert.equal(miss.status, 404);
        assert.equal(await miss.text(), await unknown.text());

        // The other owner publishes through the real path: enqueue, claim,
        // write the immutable file, then complete.
        await admin.query(
          `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
             finished_at=clock_timestamp(), lease_until=NULL
           WHERE state IN ('queued','running')`,
        );
        const token = (
          await identity.rotateSession(
            (
              await identity.issueSession(
                theirsOwner,
                "password_verified",
                fixture,
              )
            ).token,
            "full",
            fixture,
          )
        ).token;
        const { job: queued } = await jobs.enqueue(
          token,
          theirs.id,
          randomUUID(),
        );
        const claim = await queue.claim();
        assert.ok(claim);
        assert.equal(claim.id, queued.id);
        const bytes = Buffer.from(csvB, "utf8");
        const versionTheirs = randomUUID();
        await files.writeFeedVersion(versionTheirs, bytes);
        assert.equal(
          await queue.complete(claim, {
            id: versionTheirs,
            contentSha256: createHash("sha256").update(bytes).digest("hex"),
            byteSize: bytes.byteLength,
            lineCount: 1,
          }),
          "ok",
        );

        const theirsFeed = await handlers.read(theirs.publicId);
        assert.equal(theirsFeed.status, 200);
        assert.equal(
          Buffer.from(await theirsFeed.arrayBuffer()).equals(bytes),
          true,
        );
        assert.equal(await pointerOf(theirs.id), versionTheirs);
        // The first account's record did not move: same pointer, and the same
        // bytes re-served by its own public link after the other publish.
        const mineAfter = await new PostgresPublication(pool!).currentFeed(
          mine.publicId,
        );
        assert.ok(mineAfter);
        assert.equal(mineAfter.versionId, versionMine);
        const mineLinkAfter = await handlers.read(mine.publicId);
        assert.equal(mineLinkAfter.status, 200);
        const mineServed = Buffer.from(await mineLinkAfter.arrayBuffer());
        assert.equal(mineServed.equals(mineBytes), true);
        // Identical content on both links, and still exactly one pointer each.
        for (const asnId of [mine.id, theirs.id])
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id=$1",
                  [asnId],
                )
              ).rows[0].n,
            ),
            1,
          );
      },
    );

    await t.test(
      "the route exposes GET only and no second dynamic segment remains",
      async () => {
        const source = readFileSync(routeFile, "utf8");
        assert.match(source, /export\s+async\s+function\s+GET/);
        assert.doesNotMatch(
          source,
          /export\s+(const|async\s+function|function)\s+(POST|PUT|PATCH|DELETE|HEAD|OPTIONS)/,
          routeFile,
        );
        // Next rejects two dynamic names at one position; the legacy folder must
        // be gone rather than sitting beside the new one.
        assert.equal(existsSync("src/app/geofeed/[asnumber]"), false);
      },
    );

    await t.test(
      "the file store never builds a path from a non-uuid",
      async () => {
        assert.equal(await files.readFeedVersion(randomUUID()), null);
        for (const value of [
          "../etc",
          "/etc/passwd",
          "",
          "..",
          `${randomUUID()}/x`,
        ])
          await assert.rejects(files.readFeedVersion(value), /must be a uuid/);
      },
    );

    await t.test(
      "a worker-produced version is served, and a later failure keeps it",
      async () => {
        // The whole chain instead of a seeded row: enqueue, claim, generate,
        // write the file, publish inside the finish, then read anonymously.
        const queue = new PostgresFeedQueue(pool!);
        const jobs = new PostgresFeedJobs(identity);
        const owner = await user();
        const workerRecord = await record(owner, 64520);
        const token = (
          await identity.rotateSession(
            (await identity.issueSession(owner, "password_verified", fixture))
              .token,
            "full",
            fixture,
          )
        ).token;
        await admin.query(
          "INSERT INTO countries (code, name) VALUES ('US','United States') ON CONFLICT (code) DO NOTHING",
        );
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
           VALUES ($1,$2,'203.0.112.0/23','US')`,
          [owner, workerRecord.id],
        );
        const generation = {
          queue,
          source: new PostgresFeedSource(pool!),
          generator: new LegacyFeedGenerator(),
          lookup: {
            async overview() {
              return { relatedPrefixes: [], originAsn: null };
            },
          },
          files,
        };
        const pointer = async () =>
          (
            await admin.query(
              "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
              [workerRecord.id],
            )
          ).rows[0]?.version_id ?? null;

        await jobs.enqueue(token, workerRecord.id, randomUUID());
        const first = await runOneFeedJob(generation);
        assert.equal(first.state, "succeeded");
        const versionId = (first as { versionId: string }).versionId;
        const expected = "203.0.112.0/24,US,,,\r\n203.0.113.0/24,US,,,\r\n";
        const response = await handlers.read(workerRecord.publicId);
        assert.equal(response.status, 200);
        assert.equal(
          Buffer.from(await response.arrayBuffer()).toString(),
          expected,
        );
        assert.equal(await pointer(), versionId);

        // The same record fails on a second click: nothing is published and the
        // link keeps serving the bytes the first job committed.
        await jobs.enqueue(token, workerRecord.id, randomUUID());
        const second = await runOneFeedJob({
          ...generation,
          lookup: {
            async overview() {
              // The adapter's transport fault: the registry did not answer.
              throw new UpstreamUnavailable();
            },
          },
        });
        assert.deepEqual(second, {
          state: "failed",
          failureCode: "upstream_unavailable",
        });
        assert.equal(await pointer(), versionId);
        const afterFailure = await handlers.read(workerRecord.publicId);
        assert.equal(afterFailure.status, 200);
        assert.equal(
          Buffer.from(await afterFailure.arrayBuffer()).toString(),
          expected,
        );
        // The failure registered no version at all.
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [workerRecord.id],
              )
            ).rows[0].n,
          ),
          1,
        );
      },
    );

    await t.test(
      "a configuration fault is sanitized on every read",
      async () => {
        const broken = publicationHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        const response = await broken.read(asnA.publicId);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const text = await response.text();
        assert.ok(!text.includes("secret"));
        assert.ok(!text.includes("postgres://"));
        assert.equal(JSON.parse(text).code, "unavailable");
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
