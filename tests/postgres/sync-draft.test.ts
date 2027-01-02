import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresDraftMark } from "../../src/infra/db/draft-mark";
import { PostgresFeedHistory } from "../../src/infra/db/feed-history";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresOverview } from "../../src/infra/db/overview";
import { PostgresPendingDiff } from "../../src/infra/db/pending-diff";
import {
  OverviewFailureTracker,
  PostgresPrefixOverviews,
  RecordingPrefixLookup,
  refreshPrefixOverviews,
} from "../../src/infra/db/prefix-overviews";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresTaskLimiter } from "../../src/infra/db/rate-limit";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { parseListQuery } from "../../src/modules/catalog/domain/prefix";
import { parseAnnouncedPrefixes } from "../../src/modules/catalog/domain/prefix-sync";
import type { AnnouncedPrefixes } from "../../src/modules/catalog/ports/prefix-sync";
import {
  LegacyFeedGenerator,
  maxFeedLines,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import { UpstreamUnavailable } from "../../src/modules/publication/domain/job";
import type {
  PrefixLookup,
  PrefixOverview,
} from "../../src/modules/publication/ports/generator";
import type { FeedVersionWriter } from "../../src/modules/publication/ports/store";
import { prefixSyncHandlers } from "../../src/server/catalog/prefix-sync-http";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const ourAs = 64500;
const otherAs = "64999";

/*
 * Ticket 26: after a sync a record is a draft exactly when publishing it again
 * would change a line of its public file. Everything here is the real thing but the
 * registry: the sync's HTTP handler and store, the publish worker's path, the
 * overview's mark and the Pending diff card. The first fifteen tests are the rows of
 * the ticket's table, in its order, and each ends with a real publish that has to
 * bring exactly the lines the table gives.
 */

/** What a sync and a publish ask the registry. */
class FakeRegistry implements AnnouncedPrefixes, PrefixLookup {
  /** What our AS announces, and when each prefix was last seen. */
  readonly announced = new Map<string, Date>();
  /** A prefix another AS announces, by the one of ours it lies in. */
  readonly elsewhere = new Map<string, string>();
  /** Every prefix asked about, in order. */
  asked: string[] = [];
  /** Runs before a question is answered; throwing leaves it without an answer. */
  before: (prefix: string) => void | Promise<void> = () => {};
  private sightings = 0;

  reset() {
    this.announced.clear();
    this.elsewhere.clear();
    this.asked = [];
    this.before = () => {};
  }

  /** From now on just these are announced, each seen later than ever before. */
  announces(...cidrs: string[]) {
    this.sightings += 1;
    const seen = new Date(Date.now() - 40 * 3_600_000 + this.sightings * 1_000);
    this.announced.clear();
    for (const cidr of cidrs) this.announced.set(cidr, seen);
  }

  async list(_asNumber: number, now: Date) {
    const prefixes = [...this.announced].map(([prefix, seen]) => ({
      prefix,
      timelines: [
        { starttime: "2026-01-01T00:00:00", endtime: seen.toISOString() },
      ],
    }));
    return parseAnnouncedPrefixes({ data: { prefixes } }, now);
  }

  async overview(prefix: string, signal: AbortSignal): Promise<PrefixOverview> {
    this.asked.push(prefix);
    await this.before(prefix);
    signal.throwIfAborted();
    return {
      relatedPrefixes: [...this.elsewhere]
        .filter(([, ours]) => ours === prefix)
        .map(([related]) => related),
      originAsn: this.elsewhere.has(prefix) ? otherAs : String(ourAs),
    };
  }
}

type Country = "HK" | "SG";
type Owned = { token: string; asnId: string; publicId: string };
type SyncAnswer = {
  added: number;
  refreshed: number;
  deactivated: number;
  unchanged: number;
  draft?: boolean;
};

const line = (cidr: string, country: Country) => `${cidr},${country},,,`;

test("PostgreSQL draft mark after a sync", { timeout: 600_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-sync-draft-"));
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "sync_draft_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));
    await admin.query(
      "INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('SG','Singapore')",
    );

    const store = new PostgresIdentityStore(pool);
    const { user, record, full } = catalogRows(admin, store);
    const registry = new FakeRegistry();
    const files = new FileFeedStore(storage);
    const source = new PostgresFeedSource(pool);
    const overviewFailures = new OverviewFailureTracker();
    const overviews = new PostgresPrefixOverviews(pool, overviewFailures);
    const lookup = new RecordingPrefixLookup(registry, overviews);
    const jobs = new PostgresFeedJobs(store);
    const queue = new PostgresFeedQueue(pool);
    const history = new PostgresFeedHistory(store);
    const prefixes = new PostgresPrefixes(store);
    const overview = new PostgresOverview(store);
    const diff = new PostgresPendingDiff(store, pool, files);
    const publicSite = publicationHandlers(() => ({
      feeds: new PostgresPublication(pool!),
      files,
    }));

    // The mark takes a connection of its own to write, once its comparison is made.
    // `beforeWrite` runs at that moment, so a test can act between the two.
    let beforeWrite: (() => Promise<void>) | null = null;
    const mark = new PostgresDraftMark(
      {
        query: pool.query.bind(pool),
        connect: async () => {
          await beforeWrite?.();
          return pool!.connect();
        },
      } as unknown as Pool,
      files,
    );
    let budget = () => AbortSignal.timeout(20_000);
    const sync = new PostgresPrefixSync(store, registry, pool);
    // Put together as `prefixSyncDependencies()` in src/server/identity/runtime.ts
    // does it.
    const handlers = prefixSyncHandlers(() => ({
      sync,
      origin,
      limiter: { admit: async () => 0, charge: async () => {} },
      settleDraft: async (asnId: string) => {
        await refreshPrefixOverviews(
          source,
          lookup,
          overviews,
          asnId,
          budget(),
        );
        return mark.settle(asnId);
      },
    }));

    /** A new account with one empty record. */
    const newRecord = async (): Promise<Owned> => {
      const owner = await user();
      const { id, publicId } = await record(owner, ourAs);
      return { token: await full(owner), asnId: id, publicId };
    };

    /** The CSV the public link serves, line by line; `null` while it answers 404. */
    const served = async (r: Owned): Promise<string[] | null> => {
      const response = await publicSite.read(r.publicId);
      if (response.status === 404) return null;
      assert.equal(response.status, 200);
      return (await response.text()).split("\r\n").filter(Boolean);
    };

    /** Everything a sync may never move: the public link, its files, the versions. */
    const publicSide = async (r: Owned) => ({
      pointer: (
        await admin.query(
          "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
          [r.asnId],
        )
      ).rows,
      versions: await history.list(r.token, r.asnId),
      files: (await files.listFeedVersions()).map(({ id }) => id).sort(),
    });

    /** Sync on the overview and Refresh from registry are both this one request. */
    const request = async (r: Owned): Promise<SyncAnswer> => {
      const response = await handlers.create(
        new Request(`${origin}/api/manage/asns/${r.asnId}/prefix-sync`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: `geofeed_pg_session=${r.token}`,
          },
          body: "{}",
        }),
        r.asnId,
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as { data: { sync: SyncAnswer } };
      return body.data.sync;
    };

    /** Presses it, and sees that the public side stayed as it was. */
    const press = async (r: Owned): Promise<SyncAnswer> => {
      const before = await publicSide(r);
      const answer = await request(r);
      assert.deepEqual(await publicSide(r), before);
      return answer;
    };

    const locate = async (r: Owned, cidr: string, country: Country) => {
      const id = (
        await admin.query(
          "SELECT id FROM prefixes WHERE user_asn_id = $1 AND canonical_cidr = $2::cidr",
          [r.asnId, cidr],
        )
      ).rows[0].id as string;
      await prefixes.setLocation(r.token, r.asnId, id, {
        countryCode: country,
      });
    };

    /** Presses Publish and lets the worker run it. */
    const publish = async (r: Owned, disk: FeedVersionWriter = files) => {
      await jobs.enqueue(r.token, r.asnId, randomUUID());
      return runOneFeedJob({
        queue,
        source,
        generator: new LegacyFeedGenerator(),
        lookup,
        files: disk,
      });
    };

    const published = async (r: Owned) =>
      assert.equal((await publish(r)).state, "succeeded");

    /**
     * A record as its owner makes one: a first sync, then a location for each prefix
     * that has one here. The registry starts from nothing.
     */
    const recordWith = async (
      locations: Record<string, Country | null>,
    ): Promise<Owned> => {
      registry.reset();
      overviewFailures.clear();
      beforeWrite = null;
      await admin.query("DELETE FROM prefix_overviews");
      const r = await newRecord();
      registry.announces(...Object.keys(locations));
      await press(r);
      for (const [cidr, country] of Object.entries(locations))
        if (country) await locate(r, cidr, country);
      return r;
    };

    const publishedWith = async (
      locations: Record<string, Country | null>,
    ): Promise<Owned> => {
      const r = await recordWith(locations);
      await published(r);
      return r;
    };

    const onOverview = async (r: Owned) =>
      (await overview.list(r.token)).asns[0];

    /** The record page's list. */
    const listed = async (r: Owned) =>
      (await prefixes.list(r.token, r.asnId, parseListQuery(new URL(origin))))
        .prefixes;

    /** The lines the Pending diff card adds and takes away. */
    const card = async (r: Owned) => {
      const view = await diff.get(r.token, r.asnId);
      assert.equal(view.totalAdded, view.additions.length);
      assert.equal(view.totalRemoved, view.removals.length);
      return { adds: view.additions, removes: view.removals };
    };

    /** The mark on every page and the card say these lines wait, or that none do. */
    const waits = async (
      r: Owned,
      adds: string[] = [],
      removes: string[] = [],
    ) => {
      assert.equal(
        (await onOverview(r)).pending,
        adds.length + removes.length > 0,
        "the overview's mark",
      );
      assert.deepEqual(await card(r), { adds, removes });
    };

    /**
     * One row of the table: after this sync the mark, the card and the answer say
     * that these lines wait, or that nothing does, and a real publish then brings
     * just these lines.
     */
    const row = async (
      r: Owned,
      answer: SyncAnswer,
      counts: Partial<SyncAnswer>,
      adds: string[] = [],
      removes: string[] = [],
    ) => {
      await waits(r, adds, removes);
      assert.deepEqual(answer, {
        added: 0,
        refreshed: 0,
        deactivated: 0,
        unchanged: 0,
        ...counts,
        draft: adds.length + removes.length > 0,
      });
      const before = (await served(r)) ?? [];
      const outcome = await publish(r);
      const after = (await served(r)) ?? [];
      if (before.length + adds.length === removes.length) {
        // Not one line is left. The generator refuses to write an empty file, so
        // this draft waits until a prefix has a location again.
        assert.deepEqual(outcome, {
          state: "failed",
          failureCode: "generation_failed",
        });
        assert.deepEqual(after, before);
        return;
      }
      assert.equal(outcome.state, "succeeded");
      assert.deepEqual(
        after.filter((text) => !before.includes(text)),
        adds,
      );
      assert.deepEqual(
        before.filter((text) => !after.includes(text)),
        removes,
      );
      await waits(r);
    };

    await t.test("1. the same prefixes, only seen more recently", async () => {
      const r = await publishedWith({
        "192.0.2.0/24": "HK",
        "198.51.100.0/24": "SG",
      });
      const versions = await history.list(r.token, r.asnId);
      registry.announces("192.0.2.0/24", "198.51.100.0/24");
      const answer = await press(r);
      const after = await onOverview(r);
      assert.equal(after.pending, false);
      assert.equal(after.version, 1);
      assert.deepEqual(await history.list(r.token, r.asnId), versions);
      // What the sync did bring is there to see: the record page's Last seen.
      assert.deepEqual(
        (await listed(r)).map((prefix) => prefix.lastSeenAt),
        [...registry.announced.values()],
      );
      await row(r, answer, { refreshed: 2 });
    });

    await t.test("2. a new prefix without a location", async () => {
      const r = await publishedWith({ "192.0.2.0/24": "HK" });
      registry.announces("192.0.2.0/24", "198.51.100.0/24");
      const answer = await press(r);
      // It is in the list, and the overview says that it has no location.
      assert.deepEqual(
        (await listed(r)).map((prefix) => prefix.cidr),
        ["192.0.2.0/24", "198.51.100.0/24"],
      );
      assert.equal((await onOverview(r)).unlocated, 1);
      await row(r, answer, { added: 1, refreshed: 1 });
    });

    await t.test("3. a prefix that never had a location is gone", async () => {
      const r = await publishedWith({
        "192.0.2.0/24": "HK",
        "198.51.100.0/24": null,
      });
      registry.announces("192.0.2.0/24");
      await row(r, await press(r), { refreshed: 1, deactivated: 1 });
    });

    await t.test(
      "4. a /24 in our own /23, at the same location, is gone",
      async () => {
        const r = await publishedWith({
          "198.51.100.0/23": "HK",
          "198.51.101.0/24": "HK",
        });
        const before = await served(r);
        registry.announces("198.51.100.0/23");
        await row(r, await press(r), { refreshed: 1, deactivated: 1 });
        // Only the order was another one: this row is about just that.
        const after = await served(r);
        assert.notDeepEqual(after, before);
        assert.deepEqual(after?.toSorted(), before?.toSorted());
      },
    );

    await t.test(
      "5. a /24 in our own /23, at another location, is gone",
      async () => {
        const r = await publishedWith({
          "198.51.100.0/23": "HK",
          "198.51.101.0/24": "SG",
        });
        registry.announces("198.51.100.0/23");
        await row(
          r,
          await press(r),
          { refreshed: 1, deactivated: 1 },
          [line("198.51.101.0/24", "HK")],
          [line("198.51.101.0/24", "SG")],
        );
      },
    );

    await t.test(
      "6. a /48 in our own IPv6 /32, at the same location, is gone",
      async () => {
        const r = await publishedWith({
          "2001:db8::/32": "HK",
          "2001:db8:1::/48": "HK",
        });
        registry.announces("2001:db8::/32");
        await row(
          r,
          await press(r),
          { refreshed: 1, deactivated: 1 },
          [],
          [line("2001:db8:1::/48", "HK")],
        );
      },
    );

    await t.test("7. a published prefix with a location is gone", async () => {
      const r = await publishedWith({
        "192.0.2.0/24": "HK",
        "198.51.100.0/24": "SG",
      });
      registry.announces("192.0.2.0/24");
      await row(
        r,
        await press(r),
        { refreshed: 1, deactivated: 1 },
        [],
        [line("198.51.100.0/24", "SG")],
      );
    });

    await t.test(
      "8. it is back with the next sync, and nothing was published meanwhile",
      async () => {
        const r = await publishedWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": "SG",
        });
        const versions = await history.list(r.token, r.asnId);
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, true);
        await waits(r, [], [line("198.51.100.0/24", "SG")]);
        registry.announces("192.0.2.0/24", "198.51.100.0/24");
        const answer = await press(r);
        assert.deepEqual(await history.list(r.token, r.asnId), versions);
        await row(r, answer, { refreshed: 2 });
      },
    );

    await t.test(
      "9. the only prefix with a location is gone, so not one line is left",
      async () => {
        const r = await publishedWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": null,
        });
        registry.announces("198.51.100.0/24");
        await row(
          r,
          await press(r),
          { refreshed: 1, deactivated: 1 },
          [],
          [line("192.0.2.0/24", "HK")],
        );
      },
    );

    await t.test(
      "10. a prefix that was gone at the publish is back, and had a location",
      async () => {
        const r = await publishedWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": "SG",
        });
        registry.announces("192.0.2.0/24");
        await press(r);
        await published(r);
        await waits(r);
        registry.announces("192.0.2.0/24", "198.51.100.0/24");
        await row(r, await press(r), { refreshed: 2 }, [
          line("198.51.100.0/24", "SG"),
        ]);
      },
    );

    await t.test(
      "11. another network starts to announce a /24 of our /22, seen more recently",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        registry.announces("198.51.100.0/22");
        await row(
          r,
          await press(r),
          { refreshed: 1 },
          [],
          [line("198.51.101.0/24", "HK")],
        );
      },
    );

    await t.test(
      "12. the same, with nothing of ours seen more recently",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        await row(
          r,
          await press(r),
          { unchanged: 1 },
          [],
          [line("198.51.101.0/24", "HK")],
        );
      },
    );

    await t.test(
      "13. that network stops, with nothing of ours seen more recently",
      async () => {
        const r = await recordWith({ "198.51.100.0/22": "HK" });
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        await published(r);
        assert.equal((await served(r))?.length, 3);
        registry.elsewhere.clear();
        await row(r, await press(r), { unchanged: 1 }, [
          line("198.51.101.0/24", "HK"),
        ]);
      },
    );

    await t.test(
      "14. the sync brings nothing, but an earlier version was restored",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        const [first] = await history.list(r.token, r.asnId);
        await locate(r, "192.0.2.0/24", "SG");
        await published(r);
        await history.restore(r.token, r.asnId, first.id);
        await row(
          r,
          await press(r),
          { unchanged: 1 },
          [line("192.0.2.0/24", "SG")],
          [line("192.0.2.0/24", "HK")],
        );
      },
    );

    await t.test(
      "15. only seen more recently, but the record was never published",
      async () => {
        const r = await recordWith({ "192.0.2.0/24": "HK" });
        registry.announces("192.0.2.0/24");
        const answer = await press(r);
        assert.equal((await diff.get(r.token, r.asnId)).firstPublish, true);
        await row(r, answer, { refreshed: 1 }, [line("192.0.2.0/24", "HK")]);
      },
    );

    await t.test(
      "an answer another record's sync or a failed publish got first still counts",
      async () => {
        for (const first of ["another record's sync", "a failed publish"]) {
          const r = await publishedWith({ "198.51.100.0/22": "HK" });
          registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
          if (first === "a failed publish") {
            // It has asked everything when the disk gives out.
            const full: FeedVersionWriter = {
              writeFeedVersion: async () => {
                throw new Error("No space left on device");
              },
              discardFeedVersion: async () => {},
            };
            assert.deepEqual(await publish(r, full), {
              state: "failed",
              failureCode: "generation_failed",
            });
          } else {
            const other = await newRecord();
            await press(other);
            await locate(other, "198.51.100.0/22", "SG");
            await press(other);
          }
          assert.deepEqual(
            (
              await admin.query(
                "SELECT origin_asn FROM prefix_overviews WHERE prefix = '198.51.101.0/24'",
              )
            ).rows,
            [{ origin_asn: otherAs }],
            first,
          );
          // Nobody told this record so far. Its own sync gets no answer at all, so
          // it goes by the stored ones.
          await waits(r);
          registry.asked = [];
          registry.before = () => {
            throw new UpstreamUnavailable();
          };
          assert.equal((await press(r)).draft, true, first);
          assert.ok(registry.asked.includes("198.51.101.0/24"), first);
          await waits(r, [], [line("198.51.101.0/24", "HK")]);
        }
      },
    );

    await t.test(
      "a record too big for one sync's questions is asked about in full by a few",
      async () => {
        // Published wide prefixes first to last, so the last /23 has the newest
        // answer. Own /24s are skipped under ticket 28 (A3), so this uses wide
        // /23 prefixes to exercise multi-round pagination across budgets.
        const cidrs = Array.from(
          { length: 200 },
          (_, index) => `10.${index >> 7}.${(index & 127) * 2}.0/23`,
        );
        const last = "198.19.0.0/23";
        const r = await recordWith({ [last]: "HK" });
        registry.announces(...cidrs, last);
        await press(r);
        await admin.query(
          "UPDATE prefixes SET country_code = 'HK' WHERE user_asn_id = $1",
          [r.asnId],
        );
        await admin.query("DELETE FROM prefix_overviews");
        await published(r);

        registry.elsewhere.set("198.19.1.0/24", last);
        const marks: Array<boolean | undefined> = [];
        const asked = new Set<string>();
        // Time for about eighty of the 201 wide questions each. Those still waiting
        // for an answer when it runs out get none.
        for (let round = 0; round < 3; round++) {
          const time = new AbortController();
          budget = () => time.signal;
          registry.asked = [];
          registry.before = () => {
            if (registry.asked.length >= 80) time.abort();
          };
          marks.push((await press(r)).draft);
          registry.asked.forEach((prefix) => asked.add(prefix));
        }
        budget = () => AbortSignal.timeout(20_000);
        assert.deepEqual(marks, [false, false, true]);
        assert.equal(asked.size, 202);
        await waits(r, [], [line("198.19.1.0/24", "HK")]);
      },
    );

    await t.test(
      "a draft that would publish nothing new goes with one sync, whatever left it",
      async () => {
        // A location moved and moved back.
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        const versions = await history.list(r.token, r.asnId);
        await locate(r, "192.0.2.0/24", "SG");
        await locate(r, "192.0.2.0/24", "HK");
        assert.equal((await onOverview(r)).pending, true);
        assert.equal((await press(r)).draft, false);
        await waits(r);

        // What a sync left behind before this rule: moved counters, nothing else.
        await admin.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [r.asnId],
        );
        assert.equal((await onOverview(r)).pending, true);
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, false);
        await waits(r);
        assert.deepEqual(await history.list(r.token, r.asnId), versions);
      },
    );

    await t.test(
      "an imported record stays a draft until it was published here",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        const [imported] = await history.list(r.token, r.asnId);
        // As the import leaves it: a version nobody built from these rows.
        await admin.query(
          "UPDATE feed_versions SET input_revision = NULL WHERE id = $1",
          [imported.id],
        );
        const counters = async () =>
          (
            await admin.query(
              `SELECT a.revision, a.input_revision, v.input_revision AS version
                 FROM user_asns a JOIN feed_versions v ON v.id = $2
                WHERE a.id = $1`,
              [r.asnId, imported.id],
            )
          ).rows[0];
        const before = await counters();
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, true);
        assert.equal((await onOverview(r)).pending, true);
        assert.deepEqual(await counters(), before);

        // Published here once, it is a record like any other, even while its link
        // serves the imported version again.
        await locate(r, "192.0.2.0/24", "SG");
        await published(r);
        await history.restore(r.token, r.asnId, imported.id);
        assert.equal((await press(r)).draft, true);
        await locate(r, "192.0.2.0/24", "HK");
        assert.equal((await press(r)).draft, false);
        await waits(r);
      },
    );

    await t.test(
      "what already waited still waits after any number of syncs",
      async () => {
        const hk = line("192.0.2.0/24", "HK");
        const sg = line("192.0.2.0/24", "SG");
        const drafts: Array<{
          what: string;
          make: () => Promise<Owned>;
          adds: string[];
          removes: string[];
        }> = [
          {
            what: "a location was changed",
            make: async () => {
              const r = await publishedWith({ "192.0.2.0/24": "HK" });
              await locate(r, "192.0.2.0/24", "SG");
              return r;
            },
            adds: [sg],
            removes: [hk],
          },
          {
            what: "an earlier sync found a prefix gone",
            make: async () => {
              const r = await publishedWith({
                "192.0.2.0/24": "HK",
                "198.51.100.0/24": "SG",
              });
              registry.announces("192.0.2.0/24");
              await press(r);
              return r;
            },
            adds: [],
            removes: [line("198.51.100.0/24", "SG")],
          },
          {
            what: "an earlier version was restored",
            make: async () => {
              const r = await publishedWith({ "192.0.2.0/24": "HK" });
              const [first] = await history.list(r.token, r.asnId);
              await locate(r, "192.0.2.0/24", "SG");
              await published(r);
              await history.restore(r.token, r.asnId, first.id);
              return r;
            },
            adds: [sg],
            removes: [hk],
          },
          {
            what: "it was never published",
            make: () => recordWith({ "192.0.2.0/24": "HK" }),
            adds: [hk],
            removes: [],
          },
        ];
        for (const { what, make, adds, removes } of drafts) {
          const r = await make();
          await waits(r, adds, removes);
          for (let again = 0; again < 3; again++) {
            registry.announces("192.0.2.0/24");
            const answer = await press(r);
            assert.equal(answer.refreshed, 1, what);
            assert.equal(answer.draft, true, what);
            await waits(r, adds, removes);
          }
        }
      },
    );

    await t.test(
      "a new record is a draft only once a prefix of it has a location",
      async () => {
        const r = await recordWith({ "192.0.2.0/24": null });
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, false);
        await waits(r);
        await locate(r, "192.0.2.0/24", "HK");
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, true);
        await waits(r, [line("192.0.2.0/24", "HK")]);
      },
    );

    await t.test(
      "what another tab does while a sync is at work is not lost",
      async () => {
        // Wide /23 so `when === "asks the registry"` triggers an overview lookup
        // (own /24s skip overview lookups under ticket 28 A3).
        const cidr = "192.0.2.0/23";
        const hk = [line("192.0.2.0/24", "HK"), line("192.0.3.0/24", "HK")];
        const sg = [line("192.0.2.0/24", "SG"), line("192.0.3.0/24", "SG")];
        for (const when of ["asks the registry", "has compared"])
          for (const restores of [false, true]) {
            const label = `${restores ? "a restore" : "an edit"} while it ${when}`;
            // Serves HK, and has an earlier version with SG to go back to.
            const r = await publishedWith({ [cidr]: "SG" });
            const [earlier] = await history.list(r.token, r.asnId);
            await locate(r, cidr, "HK");
            await published(r);
            let acted = 0;
            const act = async () => {
              if (++acted > 1) return;
              if (restores) await history.restore(r.token, r.asnId, earlier.id);
              else await locate(r, cidr, "SG");
            };
            if (when === "has compared") beforeWrite = act;
            else registry.before = act;
            registry.announces(cidr);
            assert.equal((await request(r)).draft, true, label);
            // The comparison it had made was of the record as it was before.
            assert.equal(acted, when === "has compared" ? 2 : 1, label);
            if (restores) await waits(r, hk, sg);
            else await waits(r, sg, hk);
          }
      },
    );

    await t.test(
      "a restore between two versions of the same revision is not lost either",
      async () => {
        // Published, and published again after another network took a /24: nothing
        // of the record itself moved in between.
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        const [earlier] = await history.list(r.token, r.asnId);
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        await published(r);
        assert.equal((await served(r))?.length, 3);
        assert.deepEqual(
          (
            await admin.query(
              "SELECT count(DISTINCT input_revision)::int AS revisions FROM feed_versions WHERE user_asn_id = $1",
              [r.asnId],
            )
          ).rows,
          [{ revisions: 1 }],
        );
        let compared = 0;
        beforeWrite = async () => {
          if (++compared === 1)
            await history.restore(r.token, r.asnId, earlier.id);
        };
        assert.equal((await request(r)).draft, true);
        assert.equal(compared, 2);
        await waits(r, [], [line("198.51.101.0/24", "HK")]);
      },
    );

    await t.test(
      "a restore that commits while the mark waits for the record's lock is not lost",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        const [first] = await history.list(r.token, r.asnId);
        await locate(r, "192.0.2.0/24", "SG");
        await published(r);
        // The restore holds the record's lock when the mark asks for it, and lets
        // go once the mark waits for it.
        const tab = await pool!.connect();
        const { pid } = (await tab.query("SELECT pg_backend_pid() AS pid"))
          .rows[0];
        let restored: Promise<void> | undefined;
        beforeWrite = async () => {
          if (restored) return;
          await tab.query("BEGIN");
          await tab.query("SELECT 1 FROM user_asns WHERE id = $1 FOR UPDATE", [
            r.asnId,
          ]);
          await tab.query(
            "UPDATE feed_pointers SET version_id = $2, updated_at = now() WHERE user_asn_id = $1",
            [r.asnId, first.id],
          );
          restored = (async () => {
            for (let attempt = 0; ; attempt += 1) {
              const { rows } = await admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
                [pid],
              );
              if (rows.length > 0) break;
              assert.ok(attempt < 500, "the mark never waited for the restore");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await tab.query("COMMIT");
          })();
        };
        try {
          assert.equal(await mark.settle(r.asnId), true);
          await restored;
        } finally {
          tab.release();
        }
        await waits(
          r,
          [line("192.0.2.0/24", "SG")],
          [line("192.0.2.0/24", "HK")],
        );
      },
    );

    await t.test(
      "a record published anew at every comparison logs retries_exhausted and is not reverted to a fake draft",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        // Each time, another tab gives it a new location and publishes that, so
        // the latest served version always matches the current annotations.
        let compared = 0;
        beforeWrite = async () => {
          compared += 1;
          await locate(r, "192.0.2.0/24", compared % 2 === 1 ? "SG" : "HK");
          await published(r);
        };
        const logged: string[] = [];
        const spy = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        try {
          assert.equal(await mark.settle(r.asnId), false);
          assert.equal(compared, 3);
        } finally {
          spy.mock.restore();
          beforeWrite = null;
        }
        assert.ok(
          logged.some((entry) =>
            /draft-mark.*compare_failed.*retries_exhausted/.test(entry),
          ),
          logged.join("\n"),
        );
        assert.equal((await onOverview(r)).pending, false);
        await waits(r);
      },
    );

    await t.test(
      "a publish that finds nothing to change while the sync compares is not undone",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        await locate(r, "198.51.100.0/22", "SG");
        await locate(r, "198.51.100.0/22", "HK");
        // An old answer says that a /24 is another network's. The sync gets no new
        // one, so it finds a line to take away; the publish asks and finds none.
        await overviews.save("198.51.100.0/22", {
          relatedPrefixes: ["198.51.101.0/24"],
          originAsn: String(ourAs),
        });
        await overviews.save("198.51.101.0/24", {
          relatedPrefixes: [],
          originAsn: otherAs,
        });
        registry.before = () => {
          throw new UpstreamUnavailable();
        };
        let compared = 0;
        beforeWrite = async () => {
          if (++compared > 1) return;
          registry.before = () => {};
          await published(r);
        };
        assert.equal((await press(r)).draft, false);
        assert.equal(compared, 2);
        await waits(r);
        assert.equal((await onOverview(r)).version, 1);
      },
    );

    await t.test(
      "a publish that runs while a located prefix goes or comes back ends stale",
      async () => {
        for (const publishedBefore of [true, false])
          for (const comesBack of [true, false]) {
            const label = `${publishedBefore ? "published" : "never published"}, ${comesBack ? "back" : "gone"}`;
            const r = await recordWith({
              "192.0.2.0/24": "HK",
              "198.51.100.0/24": "HK",
            });
            if (comesBack) {
              registry.announces("192.0.2.0/24");
              await press(r);
            }
            if (publishedBefore) await published(r);
            await locate(r, "192.0.2.0/24", "SG");
            const before = await publicSide(r);
            const wasServed = await served(r);

            // The publish has read its rows and asks the registry when the other
            // tab's sync comes.
            registry.before = async () => {
              registry.before = () => {};
              if (comesBack)
                registry.announces("192.0.2.0/24", "198.51.100.0/24");
              else registry.announces("192.0.2.0/24");
              assert.equal((await press(r)).draft, true, label);
            };
            assert.deepEqual(
              await publish(r),
              { state: "failed", failureCode: "stale" },
              label,
            );
            assert.deepEqual(await publicSide(r), before, label);
            assert.deepEqual(await served(r), wasServed, label);
            assert.equal((await onOverview(r)).pending, true, label);

            // Published again, the change of that sync is in it.
            await published(r);
            assert.deepEqual(
              await served(r),
              [
                line("192.0.2.0/24", "SG"),
                ...(comesBack ? [line("198.51.100.0/24", "HK")] : []),
              ],
              label,
            );
          }
      },
    );

    await t.test(
      "a publish that runs while prefixes are only seen again succeeds",
      async () => {
        for (const publishedBefore of [true, false]) {
          const r = await recordWith({ "192.0.2.0/24": "HK" });
          if (publishedBefore) await published(r);
          await locate(r, "192.0.2.0/24", "SG");
          registry.before = async () => {
            registry.before = () => {};
            registry.announces("192.0.2.0/24");
            // Still waiting at this moment: the publish has not finished.
            assert.deepEqual(await press(r), {
              added: 0,
              refreshed: 1,
              deactivated: 0,
              unchanged: 0,
              draft: true,
            });
          };
          await published(r);
          assert.deepEqual(await served(r), [line("192.0.2.0/24", "SG")]);
          assert.equal((await onOverview(r)).version, publishedBefore ? 2 : 1);
          await waits(r);
        }
      },
    );

    await t.test(
      "a served file that cannot be read makes a draft until it can",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        const [version] = await history.list(r.token, r.asnId);
        const bytes = await files.readFeedVersion(version.id);
        await files.discardFeedVersion(version.id);
        registry.announces("192.0.2.0/24");
        const logged: string[] = [];
        const error = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        const answer = await press(r);
        error.mock.restore();
        assert.equal(answer.refreshed, 1);
        assert.equal(answer.draft, true);
        assert.equal((await onOverview(r)).pending, true);
        assert.equal((await diff.get(r.token, r.asnId)).fileMissing, true);
        assert.equal(logged.length, 1);
        assert.match(logged[0], /compare_failed.*file_missing/);

        await files.writeFeedVersion(version.id, bytes!);
        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, false);
        await waits(r);
      },
    );

    await t.test(
      "a next file that cannot be worked out makes a draft until it can",
      async () => {
        const wide = ["20.0.0.0/8", "21.0.0.0/8", "22.0.0.0/8", "23.0.0.0/8"];
        assert.ok(wide.length * 2 ** 16 > maxFeedLines);
        const r = await recordWith({ "192.0.2.0/24": "HK" });
        registry.announces("192.0.2.0/24", ...wide);
        await press(r);
        for (const cidr of wide) await locate(r, cidr, "SG");
        registry.announces("192.0.2.0/24");
        await press(r);
        await published(r);
        await waits(r);

        registry.announces("192.0.2.0/24", ...wide);
        const logged: string[] = [];
        const error = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        const answer = await press(r);
        error.mock.restore();
        assert.equal(answer.refreshed, 5);
        assert.equal(answer.draft, true);
        assert.equal((await onOverview(r)).pending, true);
        // The log says that it failed and names no prefix.
        assert.equal(logged.length, 1);
        assert.match(logged[0], /draft-mark.*compare_failed/);
        assert.doesNotMatch(logged[0], /\d+\.\d+\.\d+\.\d+/);

        registry.announces("192.0.2.0/24");
        assert.equal((await press(r)).draft, false);
        await waits(r);
      },
    );

    await t.test(
      "a sync that ended before the comparison leaves a draft",
      async () => {
        const r = await publishedWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": "SG",
        });
        // The store's own half, as far as a site that restarts now has got.
        registry.announces("192.0.2.0/24");
        const stored = await sync.sync(r.token, r.asnId, new Date());
        assert.equal(stored.kind, "synced");
        await waits(r, [], [line("198.51.100.0/24", "SG")]);

        await published(r);
        registry.announces("192.0.2.0/24", "198.51.100.0/24");
        await sync.sync(r.token, r.asnId, new Date());
        await waits(r, [line("198.51.100.0/24", "SG")]);
      },
    );

    await t.test(
      "settling never throws: a fault of its own is a draft, and a deleted record too",
      async () => {
        const logged: string[] = [];
        const error = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        const broken = new PostgresDraftMark(
          {
            query: async () => {
              throw Object.assign(new Error("198.51.100.0/24 is broken"), {
                code: "57P01",
              });
            },
          } as unknown as Pool,
          files,
        );
        assert.equal(await broken.settle(randomUUID()), true);
        error.mock.restore();
        assert.equal(logged.length, 1);
        assert.match(logged[0], /draft-mark.*settle_failed.*57P01/);
        assert.doesNotMatch(logged[0], /198\.51/);

        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        beforeWrite = async () => {
          await admin.query(
            "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
            [r.asnId],
          );
        };
        assert.equal(await mark.settle(r.asnId), true);
        beforeWrite = null;
        assert.equal(await mark.settle(r.asnId), true);
      },
    );

    await t.test(
      "ticket 28 (A1/E2/E9): concurrent sync during overview refresh or draft settlement gets 409 without charging sync quota",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        const ownerId = (
          await admin.query("SELECT user_id FROM user_asns WHERE id = $1", [
            r.asnId,
          ])
        ).rows[0].user_id as string;
        const syncBucket = `sync:account:${createHash("sha256").update(ownerId).digest("hex")}`;
        const limiter = new PostgresTaskLimiter(pool!);
        const lockPool = createPostgresPool(
          readPostgresConfig(process.env, "test", { searchPath: name }),
          { max: 8 },
        );
        const countedSync = new PostgresPrefixSync(
          store,
          registry,
          pool!,
          lockPool,
        );
        const route = prefixSyncHandlers(() => ({
          sync: countedSync,
          origin,
          limiter,
          settleDraft: async (asnId: string) => {
            await refreshPrefixOverviews(
              source,
              lookup,
              overviews,
              asnId,
              budget(),
            );
            return mark.settle(asnId);
          },
        }));
        const post = () =>
          route.create(
            new Request(`${origin}/api/manage/asns/${r.asnId}/prefix-sync`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${r.token}`,
              },
              body: "{}",
            }),
            r.asnId,
          );
        try {
          for (const stage of ["refresh", "settle"] as const) {
            await admin.query("DELETE FROM identity_rate_counters");
            let entered!: () => void;
            const paused = new Promise<void>((resolve) => {
              entered = resolve;
            });
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            registry.before = () => {};
            beforeWrite = null;
            let pausedFirst = false;
            if (stage === "refresh") {
              registry.before = async () => {
                if (pausedFirst) return;
                pausedFirst = true;
                entered();
                await gate;
              };
            } else {
              beforeWrite = async () => {
                if (pausedFirst) return;
                pausedFirst = true;
                entered();
                await gate;
              };
            }
            const first = post();
            await paused;
            try {
              const second = await post();
              assert.equal(second.status, 409, stage);
              assert.equal(
                (await second.json()).code,
                "sync_in_progress",
                stage,
              );
              const charges = Number(
                (
                  await admin.query(
                    "SELECT attempts FROM identity_rate_counters WHERE bucket = $1",
                    [syncBucket],
                  )
                ).rows[0]?.attempts ?? 0,
              );
              assert.equal(charges, 1, stage);
            } finally {
              release();
            }
            assert.equal((await first).status, 200, stage);
          }
        } finally {
          registry.before = () => {};
          beforeWrite = null;
          await lockPool.end();
        }
      },
    );

    await t.test(
      "ticket 28 (A2/E1/E8/V7): prefix_overviews changes during comparison are detected and preserve real drafts",
      async () => {
        for (const startAsDraft of [true, false])
          for (const kind of ["new_child", "origin_flip"] as const) {
            const label = `${startAsDraft ? "draft" : "clean"}, ${kind}`;
            const r = await publishedWith({ "198.51.100.0/22": "HK" });
            if (kind === "origin_flip") {
              // Parent already lists the /24 with our own AS before the write.
              await overviews.save("198.51.100.0/22", {
                relatedPrefixes: ["198.51.101.0/24"],
                originAsn: String(ourAs),
              });
              await overviews.save("198.51.101.0/24", {
                relatedPrefixes: [],
                originAsn: String(ourAs),
              });
            }
            if (startAsDraft) {
              // Move location and move it back so old cache matches served bytes
              // while the record is currently marked as a draft.
              await locate(r, "198.51.100.0/22", "SG");
              await locate(r, "198.51.100.0/22", "HK");
              assert.equal((await onOverview(r)).pending, true, label);
            } else {
              assert.equal((await onOverview(r)).pending, false, label);
            }
            const versionRevBefore = (
              await admin.query(
                "SELECT input_revision FROM feed_versions WHERE user_asn_id = $1 ORDER BY version DESC LIMIT 1",
                [r.asnId],
              )
            ).rows[0].input_revision as number;
            // Sync's own overview refresh fails so it compares on the old cache,
            // and before write() locks the record another sync/publish writes
            // the new foreign /24 answer to prefix_overviews.
            registry.before = () => {
              throw new UpstreamUnavailable();
            };
            let injected = false;
            beforeWrite = async () => {
              if (injected) return;
              injected = true;
              if (kind === "new_child") {
                await overviews.save("198.51.100.0/22", {
                  relatedPrefixes: ["198.51.101.0/24"],
                  originAsn: String(ourAs),
                });
              }
              await overviews.save("198.51.101.0/24", {
                relatedPrefixes: [],
                originAsn: otherAs,
              });
            };
            try {
              const answer = await press(r);
              assert.equal(answer.draft, true, label);
              assert.equal((await onOverview(r)).pending, true, label);
              const versionRevAfter = (
                await admin.query(
                  "SELECT input_revision FROM feed_versions WHERE user_asn_id = $1 ORDER BY version DESC LIMIT 1",
                  [r.asnId],
                )
              ).rows[0].input_revision as number;
              assert.equal(versionRevAfter, versionRevBefore, label);
              await waits(r, [], [line("198.51.101.0/24", "HK")]);
            } finally {
              beforeWrite = null;
              registry.before = () => {};
            }
          }

        // Continuous overview cache churn through all 3 retries logs
        // retries_exhausted and conservatively marks as draft.
        const churn = await publishedWith({ "198.51.100.0/22": "HK" });
        let flips = 0;
        beforeWrite = async () => {
          flips += 1;
          await overviews.save("198.51.100.0/22", {
            relatedPrefixes: flips % 2 === 1 ? ["198.51.101.0/24"] : [],
            originAsn: String(ourAs),
          });
          await overviews.save("198.51.101.0/24", {
            relatedPrefixes: [],
            originAsn: flips % 2 === 1 ? otherAs : String(ourAs),
          });
        };
        const logged: string[] = [];
        const spy = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        try {
          assert.equal(await mark.settle(churn.asnId), true);
          assert.equal(flips, 3);
          assert.equal((await onOverview(churn)).pending, true);
          assert.ok(
            logged.some((entry) =>
              /draft-mark.*compare_failed.*retries_exhausted/.test(entry),
            ),
            logged.join("\n"),
          );
          for (const entry of logged)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
        } finally {
          spy.mock.restore();
          beforeWrite = null;
        }
      },
    );

    await t.test(
      "ticket 28 (A3): many own /24s never starve a wide prefix's foreign /24 detection",
      async () => {
        const own24s = Array.from(
          { length: 80 },
          (_, index) => `198.18.${index}.0/24`,
        );
        const wide = "198.19.0.0/22";
        const ownChild = "198.19.2.0/24";
        const foreign = "198.19.1.0/24";
        const r = await recordWith({ [wide]: "HK", [ownChild]: "SG" });
        registry.announces(...own24s, wide, ownChild);
        await press(r);
        await admin.query(
          "UPDATE prefixes SET country_code = 'HK' WHERE user_asn_id = $1 AND country_code IS NULL",
          [r.asnId],
        );
        await admin.query("DELETE FROM prefix_overviews");
        await published(r);

        registry.elsewhere.set(foreign, wide);
        registry.asked = [];
        const time = new AbortController();
        budget = () => time.signal;
        registry.before = () => {
          if (registry.asked.length >= 5) time.abort();
        };
        try {
          const answer = await press(r);
          assert.equal(answer.draft, true);
          assert.deepEqual(registry.asked.sort(), [wide, foreign].sort());
          await waits(r, [], [line(foreign, "HK")]);
        } finally {
          budget = () => AbortSignal.timeout(20_000);
          registry.before = () => {};
        }
      },
    );

    await t.test(
      "ticket 28 (A4): persistently timing-out wide prefixes do not starve healthy wide prefixes across syncs",
      async () => {
        const stuck = [
          "198.20.0.0/22",
          "198.20.4.0/22",
          "198.20.8.0/22",
          "198.20.12.0/22",
        ];
        const healthy = ["198.20.16.0/22", "198.20.20.0/22"];
        const r = await publishedWith(
          Object.fromEntries([...stuck, ...healthy].map((c) => [c, "HK"])),
        );
        // Simulate the 4 stuck prefixes never having succeeded while healthy
        // prefixes have cached answers from the earlier publish.
        await admin.query(
          "DELETE FROM prefix_overviews WHERE prefix = ANY($1::text[])",
          [stuck],
        );
        await admin.query(
          "UPDATE prefix_overviews SET fetched_at = now() - interval '5 minutes' WHERE prefix = ANY($1::text[])",
          [healthy],
        );
        registry.elsewhere.set("198.20.21.0/24", healthy[1]);
        const marks: Array<boolean | undefined> = [];
        try {
          for (let round = 0; round < 3; round += 1) {
            const time = new AbortController();
            budget = () => time.signal;
            let stuckInRound = 0;
            registry.before = (prefix) => {
              if (!stuck.includes(prefix)) return;
              stuckInRound += 1;
              if (stuckInRound >= 4) time.abort();
              throw new UpstreamUnavailable();
            };
            marks.push((await press(r)).draft);
          }
          assert.ok(
            marks.includes(true),
            `never discovered foreign /24 across 3 syncs: ${JSON.stringify(marks)}`,
          );
          await waits(r, [], [line("198.20.21.0/24", "HK")]);
        } finally {
          budget = () => AbortSignal.timeout(20_000);
          registry.before = () => {};
        }
      },
    );

    await t.test(
      "ticket 28 (A5): an unresolved related sub-prefix keeps or marks draft until its origin is fetched",
      async () => {
        for (const startAsDraft of [true, false]) {
          const label = startAsDraft ? "already draft" : "clean record";
          const r = await publishedWith({ "198.51.100.0/22": "HK" });
          if (startAsDraft) {
            await locate(r, "198.51.100.0/22", "SG");
            await locate(r, "198.51.100.0/22", "HK");
            assert.equal((await onOverview(r)).pending, true, label);
          }
          // Parent reports a related /24, but looking up that /24 fails so no
          // row exists for it in prefix_overviews.
          registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
          registry.before = (prefix) => {
            if (prefix === "198.51.101.0/24") throw new UpstreamUnavailable();
          };
          const logged: string[] = [];
          const spy = t.mock.method(console, "error", (text: string) => {
            logged.push(text);
          });
          try {
            const first = await press(r);
            assert.equal(first.draft, true, label);
            assert.equal((await onOverview(r)).pending, true, label);
            assert.ok(
              logged.some((entry) =>
                /draft-mark.*compare_failed.*unresolved_related_prefix/.test(
                  entry,
                ),
              ),
              `${label}: ${logged.join("\n")}`,
            );
            for (const entry of logged)
              assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);

            // Carry-over: on the next round the parent isn't even refreshed (or
            // fails), and the child still has no row -> still conservatively draft.
            registry.before = () => {
              throw new UpstreamUnavailable();
            };
            assert.equal((await press(r)).draft, true, `${label} carry-over`);
            assert.equal((await onOverview(r)).pending, true, `${label} carry-over`);

            // Once the child's origin is resolved as our own AS (no diff), the
            // draft clears cleanly.
            registry.before = () => {};
            await overviews.save("198.51.101.0/24", {
              relatedPrefixes: [],
              originAsn: String(ourAs),
            });
            registry.elsewhere.clear();
            assert.equal((await press(r)).draft, false, `${label} resolved`);
            await waits(r);
          } finally {
            spy.mock.restore();
            registry.before = () => {};
          }
        }
      },
    );

    await t.test(
      "ticket 28 (A6): retries exhausted logs compare_failed, spares freshly published clean records, and marks concurrent edits as draft",
      async () => {
        // Case 1: another tab continuously edits and publishes a new clean version.
        const fresh = await publishedWith({ "192.0.2.0/24": "HK" });
        let compared = 0;
        let revAfterLastPublish = 0;
        beforeWrite = async () => {
          compared += 1;
          await locate(fresh, "192.0.2.0/24", compared % 2 === 1 ? "SG" : "HK");
          await published(fresh);
          if (compared === 3) {
            revAfterLastPublish = Number(
              (
                await admin.query(
                  "SELECT revision FROM user_asns WHERE id = $1",
                  [fresh.asnId],
                )
              ).rows[0].revision,
            );
            // Enqueue a job against this latest clean revision to ensure
            // draft-mark does not bump revision and invalidate it.
            await jobs.enqueue(fresh.token, fresh.asnId, randomUUID());
          }
        };
        const loggedFresh: string[] = [];
        const spy1 = t.mock.method(console, "error", (text: string) => {
          loggedFresh.push(text);
        });
        try {
          assert.equal(await mark.settle(fresh.asnId), false);
          assert.equal(compared, 3);
          assert.equal((await onOverview(fresh)).pending, false);
          const revAfterSettle = Number(
            (
              await admin.query(
                "SELECT revision FROM user_asns WHERE id = $1",
                [fresh.asnId],
              )
            ).rows[0].revision,
          );
          assert.equal(revAfterSettle, revAfterLastPublish);
          assert.ok(
            loggedFresh.some((entry) =>
              /draft-mark.*compare_failed.*retries_exhausted/.test(entry),
            ),
            loggedFresh.join("\n"),
          );
          for (const entry of loggedFresh)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
          // The job queued against the freshly published revision still succeeds.
          const jobOutcome = await runOneFeedJob({
            queue,
            source,
            generator: new LegacyFeedGenerator(),
            lookup,
            files,
          });
          assert.equal(jobOutcome.state, "succeeded");
        } finally {
          spy1.mock.restore();
          beforeWrite = null;
        }

        // Case 2: another tab continuously edits without publishing -> stays draft.
        const editing = await publishedWith({ "192.0.2.0/24": "HK" });
        let edits = 0;
        beforeWrite = async () => {
          edits += 1;
          await locate(editing, "192.0.2.0/24", edits % 2 === 1 ? "SG" : "HK");
        };
        const loggedEdit: string[] = [];
        const spy2 = t.mock.method(console, "error", (text: string) => {
          loggedEdit.push(text);
        });
        try {
          assert.equal(await mark.settle(editing.asnId), true);
          assert.equal(edits, 3);
          assert.equal((await onOverview(editing)).pending, true);
          assert.ok(
            loggedEdit.some((entry) =>
              /draft-mark.*compare_failed.*retries_exhausted/.test(entry),
            ),
            loggedEdit.join("\n"),
          );
        } finally {
          spy2.mock.restore();
          beforeWrite = null;
        }

        // Case 3: draft record churns twice then completes via completeUnchanged
        // on the 3rd comparison without overview churn -> spares clean state.
        const unchanged = await publishedWith({ "192.0.2.0/24": "HK" });
        await locate(unchanged, "192.0.2.0/24", "SG");
        let step3 = 0;
        let revAfterUnchanged = 0;
        beforeWrite = async () => {
          step3 += 1;
          if (step3 < 3) {
            await locate(
              unchanged,
              "192.0.2.0/24",
              step3 === 1 ? "HK" : "SG",
            );
          } else {
            await locate(unchanged, "192.0.2.0/24", "HK");
            await published(unchanged); // completeUnchanged on v1
            revAfterUnchanged = Number(
              (
                await admin.query(
                  "SELECT revision FROM user_asns WHERE id = $1",
                  [unchanged.asnId],
                )
              ).rows[0].revision,
            );
          }
        };
        const loggedUnchanged: string[] = [];
        const spy3 = t.mock.method(console, "error", (text: string) => {
          loggedUnchanged.push(text);
        });
        try {
          assert.equal(await mark.settle(unchanged.asnId), false);
          assert.equal(step3, 3);
          assert.equal((await onOverview(unchanged)).pending, false);
          assert.equal((await onOverview(unchanged)).version, 1);
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT revision FROM user_asns WHERE id = $1",
                  [unchanged.asnId],
                )
              ).rows[0].revision,
            ),
            revAfterUnchanged,
          );
          assert.ok(
            loggedUnchanged.some((entry) =>
              /draft-mark.*compare_failed.*retries_exhausted/.test(entry),
            ),
            loggedUnchanged.join("\n"),
          );
        } finally {
          spy3.mock.restore();
          beforeWrite = null;
        }

        // Case 4: restoring an older version (version < latest_version) that
        // shares the same input_revision on comparison #3 is NOT a fresh publish.
        const restored = await publishedWith({ "198.51.100.0/22": "HK" });
        const [v1] = await history.list(restored.token, restored.asnId);
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        await published(restored); // v2 with same input_revision as v1
        const [v2] = await history.list(restored.token, restored.asnId);
        assert.equal(v2.version, 2);
        let toggles = 0;
        beforeWrite = async () => {
          toggles += 1;
          // Restore v1 -> v2 -> v1 on each comparison; v1 shares input_revision
          // with user_asns yet is not the latest version.
          await history.restore(
            restored.token,
            restored.asnId,
            toggles % 2 === 1 ? v1.id : v2.id,
          );
        };
        const spy4 = t.mock.method(console, "error", () => {});
        try {
          assert.equal(await mark.settle(restored.asnId), true);
          assert.equal(toggles, 3);
          assert.equal((await onOverview(restored)).pending, true);
        } finally {
          spy4.mock.restore();
          beforeWrite = null;
        }
      },
    );

    await t.test(
      "ticket 28 (A7): moderated record or disabled/soft-deleted owner is skipped safely without writing",
      async () => {
        for (const kind of [
          "moderation_block",
          "owner_disabled",
          "owner_deleted",
        ] as const) {
          for (const when of ["before_refresh", "before_write"] as const) {
            const label = `${kind} (${when})`;
            const r = await publishedWith({ "198.51.100.0/22": "HK" });
            const ownerId = (
              await admin.query("SELECT user_id FROM user_asns WHERE id = $1", [
                r.asnId,
              ])
            ).rows[0].user_id as string;
            // Make a real change that would normally force draft-mark to write.
            registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
            let expected:
              | { revision: number; input_revision: number; version_rev: number | null }
              | undefined;
            const snapshotCounters = async () =>
              (
                await admin.query(
                  `SELECT a.revision, a.input_revision,
                          v.input_revision AS version_rev
                     FROM user_asns a
                     JOIN feed_pointers fp ON fp.user_asn_id = a.id
                     JOIN feed_versions v ON v.id = fp.version_id
                    WHERE a.id = $1`,
                  [r.asnId],
                )
              ).rows[0] as {
                revision: number;
                input_revision: number;
                version_rev: number | null;
              };
            const applyAdminChange = async () => {
              if (expected) return;
              if (kind === "moderation_block") {
                await admin.query(
                  "UPDATE user_asns SET moderation_block = true, revision = revision + 1 WHERE id = $1",
                  [r.asnId],
                );
              } else if (kind === "owner_disabled") {
                await admin.query(
                  "UPDATE users SET status = 'disabled' WHERE id = $1",
                  [ownerId],
                );
              } else {
                await admin.query(
                  "UPDATE users SET deleted_at = now() WHERE id = $1",
                  [ownerId],
                );
              }
              expected = await snapshotCounters();
            };
            if (when === "before_refresh") registry.before = applyAdminChange;
            else beforeWrite = applyAdminChange;
            try {
              const response = await handlers.create(
                new Request(
                  `${origin}/api/manage/asns/${r.asnId}/prefix-sync`,
                  {
                    method: "POST",
                    headers: {
                      origin,
                      "content-type": "application/json",
                      cookie: `geofeed_pg_session=${r.token}`,
                    },
                    body: "{}",
                  },
                ),
                r.asnId,
              );
              assert.equal(response.status, 200, label);
              assert.ok(expected, label);
              assert.deepEqual(await snapshotCounters(), expected, label);
            } finally {
              registry.before = () => {};
              beforeWrite = null;
            }
          }
        }
      },
    );

    await t.test(
      "ticket 28 (A8): draft-mark gives up quickly on long row locks without starving the main pool",
      async () => {
        // 4 concurrent draft settlements against 4 row-locked records on a
        // 4-connection main pool must time out quickly (~500ms) so normal
        // queries on the same pool never time out at 5s.
        const records: Owned[] = [];
        for (let i = 0; i < 4; i += 1)
          records.push(await publishedWith({ "192.0.2.0/24": "HK" }));
        const mainPool = createPostgresPool(
          readPostgresConfig(process.env, "test", { searchPath: name }),
          { max: 4 },
        );
        const blocker = await root.connect();
        await blocker.query(`SET search_path TO ${quoteSchema(name!)}`);
        const logged: string[] = [];
        const spy = t.mock.method(console, "error", (text: string) => {
          logged.push(text);
        });
        try {
          await blocker.query("BEGIN");
          await blocker.query(
            "SELECT id FROM user_asns WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
            [records.map((item) => item.asnId)],
          );
          const boundedMark = new PostgresDraftMark(mainPool, files);
          const started = performance.now();
          const settles = Promise.all(
            records.map((item) => boundedMark.settle(item.asnId)),
          );
          // Normal page/session query runs concurrently on the same 4-conn pool.
          await new Promise((resolve) => setTimeout(resolve, 100));
          const queryStarted = performance.now();
          const normal = await mainPool.query("SELECT 1 AS ok");
          const queryMs = performance.now() - queryStarted;
          const results = await settles;
          const totalMs = performance.now() - started;

          assert.equal(normal.rows[0].ok, 1);
          assert.deepEqual(results, [true, true, true, true]);
          assert.ok(
            totalMs < 2_500,
            `4 locked settles took ${Math.round(totalMs)} ms (expected < 2500 ms)`,
          );
          assert.ok(
            queryMs < 2_500,
            `normal query waited ${Math.round(queryMs)} ms (expected < 2500 ms)`,
          );
          assert.ok(
            logged.some((entry) => /draft-mark.*settle_failed.*55P03/.test(entry)),
            logged.join("\n"),
          );
          for (const entry of logged)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
        } finally {
          spy.mock.restore();
          await blocker.query("ROLLBACK").catch(() => undefined);
          blocker.release();
          await mainPool.end();
        }
      },
    );

    await t.test(
      "ticket 28 (E3): a connection whose write and rollback both fail is destroyed rather than returned to the pool",
      async () => {
        const target = await publishedWith({ "192.0.2.0/24": "HK" });
        await locate(target, "192.0.2.0/24", "SG");
        await locate(target, "192.0.2.0/24", "HK");
        const releaseArgs: Array<boolean | Error | undefined> = [];
        const flakyPool = {
          query: pool!.query.bind(pool),
          connect: async () => {
            const client = (await pool!.connect()) as PoolClient;
            const originalQuery = client.query.bind(client);
            const originalRelease = client.release.bind(client);
            return Object.assign(Object.create(client), {
              query: (...args: unknown[]) => {
                const sql = typeof args[0] === "string" ? args[0] : "";
                if (sql.includes("UPDATE "))
                  return Promise.reject(new Error("write transport error"));
                if (sql === "ROLLBACK")
                  return Promise.reject(new Error("rollback transport error"));
                return (originalQuery as (...a: unknown[]) => unknown)(...args);
              },
              release: (err?: boolean | Error) => {
                releaseArgs.push(err);
                return originalRelease(err);
              },
            });
          },
        } as unknown as Pool;
        const spy = t.mock.method(console, "error", () => {});
        try {
          const flakyMark = new PostgresDraftMark(flakyPool, files);
          assert.equal(await flakyMark.settle(target.asnId), true);
          assert.equal(releaseArgs.length, 1);
          assert.equal(releaseArgs[0], true);
          // Subsequent real queries on the pool succeed normally.
          assert.equal(
            (await pool!.query("SELECT 1 AS ok")).rows[0].ok,
            1,
          );
        } finally {
          spy.mock.restore();
        }
      },
    );

    await t.test(
      "ticket 28 (A9): clearing a draft on sync allocates a unique input_revision without bumping revision",
      async () => {
        // v1 without foreign /24 (4 lines)
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        const [v1] = await history.list(r.token, r.asnId);
        // Foreign /24 appears -> sync marks draft -> publish v2 (3 lines)
        registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
        assert.equal((await press(r)).draft, true);
        await published(r);
        const [v2] = await history.list(r.token, r.asnId);
        assert.equal(v2.version, 2);

        // Restore v1 (now a draft against v1)
        await history.restore(r.token, r.asnId, v1.id);
        assert.equal((await onOverview(r)).pending, true);

        // Foreign /24 disappears -> enqueue an in-flight publish before sync
        // clears the draft so we also verify sync clearing does not bump revision.
        registry.elsewhere.clear();
        const revBeforeClear = Number(
          (
            await admin.query("SELECT revision FROM user_asns WHERE id = $1", [
              r.asnId,
            ])
          ).rows[0].revision,
        );
        await jobs.enqueue(r.token, r.asnId, randomUUID());
        assert.equal((await press(r)).draft, false);
        await waits(r);
        const revAfterClear = Number(
          (
            await admin.query("SELECT revision FROM user_asns WHERE id = $1", [
              r.asnId,
            ])
          ).rows[0].revision,
        );
        assert.equal(revAfterClear, revBeforeClear);
        // The job enqueued before sync cleared the draft still succeeds!
        assert.equal(
          (
            await runOneFeedJob({
              queue,
              source,
              generator: new LegacyFeedGenerator(),
              lookup,
              files,
            })
          ).state,
          "succeeded",
        );

        // Now restore v2 (3 lines): because clearing v1 gave v1 a unique
        // input_revision, v2 must show as a draft with the missing /24 listed.
        await history.restore(r.token, r.asnId, v2.id);
        assert.equal((await onOverview(r)).pending, true);
        await waits(r, [line("198.51.101.0/24", "HK")], []);
      },
    );

    await t.test(
      "ticket 28 (A13): calculation and missing-record failures log stable business error codes without prefixes or accounts",
      async () => {
        // 1. max_lines_exceeded (> 200,000 lines)
        const wide = ["20.0.0.0/8", "21.0.0.0/8", "22.0.0.0/8", "23.0.0.0/8"];
        const r1 = await publishedWith({ "192.0.2.0/24": "HK" });
        registry.announces("192.0.2.0/24", ...wide);
        await press(r1);
        for (const cidr of wide) await locate(r1, cidr, "SG");
        const logged1: string[] = [];
        const spy1 = t.mock.method(console, "error", (text: string) => {
          logged1.push(text);
        });
        try {
          assert.equal(await mark.settle(r1.asnId), true);
          assert.ok(
            logged1.some((entry) =>
              /draft-mark.*compare_failed.*"error":"max_lines_exceeded"/.test(
                entry,
              ),
            ),
            logged1.join("\n"),
          );
          for (const entry of logged1)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
        } finally {
          spy1.mock.restore();
        }

        // 2. prefix_too_broad (/7)
        const r2 = await publishedWith({ "192.0.2.0/24": "HK" });
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code)
           SELECT user_id, id, '20.0.0.0/7'::cidr, true, 'HK' FROM user_asns WHERE id = $1`,
          [r2.asnId],
        );
        const logged2: string[] = [];
        const spy2 = t.mock.method(console, "error", (text: string) => {
          logged2.push(text);
        });
        try {
          assert.equal(await mark.settle(r2.asnId), true);
          assert.ok(
            logged2.some((entry) =>
              /draft-mark.*compare_failed.*"error":"prefix_too_broad"/.test(
                entry,
              ),
            ),
            logged2.join("\n"),
          );
          for (const entry of logged2)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
        } finally {
          spy2.mock.restore();
        }

        // 3. record_not_found (soft-deleted right after readState, before nextFeedLines)
        const r3 = await publishedWith({ "192.0.2.0/24": "HK" });
        const deletingFiles = {
          readFeedVersion: async (versionId: string) => {
            await admin.query(
              "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
              [r3.asnId],
            );
            return files.readFeedVersion(versionId);
          },
        };
        const logged3: string[] = [];
        const spy3 = t.mock.method(console, "error", (text: string) => {
          logged3.push(text);
        });
        try {
          assert.equal(
            await new PostgresDraftMark(pool!, deletingFiles).settle(r3.asnId),
            true,
          );
          assert.ok(
            logged3.some((entry) =>
              /draft-mark.*compare_failed.*"error":"record_not_found"/.test(
                entry,
              ),
            ),
            logged3.join("\n"),
          );
          for (const entry of logged3)
            assert.doesNotMatch(entry, /\d+\.\d+\.\d+\.\d+/);
        } finally {
          spy3.mock.restore();
        }
      },
    );

    await t.test(
      "ticket 28 (V1): unlocated prefix deactivation and revival leave revision/input_revision unchanged and let an in-flight publish succeed",
      async () => {
        const r = await publishedWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": null,
        });
        for (const phase of ["deactivate", "revive"] as const) {
          await locate(r, "192.0.2.0/24", phase === "deactivate" ? "SG" : "HK");
          const countersBefore = (
            await admin.query(
              "SELECT revision, input_revision FROM user_asns WHERE id = $1",
              [r.asnId],
            )
          ).rows[0];
          registry.before = async () => {
            registry.before = () => {};
            if (phase === "deactivate") registry.announces("192.0.2.0/24");
            else registry.announces("192.0.2.0/24", "198.51.100.0/24");
            const answer = await press(r);
            assert.equal(
              phase === "deactivate" ? answer.deactivated : answer.refreshed,
              phase === "deactivate" ? 1 : 2,
              phase,
            );
            assert.deepEqual(
              (
                await admin.query(
                  "SELECT revision, input_revision FROM user_asns WHERE id = $1",
                  [r.asnId],
                )
              ).rows[0],
              countersBefore,
              phase,
            );
          };
          await published(r);
          await waits(r);
        }
      },
    );

    await t.test(
      "ticket 28 (V2): a clean record marked as draft by another network's /24 makes an in-flight publish end stale and keeps the draft",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        assert.equal((await onOverview(r)).pending, false);
        const before = await publicSide(r);
        const wasServed = await served(r);
        let synced = false;
        // Enqueue a publish while clean; once it reads rows and asks the
        // registry, another network announces a /24 and a sync marks draft.
        registry.before = async () => {
          if (synced) return;
          synced = true;
          registry.elsewhere.set("198.51.101.0/24", "198.51.100.0/22");
          registry.before = () => {};
          assert.equal((await press(r)).draft, true);
        };
        assert.deepEqual(await publish(r), {
          state: "failed",
          failureCode: "stale",
        });
        assert.deepEqual(await publicSide(r), before);
        assert.deepEqual(await served(r), wasServed);
        assert.equal((await onOverview(r)).pending, true);
        await waits(r, [], [line("198.51.101.0/24", "HK")]);
      },
    );

    await t.test(
      "ticket 28 (V3): an unpublished record whose located prefixes all go inactive is not a draft",
      async () => {
        const r = await recordWith({
          "192.0.2.0/24": "HK",
          "198.51.100.0/24": null,
        });
        assert.equal((await onOverview(r)).pending, true);
        registry.announces("198.51.100.0/24");
        const answer = await press(r);
        assert.equal(answer.deactivated, 1);
        assert.equal(answer.draft, false);
        assert.equal((await onOverview(r)).pending, false);
      },
    );

    await t.test(
      "ticket 28 (V6): zero-active sync through draft-settling handler skips refresh and draft mark, keeps revision, and confirms cleanly",
      async () => {
        const r = await publishedWith({ "198.51.100.0/22": "HK" });
        const countersBefore = (
          await admin.query(
            "SELECT revision, input_revision FROM user_asns WHERE id = $1",
            [r.asnId],
          )
        ).rows[0];
        registry.asked = [];
        let settledCalled = false;
        beforeWrite = async () => {
          settledCalled = true;
        };
        registry.announced.clear();
        try {
          const response = await handlers.create(
            new Request(`${origin}/api/manage/asns/${r.asnId}/prefix-sync`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${r.token}`,
              },
              body: "{}",
            }),
            r.asnId,
          );
          assert.equal(response.status, 200);
          const body = (await response.json()) as {
            data: {
              sync: {
                candidate?: {
                  id: string;
                  affected: number;
                  recordRevision: number;
                  inputDigest: string;
                };
                draft?: boolean;
              };
            };
          };
          assert.ok(body.data.sync.candidate);
          assert.equal(body.data.sync.draft, undefined);
          assert.deepEqual(registry.asked, []);
          assert.equal(settledCalled, false);
          assert.deepEqual(
            (
              await admin.query(
                "SELECT revision, input_revision FROM user_asns WHERE id = $1",
                [r.asnId],
              )
            ).rows[0],
            countersBefore,
          );

          // Confirm immediately: single-flight lock was already released.
          const candidate = body.data.sync.candidate!;
          const confirmed = await handlers.confirm(
            new Request(
              `${origin}/api/manage/asns/${r.asnId}/prefix-sync/candidates/${candidate.id}/confirm`,
              {
                method: "POST",
                headers: {
                  origin,
                  "content-type": "application/json",
                  cookie: `geofeed_pg_session=${r.token}`,
                },
                body: JSON.stringify({
                  recordRevision: candidate.recordRevision,
                  inputDigest: candidate.inputDigest,
                }),
              },
            ),
            r.asnId,
            candidate.id,
          );
          assert.equal(confirmed.status, 200);
          assert.equal(
            ((await confirmed.json()) as { data: { confirmed: { deactivated: number } } })
              .data.confirmed.deactivated,
            1,
          );
        } finally {
          beforeWrite = null;
        }
      },
    );
  } finally {
    if (name)
      await admin
        .query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`)
        .catch(() => undefined);
    admin.release();
    if (pool) await pool.end();
    await root.end();
    await rm(storage, { recursive: true, force: true });
  }
});
