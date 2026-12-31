import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Pool } from "pg";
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
  PostgresPrefixOverviews,
  RecordingPrefixLookup,
  refreshPrefixOverviews,
} from "../../src/infra/db/prefix-overviews";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPublication } from "../../src/infra/db/publication";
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
    const overviews = new PostgresPrefixOverviews(pool);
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
        // Published prefixes first to last, so the /23 has the newest answer.
        const cidrs = Array.from(
          { length: 200 },
          (_, index) => `198.18.${index}.0/24`,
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
        // Time for about eighty of the 201 questions each. Those still waiting for
        // an answer when it runs out get none.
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
        const hk = line("192.0.2.0/24", "HK");
        const sg = line("192.0.2.0/24", "SG");
        for (const when of ["asks the registry", "has compared"])
          for (const restores of [false, true]) {
            const label = `${restores ? "a restore" : "an edit"} while it ${when}`;
            // Serves HK, and has an earlier version with SG to go back to.
            const r = await publishedWith({ "192.0.2.0/24": "SG" });
            const [earlier] = await history.list(r.token, r.asnId);
            await locate(r, "192.0.2.0/24", "HK");
            await published(r);
            let acted = 0;
            const act = async () => {
              if (++acted > 1) return;
              if (restores) await history.restore(r.token, r.asnId, earlier.id);
              else await locate(r, "192.0.2.0/24", "SG");
            };
            if (when === "has compared") beforeWrite = act;
            else registry.before = act;
            registry.announces("192.0.2.0/24");
            assert.equal((await request(r)).draft, true, label);
            // The comparison it had made was of the record as it was before.
            assert.equal(acted, when === "has compared" ? 2 : 1, label);
            if (restores) await waits(r, [hk], [sg]);
            else await waits(r, [sg], [hk]);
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
      "a record that moves again at every comparison counts as changed",
      async () => {
        const r = await publishedWith({ "192.0.2.0/24": "HK" });
        // Each time, another tab gives it a new location and publishes that, so
        // there is never a draft and never the version that was compared.
        let compared = 0;
        beforeWrite = async () => {
          compared += 1;
          await locate(r, "192.0.2.0/24", compared % 2 === 1 ? "SG" : "HK");
          await published(r);
        };
        assert.equal(await mark.settle(r.asnId), true);
        assert.equal(compared, 3);
        beforeWrite = null;
        assert.equal((await onOverview(r)).pending, true);
        // One quiet sync later it is not one any more.
        assert.equal((await press(r)).draft, false);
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
