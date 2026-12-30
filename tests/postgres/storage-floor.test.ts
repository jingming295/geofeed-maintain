// The free-space floor of Publish (red-team E6-F5): a click that would start a
// new publish is refused while the disk that holds the feed files has less free
// space than its floor, by default the smaller of 2 GiB and a quarter of the
// disk. Every case clicks through the route itself, against the real store,
// limiter and worker. The disk is pretended by mocking the one `statfs` the
// check makes, but for the two cases that let the real one through. The answer
// and the log line are written out here, not imported: they are the contract.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { StatsFs } from "node:fs";
import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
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
import { PostgresTaskLimiter } from "../../src/infra/db/rate-limit";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { createFeedAnchorSigner } from "../../src/infra/security/anchor";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import { feedJobHandlers } from "../../src/server/catalog/feed-http";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const secret = "anchor-secret-for-tests-only-0123456789";
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const sentence =
  "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator.";

// Every size below is in MiB. One block is what the smallest step down is.
const GiB = 1024;
const block = 4096 / 1024 / 1024;

type Disk = Partial<StatsFs>;

/** What `statfs` answers for a disk of these sizes. */
function diskOf(total: number, free: number): Disk {
  const blocks = total / block;
  const available = free / block;
  return {
    bsize: 4096,
    frsize: 4096,
    blocks,
    // The part kept for root is free, but it is no space a publish may use.
    bfree: Math.min(blocks, available + blocks / 16),
    bavail: available,
  };
}

function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
const setFloor = (value: string | undefined) =>
  setEnv("FEED_STORAGE_MIN_FREE_MB", value);

test("the free-space floor of Publish", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const feeds = await mkdtemp(join(tmpdir(), "geofeed-storage-floor-"));
  const environment = ["FEED_STORAGE_DIR", "FEED_STORAGE_MIN_FREE_MB"].map(
    (name) => [name, process.env[name]] as const,
  );
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "storage_floor_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const { user, record, full } = catalogRows(admin, store);
    const anchors = createFeedAnchorSigner(secret);
    const files = new FileFeedStore(feeds);
    const publishes = feedJobHandlers(() => ({
      jobs: new PostgresFeedJobs(store),
      anchors,
      origin,
      limiter: new PostgresTaskLimiter(pool!),
    }));
    const links = publicationHandlers(() => ({
      feeds: new PostgresPublication(pool!),
      files,
    }));

    // The disk the check sees; `null` lets the real `statfs` through.
    const realStatfs = fs.statfs;
    let disk: Disk | null = null;
    const statfs = t.mock.method(
      fs,
      "statfs",
      async (path: string): Promise<Disk> => disk ?? realStatfs(path),
    );
    // Everything the process prints, so "one line" and "no line" are exact.
    const consoles = (["log", "info", "warn", "error"] as const).map((level) =>
      t.mock.method(console, level, () => undefined),
    );
    const printed = (): unknown[][] =>
      consoles.flatMap(({ mock }) => {
        const lines = mock.calls.map((call) => call.arguments as unknown[]);
        mock.resetCalls();
        return lines;
      });

    const owner = await user();
    const token = await full(owner);
    let nextNumber = 64512;
    /** A record nobody has published yet, so a click on it starts new work. */
    const asn = () => record(owner, nextNumber++);

    const click = async (
      asnId: string,
      {
        session = token,
        key = randomUUID(),
        anchor = anchors.issue(new Date()),
        body = JSON.stringify({ idempotencyKey: key, anchor }),
      }: {
        session?: string;
        key?: string;
        anchor?: string;
        body?: string;
      } = {},
    ): Promise<Response> => {
      const response = await publishes.create(
        new Request(`${origin}/api/manage/asns/${asnId}/feed-jobs`, {
          method: "POST",
          headers: {
            origin,
            cookie: `geofeed_pg_session=${session}`,
            "content-type": "application/json",
          },
          body,
        }),
        asnId,
      );
      noStore(response);
      return response;
    };
    /** The click was taken, and nothing was printed: the id of its job. */
    const accepted = async (response: Response): Promise<string> => {
      assert.equal(response.status, 202, await response.clone().text());
      assert.deepEqual(printed(), []);
      return (await response.json()).data.job.id as string;
    };
    /**
     * The click was refused for the disk: the whole answer, and the one line in
     * the log. Both are compared whole, so neither can name anything else.
     */
    const refused = async (
      response: Response,
      [freeMiB, floorMiB, totalMiB]: readonly [number, number, number],
    ): Promise<void> => {
      assert.equal(response.status, 503, await response.clone().text());
      assert.deepEqual(await response.json(), {
        code: "storage_low",
        message: sentence,
      });
      const lines = printed();
      assert.equal(lines.length, 1, JSON.stringify(lines));
      const [line, ...rest] = lines[0] as [string, ...unknown[]];
      assert.deepEqual(rest, []);
      const { at } = JSON.parse(line) as { at: string };
      assert.equal(new Date(at).toISOString(), at);
      assert.equal(
        line,
        JSON.stringify({
          at,
          scope: "feed-jobs",
          event: "storage_low",
          freeMiB,
          floorMiB,
          totalMiB,
          directory: feeds,
          setting: "FEED_STORAGE_MIN_FREE_MB",
        }),
      );
    };

    const jobCount = async (asnId: string) =>
      Number(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1",
            [asnId],
          )
        ).rows[0].n,
      );
    const publishBudget = `publish:account:${sha256(owner)}`;
    const requestBudget = `publish:requests:account:${sha256(owner)}`;
    const spent = async (bucket: string): Promise<number | null> => {
      const row = (
        await admin.query(
          "SELECT attempts FROM identity_rate_counters WHERE bucket=$1",
          [bucket],
        )
      ).rows[0];
      return row ? Number(row.attempts) : null;
    };
    const clearBudgets = () =>
      admin.query("DELETE FROM identity_rate_counters");
    // The worker takes whichever job has the most time left, so a case that
    // runs it first closes what the cases before it left waiting.
    const closeJobs = () =>
      admin.query(
        `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
           finished_at=clock_timestamp(), lease_until=NULL
         WHERE state IN ('queued','running')`,
      );
    const work = (into = files) =>
      runOneFeedJob({
        queue: new PostgresFeedQueue(pool!),
        source: new PostgresFeedSource(pool!),
        generator: new LegacyFeedGenerator(),
        lookup: {
          overview: async () => ({ relatedPrefixes: [], originAsn: null }),
        },
        files: into,
      });
    await admin.query(
      "INSERT INTO countries (code, name) VALUES ('US','United States')",
    );
    /** A record whose next publish has one line to print. */
    const annotated = async () => {
      const created = await asn();
      await admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
         VALUES ($1,$2,'203.0.113.0/24','US')`,
        [owner, created.id],
      );
      return created;
    };

    // Every case starts without the setting, whatever the one before it did.
    t.beforeEach(() => {
      process.env.FEED_STORAGE_DIR = feeds;
      setFloor(undefined);
      statfs.mock.resetCalls();
      printed();
    });

    await t.test(
      "a 1 GiB disk that is almost empty publishes without the setting",
      async () => {
        disk = diskOf(GiB, 1000);
        const { id, publicId } = await annotated();
        await accepted(await click(id));
        assert.equal((await work()).state, "succeeded");
        const link = await links.read(publicId);
        assert.equal(link.status, 200);
        assert.match(await link.text(), /^203\.0\.113\.0\/24,US,/);
      },
    );

    await t.test(
      "short of a quarter of the disk, a click is refused, logged once and leaves nothing",
      async () => {
        disk = diskOf(GiB, 255);
        await clearBudgets();
        const { id } = await asn();
        await refused(await click(id), [255, 256, 1024]);
        // One measurement, of the directory the log names.
        assert.deepEqual(
          statfs.mock.calls.map((call) => call.arguments),
          [[feeds]],
        );
        // The next press is one more line, not a silent repeat.
        await refused(await click(id), [255, 256, 1024]);
        assert.equal(await jobCount(id), 0);
        assert.equal(await spent(publishBudget), null);
        // Like every click, both count as requests.
        assert.equal(await spent(requestBudget), 2);

        // The disk is asked before the budget: an account that has spent its
        // own is told of the disk, and is still charged nothing.
        await admin.query(
          `INSERT INTO identity_rate_counters(bucket,attempts,expires_at)
           VALUES ($1,60,clock_timestamp()+interval '10 minutes')`,
          [publishBudget],
        );
        await refused(await click(id), [255, 256, 1024]);
        assert.equal(await spent(publishBudget), 60);
        await clearBudgets();
      },
    );

    await t.test(
      "the default floor is a quarter of the disk and 2 GiB at most",
      async () => {
        for (const [total, floor] of [
          [1 * GiB, 256],
          [4 * GiB, 1 * GiB],
          [8 * GiB, 2 * GiB],
          [100 * GiB, 2 * GiB],
        ] as const) {
          // Exactly the floor is enough; one block less is not.
          disk = diskOf(total, floor);
          await accepted(await click((await asn()).id));
          disk = diskOf(total, floor - block);
          await refused(await click((await asn()).id), [
            floor - 1,
            floor,
            total,
          ]);
        }
      },
    );

    await t.test("the setting is taken as written", async () => {
      // Below the default of its disk, above it, and a fraction, which the log
      // rounds up to the next whole MiB.
      for (const [value, total, floor] of [
        ["256", 100 * GiB, 256],
        ["512", 1 * GiB, 512],
        ["0.5", 1 * GiB, 0.5],
      ] as const) {
        setFloor(value);
        disk = diskOf(total, floor);
        await accepted(await click((await asn()).id));
        disk = diskOf(total, floor - block);
        await refused(await click((await asn()).id), [
          Math.floor(floor - block),
          Math.ceil(floor),
          total,
        ]);
      }
      // More than the disk has: refused even when all of it is free.
      setFloor("4096");
      disk = diskOf(1 * GiB, 1 * GiB);
      await refused(await click((await asn()).id), [1024, 4096, 1024]);
    });

    await t.test("0 turns the check off", async () => {
      setFloor("0");
      disk = diskOf(GiB, 0);
      await accepted(await click((await asn()).id));
      assert.equal(statfs.mock.callCount(), 0);
    });

    await t.test("a value that is no size counts as not set", async () => {
      for (const value of ["", "   ", "-1", "abc", "Infinity"]) {
        setFloor(value);
        disk = diskOf(GiB, 256);
        await accepted(await click((await asn()).id));
        disk = diskOf(GiB, 256 - block);
        await refused(await click((await asn()).id), [255, 256, 1024]);
      }
    });

    await t.test(
      "a publish that is already running is joined, replayed and finished on a short disk",
      async () => {
        await closeJobs();
        await clearBudgets();
        const { id } = await annotated();
        const key = randomUUID();
        disk = diskOf(GiB, GiB);
        const job = await accepted(await click(id, { key }));
        disk = diskOf(GiB, 0);
        assert.equal(await accepted(await click(id)), job);
        assert.equal(await accepted(await click(id, { key })), job);
        assert.equal(await jobCount(id), 1);
        assert.equal(await spent(publishBudget), 1);
        // The worker is not held back, and the key still answers afterwards.
        assert.equal((await work()).state, "succeeded");
        assert.equal(await accepted(await click(id, { key })), job);
        // Only a click that would start another one is refused.
        await refused(await click(id), [0, 256, 1024]);
        assert.equal(await jobCount(id), 1);
        assert.equal(await spent(publishBudget), 1);
      },
    );

    await t.test(
      "every other refusal keeps its answer on a short disk",
      async () => {
        const { id } = await asn();
        const theirs = await record(await user(), 64512);
        const { token: halfSignedIn } = await store.issueSession(
          owner,
          "password_verified",
          fixture,
        );
        const oldAnchor = anchors.issue(new Date(Date.now() - 120_000));
        for (const [status, send] of [
          [401, () => click(id, { session: "gone" })],
          [403, () => click(id, { session: halfSignedIn })],
          [400, () => click(id, { body: "{}" })],
          [400, () => click("not-an-id")],
          [404, () => click(theirs.id)],
          [409, () => click(id, { anchor: oldAnchor })],
        ] as const) {
          disk = diskOf(GiB, GiB);
          const roomy = await send();
          disk = diskOf(GiB, 0);
          const short = await send();
          assert.equal(roomy.status, status);
          assert.equal(short.status, status);
          assert.equal(await short.text(), await roomy.text());
        }
        assert.deepEqual(printed(), []);
        assert.equal(await jobCount(id), 0);
      },
    );

    await t.test("the next click after space is freed starts", async () => {
      const { id } = await asn();
      disk = diskOf(GiB, 255);
      await refused(await click(id), [255, 256, 1024]);
      disk = diskOf(GiB, 256);
      await accepted(await click(id));
      assert.equal(await jobCount(id), 1);
    });

    await t.test("the sizes are counted in the unit df counts in", async () => {
      // A network volume that prefers transfers of 1 MiB: read as the size of a
      // block, 255 MiB free would pass for 63 GiB.
      disk = { ...diskOf(GiB, 255), bsize: 1024 * 1024 };
      await refused(await click((await asn()).id), [255, 256, 1024]);
      // An older Node has no `frsize`; the two are the same on a local disk.
      disk = { ...diskOf(GiB, 255), frsize: undefined };
      await refused(await click((await asn()).id), [255, 256, 1024]);
    });

    await t.test("a disk that does not answer holds no lock", async () => {
      const { id } = await asn();
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Disk>();
      statfs.mock.mockImplementationOnce(() => {
        asked.resolve();
        return answer.promise;
      });
      const pending = click(id);
      await Promise.race([asked.promise, pending]);
      assert.equal(statfs.mock.callCount(), 1);
      // The click takes its account's row for as long as its transaction runs;
      // while the disk is still being asked, the row is free for anyone else.
      await admin.query("BEGIN");
      try {
        await admin.query("SELECT 1 FROM users WHERE id=$1 FOR UPDATE NOWAIT", [
          owner,
        ]);
      } finally {
        await admin.query("ROLLBACK");
        answer.resolve(diskOf(GiB, GiB));
      }
      await accepted(await pending);
    });

    await t.test("the real figures are the ones df shows", async () => {
      disk = null;
      // More than any disk has, so the click is refused and logged.
      setFloor("1e12");
      const df = async () => {
        const { stdout } = await promisify(execFile)("df", ["-Pk", feeds]);
        const sizes = /\s(\d+)\s+\d+\s+(\d+)\s+\d+%/.exec(stdout);
        assert.ok(sizes, stdout);
        return {
          total: Number(sizes[1]) / 1024,
          free: Number(sizes[2]) / 1024,
        };
      };
      const before = await df();
      const response = await click((await asn()).id);
      const after = await df();
      const line = String(printed()[0]?.[0]);
      const logged = JSON.parse(line) as { freeMiB: number; totalMiB: number };
      assert.equal(response.status, 503);
      assert.equal(logged.totalMiB, Math.floor(after.total), line);
      // Other programs write to this disk too, so the free space may move.
      const slack = 256;
      assert.ok(
        logged.freeMiB >= Math.min(before.free, after.free) - slack &&
          logged.freeMiB <= Math.max(before.free, after.free) + slack,
        `${line} against ${before.free} and ${after.free} MiB`,
      );
    });

    await t.test(
      "free space that cannot be read lets the click through",
      async () => {
        // Nothing has been published yet, so the directory is not there.
        process.env.FEED_STORAGE_DIR = join(feeds, "missing");
        await accepted(await click((await asn()).id));

        // A place no directory can be made in: the write itself says so.
        const file = join(feeds, "a-file");
        await writeFile(file, "");
        const broken = join(file, "feeds");
        process.env.FEED_STORAGE_DIR = broken;
        await closeJobs();
        await accepted(await click((await annotated()).id));
        assert.deepEqual(await work(new FileFeedStore(broken)), {
          state: "failed",
          failureCode: "generation_failed",
        });
      },
    );
  } finally {
    for (const [name, value] of environment) setEnv(name, value);
    await pool?.end();
    await admin.query("ROLLBACK");
    if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
    await rm(feeds, { recursive: true, force: true });
  }
});
