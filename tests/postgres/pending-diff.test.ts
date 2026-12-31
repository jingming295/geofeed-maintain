import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import {
  PostgresPendingDiff,
  maxDiffPreviewLines,
  publishedPreviewLines,
} from "../../src/infra/db/pending-diff";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresOverview } from "../../src/infra/db/overview";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import {
  PostgresPrefixOverviews,
  RecordingPrefixLookup,
  refreshPrefixOverviews,
} from "../../src/infra/db/prefix-overviews";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";
import {
  buildFeedLines,
  foreignRelatedCandidates,
} from "../../src/modules/publication/application/generate";
import type { PrefixOverview } from "../../src/modules/publication/ports/generator";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

/*
 * Story 8.6: the precise half of draft detection, end to end against a real
 * database and real version files. The suite pins the contract the Pending
 * diff card leans on:
 *
 *  - the recomputed side is the real generator's output (same source rows,
 *    same rules — /24 expansion, CIDR order, cleaned columns);
 *  - the compared side is the bytes the pointer serves, so a restore changes
 *    the diff by changing the pointer, nothing else;
 *  - line comparison is multiset-exact: equal lines cancel, a duplicate
 *    cancels one copy at a time;
 *  - the cheap mark gates the expensive half: a quiet record previews the
 *    served file instead of recomputing;
 *  - every miss (foreign asnId, unknown asnId, blocked, soft-deleted) is the
 *    same not_found, and a missing file degrades honestly (no fake diff).
 */

test("a feed of a thousand prefixes is worked out in well under a second", async () => {
  // Every sync works its record's file out in the app's own process (ticket 26).
  const ours = Array.from(
    { length: 1_000 },
    (_, index) => `10.${index >> 6}.${(index & 63) * 4}.0/22`,
  );
  const child = "10.0.1.0/24";
  const foreign = "10.0.6.0/24";
  const rows = [ours[0], child, ...ours.slice(1)].map((cidr) => ({
    cidr,
    countryCode: cidr === child ? "SG" : "HK",
    region: "",
    city: "",
    postal: "",
  }));
  const lookup = {
    async overview(resource: string): Promise<PrefixOverview> {
      if (resource === foreign)
        return { relatedPrefixes: [], originAsn: "64999" };
      return {
        // Our own /24 in the first, another network's in the second.
        relatedPrefixes:
          resource === ours[0]
            ? [child]
            : resource === ours[1]
              ? [foreign]
              : [],
        originAsn: "64500",
      };
    },
  };
  const before = process.cpuUsage();
  const lines = await buildFeedLines(
    { asNumber: "64500", rows },
    lookup,
    new AbortController().signal,
  );
  const { user, system } = process.cpuUsage(before);
  // Our own work, not the wall clock: a busy machine must not fail this.
  assert.ok(
    user + system < 1_000_000,
    `${Math.round((user + system) / 1000)} ms`,
  );

  // The child's line comes first, then its parent's others, in address order.
  const parts = ours.flatMap((cidr) => {
    const [a, b, c] = cidr.split(/[./]/).map(Number);
    return [0, 1, 2, 3].map((offset) => `${a}.${b}.${c + offset}.0/24`);
  });
  assert.deepEqual(lines, [
    `${child},SG,,,`,
    ...parts
      .filter((cidr) => cidr !== child && cidr !== foreign)
      .map((cidr) => `${cidr},HK,,,`),
  ]);
});

test("more prefixes than the generator remembers still compare right", () => {
  // 25,600 /24s, over the 20,000 it keeps: the memory starts over on the way.
  const related = Array.from(
    { length: 25_600 },
    (_, index) => `10.${100 + (index >> 8)}.${index & 255}.0/24`,
  );
  const inside = (cidrs: string[]) =>
    foreignRelatedCandidates("10.128.0.0/9", cidrs, ["10.199.0.0/16"]);
  const expected = related.filter((cidr) => {
    const second = Number(cidr.split(".")[1]);
    return second >= 128 && second !== 199;
  });
  assert.deepEqual(inside(related), expected);
  // And again, now that some of them are remembered.
  assert.deepEqual(inside(related.toReversed()), expected.toReversed());
});

test("PostgreSQL pending diff", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  const storage = await mkdtemp(join(tmpdir(), "geofeed-pending-"));
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "pending_diff_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const files = new FileFeedStore(storage);
    const diff = new PostgresPendingDiff(store, pool, files);
    const { user, record, full } = catalogRows(admin, store);

    const sha = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const lineCount = (text: string) =>
      text.split("\r\n").filter(Boolean).length;

    const addPrefix = (
      userId: string,
      asnId: string,
      cidr: string,
      country: string | null,
    ) =>
      admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code)
         VALUES ($1, $2, $3::cidr, true, $4)`,
        [userId, asnId, cidr, country],
      );
    // The bump every feed-input write makes: a location, or a located prefix that
    // went away or came back.
    const bump = (asnId: string) =>
      admin.query(
        "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
        [asnId],
      );

    /*
     * A complete publish provenance: the version row, the file the public
     * read would serve, the pointer, and the succeeded job carrying the
     * record revision the version was based on. The file is optional so a
     * suite case can seed a pointer whose bytes are gone.
     */
    async function seedPublish(
      userId: string,
      asnId: string,
      version: number,
      revision: number,
      text: string | null,
    ) {
      const versionId = randomUUID();
      if (text !== null)
        await files.writeFeedVersion(versionId, Buffer.from(text, "utf8"));
      await admin.query(
        `INSERT INTO feed_versions
           (id, user_asn_id, version, state, content_sha256, byte_size, line_count,
            input_revision)
         VALUES ($1, $2, $3, 'successful', $4, $5, $6, $7)`,
        [
          versionId,
          asnId,
          version,
          sha(Buffer.from(text ?? "", "utf8")),
          Buffer.byteLength(text ?? "", "utf8"),
          lineCount(text ?? ""),
          revision,
        ],
      );
      await admin.query(
        `INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)
         ON CONFLICT (user_asn_id)
         DO UPDATE SET version_id = EXCLUDED.version_id, updated_at = now()`,
        [asnId, versionId],
      );
      const authVersion = (
        await admin.query<{ auth_version: number }>(
          "SELECT auth_version FROM users WHERE id = $1",
          [userId],
        )
      ).rows[0].auth_version;
      await admin.query(
        `INSERT INTO feed_jobs
           (user_asn_id, requested_by, idempotency_key, state,
            requester_auth_version, owner_auth_version, record_revision,
            received_at, deadline_at, finished_at, attempts, version_id)
         VALUES ($1, $2, $3, 'succeeded', $4, $4, $5,
                 now(), now() + interval '60 seconds', now(), 1, $6)`,
        [
          asnId,
          userId,
          `k${randomUUID().replaceAll("-", "")}`,
          authVersion,
          revision,
          versionId,
        ],
      );
      return versionId;
    }

    await admin.query(
      "INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('SG','Singapore')",
    );

    await t.test(
      "a quiet record previews the served bytes and diffs nothing",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64500);
        await addPrefix(u, asn.id, "203.0.113.0/24", "HK");
        await seedPublish(u, asn.id, 1, 1, "203.0.113.0/24,HK,,,\r\n");
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, false);
        assert.equal(view.currentVersion, 1);
        assert.equal(view.nextVersion, 2);
        assert.deepEqual(view.additions, []);
        assert.deepEqual(view.removals, []);
        assert.equal(view.totalAdded, 0);
        assert.equal(view.totalRemoved, 0);
        assert.equal(view.currentLineCount, 1);
        assert.equal(view.fileMissing, false);
        assert.deepEqual(view.publishedPreview, ["203.0.113.0/24,HK,,,"]);
      },
    );

    await t.test(
      "an added prefix after the publish is exactly one + line",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64501);
        await addPrefix(u, asn.id, "203.0.113.0/24", "HK");
        await seedPublish(u, asn.id, 1, 1, "203.0.113.0/24,HK,,,\r\n");
        await addPrefix(u, asn.id, "203.0.114.0/24", "HK");
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.deepEqual(view.additions, ["203.0.114.0/24,HK,,,"]);
        assert.deepEqual(view.removals, []);
        assert.equal(view.totalAdded, 1);
        assert.equal(view.totalRemoved, 0);
        assert.equal(view.publishedPreview, null);
      },
    );

    await t.test(
      "stored registry answers keep another network's /24 out of the preview",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64522);
        await addPrefix(u, asn.id, "198.51.0.0/23", "HK");
        await seedPublish(u, asn.id, 1, 1, "198.51.0.0/24,HK,,,\r\n");
        await bump(asn.id);

        // Never looked up: the preview can only show the full expansion.
        assert.deepEqual((await diff.get(token, asn.id)).additions, [
          "198.51.1.0/24,HK,,,",
        ]);

        const overviews = new PostgresPrefixOverviews(pool!);
        await overviews.save("198.51.0.0/23", {
          relatedPrefixes: ["198.51.1.0/24"],
          originAsn: "64522",
        });
        await overviews.save("198.51.1.0/24", {
          relatedPrefixes: [],
          originAsn: "64999",
        });

        // Nothing really changed, so nothing is waiting and nothing is marked.
        const quiet = await diff.get(token, asn.id);
        assert.equal(quiet.totalAdded, 0);
        assert.deepEqual(quiet.stripMarks, {});

        // A real change marks the block, and still leaves that /24 out.
        await admin.query(
          "UPDATE prefixes SET country_code = 'SG' WHERE user_asn_id = $1",
          [asn.id],
        );
        const moved = await diff.get(token, asn.id);
        assert.deepEqual(moved.additions, ["198.51.0.0/24,SG,,,"]);
        assert.deepEqual(moved.removals, ["198.51.0.0/24,HK,,,"]);
        assert.deepEqual(moved.stripMarks, { "198.51.0.0/23": "added" });
      },
    );

    await t.test(
      "a refresh stores every answer and survives a failing lookup",
      async () => {
        const u = await user();
        const asn = await record(u, 64523);
        await addPrefix(u, asn.id, "198.52.0.0/23", "HK");
        await addPrefix(u, asn.id, "2001:db8:5::/48", "HK");
        const asked: string[] = [];
        const answers: Record<string, string[]> = {
          "198.52.0.0/23": ["198.52.1.0/24", "198.52.0.0/24"],
        };
        await refreshPrefixOverviews(
          new PostgresFeedSource(pool!),
          new RecordingPrefixLookup(
            {
              async overview(resource) {
                asked.push(resource);
                if (resource === "198.52.0.0/24") throw new Error("down");
                return {
                  relatedPrefixes: answers[resource] ?? [],
                  originAsn: "64999",
                };
              },
            },
            new PostgresPrefixOverviews(pool!),
          ),
          new PostgresPrefixOverviews(pool!),
          asn.id,
          AbortSignal.timeout(5_000),
        );
        assert.deepEqual(asked.sort(), [
          "198.52.0.0/23",
          "198.52.0.0/24",
          "198.52.1.0/24",
        ]);
        const stored = await admin.query(
          "SELECT prefix FROM prefix_overviews WHERE prefix LIKE '198.52.%' ORDER BY prefix",
        );
        assert.deepEqual(
          stored.rows.map((row) => row.prefix),
          ["198.52.0.0/23", "198.52.1.0/24"],
        );
      },
    );

    await t.test(
      "stale prefix_overviews rows with a foreign less-specific parent are ignored immediately",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 138997);
        await addPrefix(u, asn.id, "216.236.12.0/22", "SG");

        const overviews = new PostgresPrefixOverviews(pool!);
        await overviews.save("216.236.12.0/22", {
          relatedPrefixes: ["216.236.8.0/21"],
          originAsn: "138997",
        });
        await overviews.save("216.236.8.0/21", {
          relatedPrefixes: [],
          originAsn: "402310",
        });

        // Without re-syncing, storedLookup ignores the less-specific parent row
        // (and skips the second DB read when no valid sub-prefixes remain), and
        // the pending preview emits all four /24s.
        let readCount = 0;
        const countedPool = {
          query: (...args: Parameters<Pool["query"]>) => {
            readCount++;
            return pool!.query(...args);
          },
        } as unknown as Pool;
        const lookup = await new PostgresPrefixOverviews(
          countedPool,
        ).storedLookup(["216.236.12.0/22"]);
        assert.equal(readCount, 1);
        assert.deepEqual(
          await lookup.overview("216.236.8.0/21", new AbortController().signal),
          { relatedPrefixes: [], originAsn: null },
        );
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, true);
        assert.equal(view.totalAdded, 4);
        assert.deepEqual(view.additions, [
          "216.236.12.0/24,SG,,,",
          "216.236.13.0/24,SG,,,",
          "216.236.14.0/24,SG,,,",
          "216.236.15.0/24,SG,,,",
        ]);

        // When a stale row lists both a foreign parent and a foreign child,
        // only the more-specific child is excluded.
        await overviews.save("216.236.12.0/22", {
          relatedPrefixes: ["216.236.8.0/21", "216.236.13.0/24"],
          originAsn: "138997",
        });
        await overviews.save("216.236.13.0/24", {
          relatedPrefixes: [],
          originAsn: "64501",
        });
        const mixed = await diff.get(token, asn.id);
        assert.equal(mixed.totalAdded, 3);
        assert.deepEqual(mixed.additions, [
          "216.236.12.0/24,SG,,,",
          "216.236.14.0/24,SG,,,",
          "216.236.15.0/24,SG,,,",
        ]);
      },
    );

    await t.test(
      "refreshPrefixOverviews queries and stores only more-specific related prefixes, matching publish",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64524);
        await addPrefix(u, asn.id, "198.54.12.0/22", "SG");
        await addPrefix(u, asn.id, "198.54.14.0/24", "HK");
        await addPrefix(u, asn.id, "198.55.100.0/24", "SG");
        const asked: string[] = [];
        const answers: Record<string, PrefixOverview> = {
          "198.54.12.0/22": {
            relatedPrefixes: [
              "198.54.8.0/21",
              "198.54.13.0/24",
              "198.54.14.0/24",
            ],
            originAsn: "64524",
          },
          "198.54.14.0/24": {
            relatedPrefixes: ["198.54.8.0/21", "198.54.12.0/22"],
            originAsn: "64524",
          },
          "198.54.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
          "198.54.13.0/24": {
            relatedPrefixes: ["198.54.13.128/25"],
            originAsn: "64501",
          },
          "198.55.100.0/24": {
            relatedPrefixes: ["198.55.100.0/23"],
            originAsn: "64524",
          },
          "198.55.100.0/23": { relatedPrefixes: [], originAsn: "64502" },
        };
        const liveLookup = {
          async overview(resource: string) {
            asked.push(resource);
            return (
              answers[resource] ?? { relatedPrefixes: [], originAsn: null }
            );
          },
        };
        const feedSource = new PostgresFeedSource(pool!);
        await refreshPrefixOverviews(
          feedSource,
          new RecordingPrefixLookup(
            liveLookup,
            new PostgresPrefixOverviews(pool!),
          ),
          new PostgresPrefixOverviews(pool!),
          asn.id,
          AbortSignal.timeout(5_000),
        );
        assert.deepEqual(asked.sort(), [
          "198.54.12.0/22",
          "198.54.13.0/24",
          "198.54.14.0/24",
          "198.55.100.0/24",
        ]);
        const stored = await admin.query(
          "SELECT prefix FROM prefix_overviews WHERE prefix LIKE '198.54.%' OR prefix LIKE '198.55.%' ORDER BY prefix",
        );
        assert.deepEqual(
          stored.rows.map((row) => row.prefix),
          [
            "198.54.12.0/22",
            "198.54.13.0/24",
            "198.54.14.0/24",
            "198.55.100.0/24",
          ],
        );

        // Preview from refreshed cache matches real generation line for line.
        const preview = await diff.get(token, asn.id);
        const published = await buildFeedLines(
          await feedSource.load(asn.id),
          {
            async overview(resource: string) {
              return (
                answers[resource] ?? { relatedPrefixes: [], originAsn: null }
              );
            },
          },
          new AbortController().signal,
        );
        assert.deepEqual(preview.additions, published);
        assert.deepEqual(preview.additions, [
          "198.54.14.0/24,HK,,,",
          "198.54.12.0/24,SG,,,",
          "198.54.15.0/24,SG,,,",
          "198.55.100.0/24,SG,,,",
        ]);
      },
    );

    await t.test(
      "dirty entries in a cached answer are ignored and their rows are not read",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64525);
        await addPrefix(u, asn.id, "198.56.12.0/22", "SG");
        const dirty = [
          "not-a-cidr",
          " 198.56.14.0/24",
          "198.56.15.0/24 ",
          "198.56.12.1/23",
        ];
        const overviews = new PostgresPrefixOverviews(pool!);
        await overviews.save("198.56.12.0/22", {
          relatedPrefixes: dirty,
          originAsn: "64525",
        });
        for (const entry of dirty)
          await overviews.save(entry, {
            relatedPrefixes: [],
            originAsn: "64999",
          });

        const lookup = await overviews.storedLookup(["198.56.12.0/22"]);
        for (const entry of dirty)
          assert.deepEqual(
            await lookup.overview(entry, new AbortController().signal),
            { relatedPrefixes: [], originAsn: null },
            entry,
          );
        assert.deepEqual((await diff.get(token, asn.id)).additions, [
          "198.56.12.0/24,SG,,,",
          "198.56.13.0/24,SG,,,",
          "198.56.14.0/24,SG,,,",
          "198.56.15.0/24,SG,,,",
        ]);
      },
    );

    await t.test(
      "a refresh neither asks about nor stores anything longer than /24",
      async () => {
        const u = await user();
        const asn = await record(u, 64526);
        await addPrefix(u, asn.id, "198.57.0.0/22", "SG");
        await addPrefix(u, asn.id, "198.57.8.0/24", "HK");
        const answers: Record<string, string[]> = {
          "198.57.0.0/22": ["198.57.1.0/25", "198.57.2.64/26", "198.57.3.7/32"],
          "198.57.8.0/24": ["198.57.8.128/25"],
        };
        const asked: string[] = [];
        await refreshPrefixOverviews(
          new PostgresFeedSource(pool!),
          new RecordingPrefixLookup(
            {
              async overview(resource) {
                asked.push(resource);
                return {
                  relatedPrefixes: answers[resource] ?? [],
                  originAsn: "64999",
                };
              },
            },
            new PostgresPrefixOverviews(pool!),
          ),
          new PostgresPrefixOverviews(pool!),
          asn.id,
          AbortSignal.timeout(5_000),
        );
        assert.deepEqual(asked.sort(), Object.keys(answers));
        const stored = await admin.query(
          "SELECT prefix FROM prefix_overviews WHERE prefix LIKE '198.57.%' ORDER BY prefix",
        );
        assert.deepEqual(
          stored.rows.map((row) => row.prefix),
          Object.keys(answers),
        );
      },
    );

    await t.test(
      "cached rows longer than /24 are neither read nor heeded by the preview",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64527);
        await addPrefix(u, asn.id, "198.58.0.0/22", "SG");
        await addPrefix(u, asn.id, "198.58.8.0/24", "HK");
        const answers: Record<string, string[]> = {
          "198.58.0.0/22": ["198.58.1.0/25", "198.58.2.64/26", "198.58.3.7/32"],
          "198.58.8.0/24": ["198.58.8.128/25"],
        };
        const longer = Object.values(answers).flat();
        const overviews = new PostgresPrefixOverviews(pool!);
        for (const [prefix, relatedPrefixes] of Object.entries(answers))
          await overviews.save(prefix, { relatedPrefixes, originAsn: "64527" });
        // As an earlier build left them: a row each, announced by another AS.
        for (const entry of longer)
          await overviews.save(entry, {
            relatedPrefixes: [],
            originAsn: "64999",
          });

        const lookup = await overviews.storedLookup(Object.keys(answers));
        for (const entry of longer)
          assert.deepEqual(
            await lookup.overview(entry, new AbortController().signal),
            { relatedPrefixes: [], originAsn: null },
            entry,
          );
        assert.deepEqual((await diff.get(token, asn.id)).additions, [
          "198.58.0.0/24,SG,,,",
          "198.58.1.0/24,SG,,,",
          "198.58.2.0/24,SG,,,",
          "198.58.3.0/24,SG,,,",
          "198.58.8.0/24,HK,,,",
        ]);
      },
    );

    await t.test(
      "a /24 inside an owned child is not asked about, stored or read for the parent",
      async () => {
        const u = await user();
        const asn = await record(u, 64528);
        await addPrefix(u, asn.id, "198.59.0.0/22", "SG");
        await addPrefix(u, asn.id, "198.59.0.0/23", "HK");
        const owned = ["198.59.0.0/22", "198.59.0.0/23"];
        const overviews = new PostgresPrefixOverviews(pool!);
        const asked: string[] = [];
        await refreshPrefixOverviews(
          new PostgresFeedSource(pool!),
          new RecordingPrefixLookup(
            {
              // Only the /22's answer names it: named by the /23's too, it
              // would have to be asked about for the /23.
              async overview(resource) {
                asked.push(resource);
                return {
                  relatedPrefixes:
                    resource === "198.59.0.0/22" ? ["198.59.1.0/24"] : [],
                  originAsn: "64528",
                };
              },
            },
            overviews,
          ),
          overviews,
          asn.id,
          AbortSignal.timeout(5_000),
        );
        assert.deepEqual(asked.sort(), owned);
        const stored = await admin.query(
          "SELECT prefix FROM prefix_overviews WHERE prefix LIKE '198.59.%' ORDER BY prefix",
        );
        assert.deepEqual(
          stored.rows.map((row) => row.prefix),
          owned,
        );

        // A row for it, as another record's refresh could leave, is not read.
        await overviews.save("198.59.1.0/24", {
          relatedPrefixes: [],
          originAsn: "64999",
        });
        const lookup = await overviews.storedLookup(owned);
        assert.deepEqual(
          await lookup.overview("198.59.1.0/24", new AbortController().signal),
          { relatedPrefixes: [], originAsn: null },
        );
      },
    );

    await t.test(
      "a refresh asks first what was never answered, then the oldest answers",
      async () => {
        const u = await user();
        const asn = await record(u, 64529);
        const [never, newest, oldest, middle, late] = [
          "198.60.0.0/22",
          "198.60.4.0/22",
          "198.60.8.0/22",
          "198.60.12.0/22",
          "198.60.16.0/22",
        ];
        for (const cidr of [never, newest, oldest, middle, late])
          await addPrefix(u, asn.id, cidr, "HK");
        const overviews = new PostgresPrefixOverviews(pool!);
        const answered = async (cidr: string, hoursAgo: number) => {
          await overviews.save(cidr, {
            // The oldest answer names a /24 whose own answer is still missing.
            relatedPrefixes: cidr === oldest ? ["198.60.9.0/24"] : [],
            originAsn: "64529",
          });
          await admin.query(
            "UPDATE prefix_overviews SET fetched_at = now() - make_interval(hours => $2) WHERE prefix = $1",
            [cidr, hoursAgo],
          );
        };
        await answered(newest, 1);
        await answered(oldest, 9);
        await answered(middle, 5);
        await answered(late, 3);
        const order = ["198.60.9.0/24", never, oldest, middle, late, newest];
        assert.deepEqual(
          await overviews.oldestFirst([never, newest, oldest, middle, late]),
          order,
        );

        // What only a new answer names goes to the front and takes the next free
        // place, while the four questions asked together are still waiting.
        const asked: string[] = [];
        const waiting = new Map<string, () => void>();
        const answers: Record<string, string[]> = {
          [never]: ["198.60.1.0/24", "198.60.2.0/24"],
        };
        const refresh = refreshPrefixOverviews(
          new PostgresFeedSource(pool!),
          {
            async overview(resource) {
              asked.push(resource);
              await new Promise<void>((resolve) =>
                waiting.set(resource, resolve),
              );
              return {
                relatedPrefixes: answers[resource] ?? [],
                originAsn: "64529",
              };
            },
          },
          overviews,
          asn.id,
          AbortSignal.timeout(30_000),
        );
        const askedSoFar = async (count: number) => {
          for (let attempt = 0; asked.length < count; attempt += 1) {
            assert.ok(attempt < 1_000, `only asked about ${asked.join(", ")}`);
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          // Nothing more than that, however long the others take.
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(asked.length, count);
        };
        const answer = (cidr: string) => {
          waiting.get(cidr)!();
          waiting.delete(cidr);
        };
        await askedSoFar(4);
        assert.deepEqual(asked, order.slice(0, 4));
        answer(never);
        await askedSoFar(5);
        assert.equal(asked[4], "198.60.1.0/24");
        answer(oldest);
        await askedSoFar(6);
        assert.equal(asked[5], "198.60.2.0/24");
        answer(middle);
        await askedSoFar(7);
        assert.equal(asked[6], late);
        answer(late);
        await askedSoFar(8);
        assert.equal(asked[7], newest);
        // Each of them once.
        assert.equal(new Set(asked).size, 8);
        for (const cidr of [...waiting.keys()]) answer(cidr);
        await refresh;
        assert.equal(asked.length, 8);
      },
    );

    await t.test(
      "a failed save never fails the lookup that made it",
      async () => {
        const answer = { relatedPrefixes: [], originAsn: "64999" };
        const lookup = new RecordingPrefixLookup(
          { overview: async () => answer },
          {
            save: async () => {
              throw new Error("database down");
            },
          },
        );
        assert.deepEqual(
          await lookup.overview("198.53.0.0/24", AbortSignal.timeout(1_000)),
          answer,
        );
      },
    );

    await t.test(
      "a child split out of a published parent marks the child's block only",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64520);
        await addPrefix(u, asn.id, "198.18.0.0/23", "HK");
        await seedPublish(
          u,
          asn.id,
          1,
          1,
          "198.18.0.0/24,HK,,,\r\n198.18.1.0/24,HK,,,\r\n",
        );
        await addPrefix(u, asn.id, "198.18.0.0/24", "SG");
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.deepEqual(view.additions, ["198.18.0.0/24,SG,,,"]);
        assert.deepEqual(view.removals, ["198.18.0.0/24,HK,,,"]);
        assert.deepEqual(view.stripMarks, { "198.18.0.0/24": "added" });
      },
    );

    await t.test(
      "marks come from the whole diff, past the preview's line limit",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64521);
        await addPrefix(u, asn.id, "198.18.0.0/23", "HK");
        await addPrefix(u, asn.id, "198.19.0.0/23", "HK");
        const wide = Array.from(
          { length: maxDiffPreviewLines + 1 },
          (_, index) => `198.20.${index}.0/24`,
        );
        for (const cidr of wide) await addPrefix(u, asn.id, cidr, "HK");
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, true);
        assert.equal(view.additions.length, maxDiffPreviewLines);
        assert.equal(view.stripMarks["198.20.50.0/24"], "added");
      },
    );

    await t.test(
      "a withdrawn prefix is exactly one − line; duplicates cancel once each",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64502);
        await addPrefix(u, asn.id, "203.0.113.0/24", "HK");
        await seedPublish(u, asn.id, 1, 1, "203.0.113.0/24,HK,,,\r\n");
        await admin.query("DELETE FROM prefixes WHERE user_asn_id = $1", [
          asn.id,
        ]);
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.deepEqual(view.additions, []);
        assert.deepEqual(view.removals, ["203.0.113.0/24,HK,,,"]);
        assert.equal(view.totalAdded, 0);
        assert.equal(view.totalRemoved, 1);

        // Multiset semantics: the served file holds the line twice, the
        // recomputed feed once — one copy cancels, exactly one remains.
        const dup = await record(u, 64503);
        const line = "203.0.116.0/24,HK,,,";
        await addPrefix(u, dup.id, "203.0.116.0/24", "HK");
        await seedPublish(u, dup.id, 1, 1, `${line}\r\n${line}\r\n`);
        await bump(dup.id);
        const dupView = await diff.get(token, dup.id);
        assert.deepEqual(dupView.additions, []);
        assert.deepEqual(dupView.removals, [line]);
        assert.equal(dupView.totalRemoved, 1);
      },
    );

    await t.test(
      "the diff compares against the pointed version, so a restore changes it",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64504);
        const x1 = "203.0.113.0/24,HK,,,";
        const x2 = "203.0.114.0/24,HK,,,";
        const x3 = "203.0.115.0/24,HK,,,";
        await addPrefix(u, asn.id, "203.0.113.0/24", "HK");
        await addPrefix(u, asn.id, "203.0.114.0/24", "HK");
        const v1 = await seedPublish(u, asn.id, 1, 1, `${x1}\r\n${x2}\r\n`);
        // The second publish adds a third line and moves the pointer.
        await addPrefix(u, asn.id, "203.0.115.0/24", "HK");
        await bump(asn.id); // revision 2
        await seedPublish(u, asn.id, 2, 2, `${x1}\r\n${x2}\r\n${x3}\r\n`);
        // A restore: the pointer goes back to v1 and only the fence revision
        // moves — the served bytes are v1's, so those are the compared half,
        // and v1 predates the third prefix, so the record waits again.
        await admin.query(
          "UPDATE feed_pointers SET version_id = $2, updated_at = now() WHERE user_asn_id = $1",
          [asn.id, v1],
        );
        await admin.query(
          "UPDATE user_asns SET revision = revision + 1 WHERE id = $1",
          [asn.id],
        );
        const view = await diff.get(token, asn.id);
        assert.equal(view.currentVersion, 1);
        assert.equal(view.nextVersion, 2);
        assert.deepEqual(view.additions, [x3]);
        assert.deepEqual(view.removals, []);
      },
    );

    await t.test(
      "a first publish counts the generator's own lines",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64505);
        await addPrefix(u, asn.id, "203.0.115.0/24", "SG");
        await addPrefix(u, asn.id, "2001:db8:aa::/48", "SG");
        await addPrefix(u, asn.id, "203.0.116.0/24", null); // no country: no line
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, true);
        assert.equal(view.currentVersion, null);
        assert.equal(view.nextVersion, 1);
        assert.equal(view.totalAdded, 2);
        // The generator's own output: CIDR order (IPv4 first), /24 as-is,
        // IPv6 verbatim, empty columns carried as empty.
        assert.deepEqual(view.additions, [
          "203.0.115.0/24,SG,,,",
          "2001:db8:aa::/48,SG,,,",
        ]);
        assert.deepEqual(view.removals, []);
        assert.equal(view.publishedPreview, null);
        assert.equal(view.fileMissing, false);

        // Nothing the generator would publish: an honest zero, because the
        // real publish would refuse an empty feed.
        const empty = await record(u, 64506);
        await addPrefix(u, empty.id, "203.0.117.0/24", null);
        const emptyView = await diff.get(token, empty.id);
        assert.equal(emptyView.firstPublish, true);
        assert.equal(emptyView.totalAdded, 0);
        assert.deepEqual(emptyView.additions, []);
      },
    );

    await t.test("every miss is one byte-identical not_found", async () => {
      const a = await user();
      const b = await user();
      const aTok = await full(a);
      const own = await record(a, 64510);
      const foreign = await record(b, 64510); // same number, another account
      const blocked = await record(a, 64511);
      const deleted = await record(a, 64512);
      await admin.query(
        "UPDATE user_asns SET moderation_block = true WHERE id = $1",
        [blocked.id],
      );
      await admin.query(
        "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
        [deleted.id],
      );

      const failureOf = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return null;
        } catch (error) {
          return error;
        }
      };
      const misses = [
        await failureOf(() => diff.get(aTok, foreign.id)),
        await failureOf(() => diff.get(aTok, randomUUID())),
        await failureOf(() => diff.get(aTok, blocked.id)),
        await failureOf(() => diff.get(aTok, deleted.id)),
      ];
      const first = misses[0];
      assert.ok(first instanceof CatalogFailure, String(first));
      for (const miss of misses) {
        assert.ok(miss instanceof CatalogFailure, String(miss));
        assert.equal(miss.code, "not_found");
        assert.equal(miss.message, first.message);
      }
      // The owner's own record still answers.
      assert.ok((await diff.get(aTok, own.id)).firstPublish);
    });

    await t.test("a pointer whose file is gone degrades honestly", async () => {
      // Quiet record: the preview cannot be read, so nothing is invented.
      const u = await user();
      const token = await full(u);
      const quiet = await record(u, 64520);
      await addPrefix(u, quiet.id, "203.0.118.0/24", "HK");
      await seedPublish(u, quiet.id, 1, 1, null); // rows, no file
      const quietView = await diff.get(token, quiet.id);
      assert.equal(quietView.fileMissing, true);
      assert.equal(quietView.publishedPreview, null);
      assert.deepEqual(quietView.additions, []);
      assert.deepEqual(quietView.removals, []);

      // Waiting record: without the served half there is no diff to state,
      // and certainly no invented one.
      const waiting = await record(u, 64521);
      await addPrefix(u, waiting.id, "203.0.119.0/24", "HK");
      await seedPublish(u, waiting.id, 1, 1, null);
      await bump(waiting.id);
      const waitingView = await diff.get(token, waiting.id);
      assert.equal(waitingView.fileMissing, true);
      assert.equal(waitingView.totalAdded, 0);
      assert.equal(waitingView.totalRemoved, 0);
      assert.deepEqual(waitingView.additions, []);
      assert.deepEqual(waitingView.removals, []);
    });

    await t.test(
      "a wide draft caps the preview rows but not the counts",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64530);
        await addPrefix(u, asn.id, "203.0.120.0/24", "HK");
        await seedPublish(u, asn.id, 1, 1, "203.0.120.0/24,HK,,,\r\n");
        // A /18 expands to 64 /24 lines — more than the payload cap.
        await addPrefix(u, asn.id, "198.18.0.0/18", "HK");
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.equal(view.totalAdded, 64);
        assert.equal(view.additions.length, maxDiffPreviewLines);
        assert.equal(view.additions[0], "198.18.0.0/24,HK,,,");
        assert.deepEqual(view.removals, []);
      },
    );

    await t.test(
      "a mass withdrawal caps the removal rows but not the count",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64540);
        // 60 served lines — 60 prefixes — then every one of them withdrawn.
        const lines = Array.from(
          { length: 60 },
          (_, i) => `198.31.${i}.0/24,HK,,,`,
        );
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code)
           SELECT $1, $2, ($3 || i || '.0/24')::cidr, true, 'HK'
             FROM generate_series(0, 59) AS i`,
          [u, asn.id, "198.31."],
        );
        await seedPublish(u, asn.id, 1, 1, `${lines.join("\r\n")}\r\n`);
        await admin.query("DELETE FROM prefixes WHERE user_asn_id = $1", [
          asn.id,
        ]);
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.equal(view.totalRemoved, 60);
        assert.equal(view.removals.length, maxDiffPreviewLines);
        // The served file's own order: the first 50 lines fill the cap.
        assert.equal(view.removals[0], lines[0]);
        assert.equal(view.removals[maxDiffPreviewLines - 1], lines[49]);
        assert.deepEqual(view.additions, []);
        assert.equal(view.totalAdded, 0);
        assert.equal(view.publishedPreview, null);
      },
    );

    await t.test(
      "a quiet record's preview caps at its own row budget",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64541);
        // 8 served lines, nothing drifted: the quiet card previews the bytes
        // the link serves, truncated to the preview's own cap.
        const lines = Array.from(
          { length: 8 },
          (_, i) => `198.32.${i}.0/24,HK,,,`,
        );
        await seedPublish(u, asn.id, 1, 1, `${lines.join("\r\n")}\r\n`);
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, false);
        assert.equal(view.totalAdded, 0);
        assert.equal(view.totalRemoved, 0);
        assert.equal(view.publishedPreview?.length, publishedPreviewLines);
        assert.deepEqual(
          view.publishedPreview,
          lines.slice(0, publishedPreviewLines),
        );
        assert.equal(view.fileMissing, false);
      },
    );

    await t.test(
      "a retired code's lines leave with it and come back without it",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64550);
        await admin.query(
          "INSERT INTO countries (code, name) VALUES ('AD','Andorra') ON CONFLICT DO NOTHING",
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name)
           VALUES ('HK','NKT','Kwai Tsing District'),('AD','07','Andorra la Vella')
           ON CONFLICT DO NOTHING`,
        );
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code)
           VALUES ($1,$2,'192.0.2.0/24',true,'HK',NULL),
                  ($1,$2,'198.51.100.0/24',true,'AD','07'),
                  ($1,$2,'203.0.113.0/24',true,'HK','NKT')`,
          [u, asn.id],
        );
        await seedPublish(
          u,
          asn.id,
          1,
          1,
          "192.0.2.0/24,HK,,,\r\n198.51.100.0/24,AD,AD-07,,\r\n203.0.113.0/24,HK,HK-NKT,,\r\n",
        );
        assert.equal((await diff.get(token, asn.id)).totalAdded, 0);
        // An ISO 3166 sync retires HK-NKT and the whole of Andorra (epic 10,
        // story 2), and bumps the record like a location edit.
        await admin.query(
          "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
        );
        await admin.query(
          "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
        );
        await bump(asn.id);
        const view = await diff.get(token, asn.id);
        assert.deepEqual(view.removals, [
          "198.51.100.0/24,AD,AD-07,,",
          "203.0.113.0/24,HK,HK-NKT,,",
        ]);
        assert.deepEqual(view.additions, [
          "198.51.100.0/24,,,,",
          "203.0.113.0/24,HK,,,",
        ]);
        // Each block's line both leaves and arrives: it reads as added.
        assert.deepEqual(view.stripMarks, {
          "198.51.100.0/24": "added",
          "203.0.113.0/24": "added",
        });
      },
    );

    await t.test(
      "Replace… off a retired subdivision is a draft of one changed line per routed prefix",
      async () => {
        // Review finding A13's acceptance: production's record has nine routed
        // prefixes on HK-NKT, published while NKT was retired, so their lines
        // print an empty region. One move to ISO's HK-KI clears the record's
        // retired count and leaves a draft that changes exactly those nine.
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64551);
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name)
           VALUES ('HK','NKT','Kwai Tsing District'), ('HK','KI','Kwai Tsing')
           ON CONFLICT DO NOTHING`,
        );
        await admin.query(
          `UPDATE subdivisions
              SET retired_at = CASE WHEN code = 'NKT'
                                    THEN coalesce(retired_at, clock_timestamp()) END
            WHERE country_code = 'HK' AND code IN ('NKT', 'KI')`,
        );
        const nine = Array.from(
          { length: 9 },
          (_, index) => `198.18.${index + 1}.0/24`,
        );
        for (const cidr of nine)
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code)
             VALUES ($1, $2, $3::cidr, true, 'HK', 'NKT')`,
            [u, asn.id, cidr],
          );
        // An inactive prefix on the code moves too, but prints no line; a
        // routed one in Hong Kong with no subdivision keeps its line.
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code)
           VALUES ($1, $2, '198.18.10.0/24', false, 'HK', 'NKT'),
                  ($1, $2, '198.18.20.0/24', true, 'HK', NULL)`,
          [u, asn.id],
        );
        const published = [
          ...nine.map((cidr) => `${cidr},HK,,,`),
          "198.18.20.0/24,HK,,,",
        ];
        await seedPublish(u, asn.id, 1, 1, `${published.join("\r\n")}\r\n`);
        const overview = async () =>
          (await new PostgresOverview(store).list(token)).asns.find(
            (row) => row.id === asn.id,
          );
        // Quiet and counted before: the nine routed ones, not the inactive one.
        assert.equal((await overview())?.retired, 9);
        assert.equal((await overview())?.pending, false);
        assert.equal((await diff.get(token, asn.id)).totalAdded, 0);

        assert.deepEqual(
          await new PostgresPrefixes(store).replaceRetiredSubdivision(
            token,
            asn.id,
            { countryCode: "HK", from: "NKT", to: "KI" },
          ),
          {
            moved: 10,
            kept: 0,
            cities: 0,
            zipcodes: 0,
            elsewhere: 0,
            elsewhereRecords: 0,
            merged: [],
          },
        );
        // No retired hint for the record, and a draft is waiting.
        assert.equal((await overview())?.retired, 0);
        assert.equal((await overview())?.pending, true);
        const view = await diff.get(token, asn.id);
        assert.equal(view.firstPublish, false);
        assert.equal(view.totalRemoved, 9);
        assert.equal(view.totalAdded, 9);
        assert.deepEqual(
          view.removals,
          nine.map((cidr) => `${cidr},HK,,,`),
        );
        assert.deepEqual(
          view.additions,
          nine.map((cidr) => `${cidr},HK,HK-KI,,`),
        );
      },
    );

    await t.test(
      "Replace… moves a private city and zipcode with their prefixes: the drafts print them in the new subdivision",
      async () => {
        // The owner's decision (2026-12-09), AC2 and AC4: a city and its
        // zipcode registered in HK-NKT move with the prefixes that use them,
        // in this record and in the owner's other record, and both drafts
        // print the new region beside the same city and zipcode.
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64552);
        const other = await record(u, 64553);
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name)
           VALUES ('HK','NKT','Kwai Tsing District'), ('HK','KI','Kwai Tsing')
           ON CONFLICT DO NOTHING`,
        );
        // Made while NKT was valid; a sync has retired it since.
        const city = (
          await admin.query(
            `INSERT INTO cities (user_id, country_code, subdivision_code, name)
             VALUES ($1, 'HK', 'NKT', 'Ha Kwai Chung') RETURNING id`,
            [u],
          )
        ).rows[0].id as string;
        const zipcode = (
          await admin.query(
            `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
             VALUES ($1, 'HK', 'NKT', $2, '999077') RETURNING id`,
            [u, city],
          )
        ).rows[0].id as string;
        await admin.query(
          `UPDATE subdivisions
              SET retired_at = CASE WHEN code = 'NKT'
                                    THEN coalesce(retired_at, clock_timestamp()) END
            WHERE country_code = 'HK' AND code IN ('NKT', 'KI')`,
        );
        const located = (asnId: string, cidr: string, withZipcode: boolean) =>
          admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active,
                                   country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1, $2, $3::cidr, true, 'HK', 'NKT', $4, $5)`,
            [u, asnId, cidr, city, withZipcode ? zipcode : null],
          );
        await located(asn.id, "198.18.30.0/24", true);
        await located(asn.id, "198.18.31.0/24", false);
        await located(other.id, "198.18.40.0/24", true);
        // Published while NKT was retired: the region is empty, the city and
        // zipcode print.
        await seedPublish(
          u,
          asn.id,
          1,
          1,
          "198.18.30.0/24,HK,,Ha Kwai Chung,999077\r\n198.18.31.0/24,HK,,Ha Kwai Chung,\r\n",
        );
        await seedPublish(
          u,
          other.id,
          1,
          1,
          "198.18.40.0/24,HK,,Ha Kwai Chung,999077\r\n",
        );
        assert.equal((await diff.get(token, asn.id)).totalAdded, 0);
        assert.equal((await diff.get(token, other.id)).totalAdded, 0);

        assert.deepEqual(
          await new PostgresPrefixes(store).replaceRetiredSubdivision(
            token,
            asn.id,
            { countryCode: "HK", from: "NKT", to: "KI" },
          ),
          {
            moved: 3,
            kept: 0,
            cities: 1,
            zipcodes: 1,
            elsewhere: 1,
            elsewhereRecords: 1,
            merged: [],
          },
        );
        const view = await diff.get(token, asn.id);
        assert.deepEqual(view.removals, [
          "198.18.30.0/24,HK,,Ha Kwai Chung,999077",
          "198.18.31.0/24,HK,,Ha Kwai Chung,",
        ]);
        assert.deepEqual(view.additions, [
          "198.18.30.0/24,HK,HK-KI,Ha Kwai Chung,999077",
          "198.18.31.0/24,HK,HK-KI,Ha Kwai Chung,",
        ]);
        // The other record has a pending change too.
        const elsewhere = await diff.get(token, other.id);
        assert.deepEqual(elsewhere.removals, [
          "198.18.40.0/24,HK,,Ha Kwai Chung,999077",
        ]);
        assert.deepEqual(elsewhere.additions, [
          "198.18.40.0/24,HK,HK-KI,Ha Kwai Chung,999077",
        ]);
      },
    );
  } finally {
    await rm(storage, { recursive: true, force: true });
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    await pool?.end();
    admin.release();
    await root.end();
  }
});
