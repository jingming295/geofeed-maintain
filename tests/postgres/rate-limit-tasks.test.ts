import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresFeedJobs } from "../../src/infra/db/feed-jobs";
import {
  PostgresCredentials,
  RateLimitFailure as CredentialsRateLimitFailure,
} from "../../src/infra/db/identity-credentials";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import {
  countBuckets,
  PostgresTaskLimiter,
  RateLimitFailure,
  taskLimits,
  taskRequestLimits,
  type TaskLimiter,
} from "../../src/infra/db/rate-limit";
import { createFeedAnchorSigner } from "../../src/infra/security/anchor";
import {
  parseAnnouncedPrefixes,
  PrefixSyncFailure,
  type AnnouncedPrefix,
} from "../../src/modules/catalog/domain/prefix-sync";
import type { AnnouncedPrefixes } from "../../src/modules/catalog/ports/prefix-sync";
import { feedJobHandlers } from "../../src/server/catalog/feed-http";
import { prefixSyncHandlers } from "../../src/server/catalog/prefix-sync-http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const secret = "anchor-secret-for-tests-only-0123456789";
const cookie = (token: string) => `geofeed_pg_session=${token}`;
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** The registry, counted: a refused refresh must never reach it. */
class CountingRegistry implements AnnouncedPrefixes {
  calls = 0;
  /** Set to make the registry fail after the call was made. */
  failing = false;
  async list(_asNumber: number, now: Date): Promise<AnnouncedPrefix[]> {
    this.calls += 1;
    if (this.failing) throw new PrefixSyncFailure("upstream_unavailable");
    return parseAnnouncedPrefixes(
      {
        data: {
          prefixes: [
            {
              prefix: "192.0.2.0/24",
              timelines: [
                {
                  starttime: "2026-01-01T00:00:00",
                  endtime: new Date(now.getTime() - 3_600_000).toISOString(),
                },
              ],
            },
          ],
        },
      },
      now,
    );
  }
}

/*
 * The task limits (owner decisions 2026-11-21, 2026-11-22 and 2026-11-25): a
 * publish or a sync is charged to its account (60 per 15 minutes) only at the
 * moment new work starts — a job row is inserted, or a sync is about to call
 * the registry. A replay, a join and every refusal spend none of it; a refused
 * charge counts nowhere. Every authenticated request, whatever it answers,
 * also counts on its account's wide request bucket (600, one per action), or
 * on the session's own while two-step is unfinished. There is no site-wide
 * cap. A 429 carries the seconds until a retry can pass.
 */
test(
  "PostgreSQL rate limits on publish and prefix sync",
  { timeout: 180_000 },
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
      name = await testSchema(admin, "rate_limit_tasks_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const { user, record, full } = catalogRows(admin, store);
      const anchors = createFeedAnchorSigner(secret);
      const registry = new CountingRegistry();
      const handlers = (limiter: TaskLimiter) => ({
        publishes: feedJobHandlers(() => ({
          jobs: new PostgresFeedJobs(store),
          anchors,
          origin,
          limiter,
        })),
        syncs: prefixSyncHandlers(() => ({
          sync: new PostgresPrefixSync(store, registry, pool!),
          origin,
          limiter,
        })),
      });
      const real = handlers(new PostgresTaskLimiter(pool));
      const { publishes, syncs } = real;

      const publishVia =
        (routes: ReturnType<typeof handlers>) =>
        async (
          asnId: string,
          token: string,
          {
            key = randomUUID(),
            anchor = anchors.issue(new Date()),
            body,
          }: { key?: string; anchor?: string; body?: string } = {},
        ) => {
          const response = await routes.publishes.create(
            new Request(`${origin}/api/manage/asns/${asnId}/feed-jobs`, {
              method: "POST",
              headers: {
                origin,
                cookie: cookie(token),
                "content-type": "application/json",
              },
              body: body ?? JSON.stringify({ idempotencyKey: key, anchor }),
            }),
            asnId,
          );
          noStore(response);
          return response;
        };
      const syncVia =
        (routes: ReturnType<typeof handlers>) =>
        async (asnId: string, token: string, body = "{}") => {
          const response = await routes.syncs.create(
            new Request(`${origin}/api/manage/asns/${asnId}/prefix-sync`, {
              method: "POST",
              headers: {
                origin,
                cookie: cookie(token),
                "content-type": "application/json",
              },
              body,
            }),
            asnId,
          );
          noStore(response);
          return response;
        };
      const publish = publishVia(real);
      const sync = syncVia(real);

      const accountBucket = (action: "publish" | "sync", userId: string) =>
        `${action}:account:${sha256(userId)}`;
      const requestBucket = (action: "publish" | "sync", userId: string) =>
        `${action}:requests:account:${sha256(userId)}`;
      const sessionBucket = (action: "publish" | "sync", session: string) =>
        `${action}:requests:session:${sha256(session)}`;
      const count = async (bucket: string): Promise<number | null> => {
        const row = (
          await admin.query(
            "SELECT attempts FROM identity_rate_counters WHERE bucket=$1",
            [bucket],
          )
        ).rows[0];
        return row ? Number(row.attempts) : null;
      };
      const attempts = (action: "publish" | "sync", userId: string) =>
        count(accountBucket(action, userId));
      const requests = (action: "publish" | "sync", userId: string) =>
        count(requestBucket(action, userId));
      // A bucket as if this window had started earlier: `attempts` tries so
      // far, `secondsLeft` until it ends.
      const setBucket = (bucket: string, tries: number, secondsLeft: number) =>
        admin.query(
          `INSERT INTO identity_rate_counters(bucket,attempts,expires_at)
           VALUES ($1,$2,clock_timestamp()+make_interval(secs=>$3))
           ON CONFLICT(bucket) DO UPDATE SET attempts=excluded.attempts, expires_at=excluded.expires_at`,
          [bucket, tries, secondsLeft],
        );
      const clearCounters = () =>
        admin.query("DELETE FROM identity_rate_counters");
      // Every counter row and its attempts, so "nothing touched" is exact.
      const counters = async () =>
        (
          await admin.query(
            "SELECT bucket, attempts, expires_at FROM identity_rate_counters ORDER BY bucket",
          )
        ).rows;
      // The same without the request buckets, which every click counts on.
      const charges = async () =>
        (await counters()).filter((row) => !row.bucket.includes(":requests:"));
      const jobCount = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      // The worker's part, done by hand: the record's job in flight ends, so
      // the next click starts new work instead of joining it.
      const finishJobs = (asnId: string) =>
        admin.query(
          `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
             finished_at=clock_timestamp(), lease_until=NULL
           WHERE user_asn_id=$1 AND state IN ('queued','running')`,
          [asnId],
        );
      const jobOf = async (response: Response) => {
        assert.equal(response.status, 202, await response.clone().text());
        return (await response.json()).data.job.id as string;
      };
      // A 429 whose wait is the window's, and whose copy names it.
      const rateLimited = async (
        response: Response,
        message: (minutes: number) => string,
        maxSeconds = 900,
      ) => {
        assert.equal(response.status, 429);
        const seconds = Number(response.headers.get("retry-after"));
        assert.ok(
          Number.isInteger(seconds) && seconds >= 1 && seconds <= maxSeconds,
          `Retry-After ${response.headers.get("retry-after")}`,
        );
        const minutes = Math.ceil(seconds / 60);
        assert.deepEqual(await response.json(), {
          code: "rate_limited",
          message: message(minutes),
        });
        return seconds;
      };
      const inMinutes = (minutes: number) =>
        `Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
      const tooManyPublishes = (m: number) =>
        `Too many publishes. ${inMinutes(m)}`;
      const tooManySyncs = (m: number) => `Too many syncs. ${inMinutes(m)}`;

      assert.equal(taskLimits.publish, 60);
      assert.equal(taskLimits.sync, 60);
      assert.equal(taskRequestLimits.publish, 600);
      assert.equal(taskRequestLimits.sync, 600);

      const owner = await user();
      const token = await full(owner);
      const asn = await record(owner, 64500);
      const other = await user();
      const otherToken = await full(other);
      const otherAsn = await record(other, 64500);

      await t.test(
        "a new publish is charged once; a replay and a join count only as requests",
        async () => {
          await clearCounters();
          const key = randomUUID();
          const first = await jobOf(await publish(asn.id, token, { key }));
          assert.equal(await attempts("publish", owner), 1);
          // The same key again: the same job, nothing counted.
          assert.equal(
            await jobOf(await publish(asn.id, token, { key })),
            first,
          );
          // A new key while that job is in flight joins it, nothing counted.
          for (let i = 0; i < 5; i++)
            assert.equal(await jobOf(await publish(asn.id, token)), first);
          assert.equal(await jobCount(asn.id), 1);
          assert.equal(await attempts("publish", owner), 1);
          // After it finished, the same key still answers with it, uncounted.
          await finishJobs(asn.id);
          assert.equal(
            await jobOf(await publish(asn.id, token, { key })),
            first,
          );
          assert.equal(await attempts("publish", owner), 1);
          // A new key now starts new work, and is counted.
          assert.notEqual(await jobOf(await publish(asn.id, token)), first);
          assert.equal(await attempts("publish", owner), 2);
          // Every click was a request: 1 new, 1 replay, 5 joins, 1 late
          // replay, 1 new.
          assert.equal(await requests("publish", owner), 9);
          assert.equal(await requests("sync", owner), null);
          await finishJobs(asn.id);
        },
      );

      await t.test(
        "a refused publish keeps its answer and is charged nothing",
        async () => {
          await clearCounters();
          const before = await charges();
          // Another account's record.
          assert.equal((await publish(otherAsn.id, token)).status, 404);
          // A stale anchor.
          const stale = await publish(asn.id, token, {
            anchor: anchors.issue(new Date(Date.now() - 120_000)),
          });
          assert.equal(stale.status, 409);
          // An invalid body.
          assert.equal(
            (await publish(asn.id, token, { body: "{}" })).status,
            400,
          );
          assert.equal(
            (await publish(asn.id, token, { key: "short" })).status,
            400,
          );
          assert.deepEqual(await charges(), before);
          // A key that already named another record.
          const key = randomUUID();
          const second = await record(owner, 64501);
          await jobOf(await publish(second.id, token, { key }));
          await clearCounters();
          assert.equal((await publish(asn.id, token, { key })).status, 400);
          assert.deepEqual(await charges(), before);
          await finishJobs(second.id);
        },
      );

      await t.test(
        "60 new publishes, then a replay and a join still answer 202; the 61st new one is refused and counts nowhere",
        async () => {
          await clearCounters();
          const keys: string[] = [];
          let last = "";
          for (let i = 0; i < taskLimits.publish; i++) {
            if (i > 0) await finishJobs(asn.id);
            const key = randomUUID();
            keys.push(key);
            last = await jobOf(await publish(asn.id, token, { key }));
          }
          assert.equal(await attempts("publish", owner), 60);
          // The 60th is still running.
          await admin.query(
            `UPDATE feed_jobs SET state='running', started_at=clock_timestamp(),
               lease_until=deadline_at, attempts=1 WHERE id=$1`,
            [last],
          );
          assert.equal(
            await jobOf(await publish(asn.id, token, { key: keys[3] })),
            (
              await admin.query(
                "SELECT id FROM feed_jobs WHERE user_asn_id=$1 AND idempotency_key=$2",
                [asn.id, keys[3]],
              )
            ).rows[0].id,
          );
          assert.equal(await jobOf(await publish(asn.id, token)), last);
          assert.equal(await jobOf(await publish(asn.id, token)), last);
          // Refused clicks past the limit are refused as before, not 429.
          assert.equal((await publish(otherAsn.id, token)).status, 404);
          assert.equal(await attempts("publish", owner), 60);
          // The 61st new job.
          await finishJobs(asn.id);
          const jobs = await jobCount(asn.id);
          await rateLimited(await publish(asn.id, token), tooManyPublishes);
          assert.equal(await jobCount(asn.id), jobs, "no job inserted");
          assert.equal(await attempts("publish", owner), 60);
          // Another account still publishes.
          await jobOf(await publish(otherAsn.id, otherToken));
          assert.equal(await attempts("publish", other), 1);
          await finishJobs(otherAsn.id);
        },
      );

      await t.test(
        "14 minutes into the window the wait is about a minute, and the copy says so",
        async () => {
          await clearCounters();
          await setBucket(accountBucket("publish", owner), 60, 60);
          await setBucket(accountBucket("sync", owner), 60, 61);
          const seconds = await rateLimited(
            await publish(asn.id, token),
            tooManyPublishes,
            60,
          );
          assert.ok(seconds >= 55, `Retry-After ${seconds}`);
          // The 1-minute sentence itself, as the page shows it.
          const answer = await publish(asn.id, token);
          assert.equal(
            (await answer.json()).message,
            "Too many publishes. Try again in 1 minute.",
          );
          const calls = registry.calls;
          await rateLimited(await sync(asn.id, token), tooManySyncs, 61);
          assert.equal(registry.calls, calls, "no registry call");
          assert.equal(await attempts("publish", owner), 60);
          assert.equal(await attempts("sync", owner), 60);
        },
      );

      await t.test(
        "there is no site-wide cap: four accounts at their sync limit do not stop a fifth",
        async () => {
          await clearCounters();
          const spent = await Promise.all(
            Array.from({ length: 4 }, async (_, i) => {
              const id = await user();
              return {
                id,
                token: await full(id),
                asn: await record(id, 64540 + i),
              };
            }),
          );
          const calls = registry.calls;
          for (const a of spent) {
            for (const action of ["publish", "sync"] as const)
              await setBucket(accountBucket(action, a.id), 60, 600);
            await rateLimited(await sync(a.asn.id, a.token), tooManySyncs, 600);
            await rateLimited(
              await publish(a.asn.id, a.token),
              tooManyPublishes,
              600,
            );
          }
          assert.equal(registry.calls, calls, "no registry call");
          const synced = await sync(asn.id, token);
          assert.equal(synced.status, 200, await synced.clone().text());
          assert.equal(registry.calls, calls + 1);
          await jobOf(await publish(asn.id, token));
          await finishJobs(asn.id);
          assert.deepEqual(
            (await counters()).filter((row) => row.bucket.endsWith(":site")),
            [],
          );
        },
      );

      await t.test(
        "the 601st publish request of an account is refused, replays included; the count commits and sync still answers",
        async () => {
          await clearCounters();
          const key = randomUUID();
          const job = await jobOf(await publish(asn.id, token, { key }));
          assert.equal(await requests("publish", owner), 1);
          await setBucket(
            requestBucket("publish", owner),
            taskRequestLimits.publish - 1,
            300,
          );
          const jobs = await jobCount(asn.id);
          // The 600th, a replay, still answers with its job.
          assert.equal(await jobOf(await publish(asn.id, token, { key })), job);
          const seconds = await rateLimited(
            await publish(asn.id, token, { key }),
            tooManyPublishes,
            300,
          );
          assert.ok(seconds >= 290, `Retry-After ${seconds}`);
          // Refused before the body is read: an invalid one is a 429 too, and
          // so is a click on a record that is not the account's.
          await rateLimited(
            await publish(asn.id, token, { body: "not json" }),
            tooManyPublishes,
            300,
          );
          await rateLimited(
            await publish(otherAsn.id, token),
            tooManyPublishes,
            300,
          );
          // Counted, on its own, even though refused.
          assert.equal(
            await requests("publish", owner),
            taskRequestLimits.publish + 3,
          );
          assert.equal(await attempts("publish", owner), 1);
          assert.equal(await jobCount(asn.id), jobs);
          // Another session of the same account shares the bucket.
          await rateLimited(
            await publish(asn.id, await full(owner), { key }),
            tooManyPublishes,
            300,
          );
          // Sync has its own bucket, and another account its own too.
          const synced = await sync(asn.id, token);
          assert.equal(synced.status, 200, await synced.clone().text());
          assert.equal(await requests("sync", owner), 1);
          await jobOf(await publish(otherAsn.id, otherToken));
          await finishJobs(otherAsn.id);
          // The sync cap, the same way: no registry call.
          await setBucket(
            requestBucket("sync", owner),
            taskRequestLimits.sync,
            300,
          );
          const calls = registry.calls;
          await rateLimited(await sync(asn.id, token), tooManySyncs, 300);
          assert.equal(registry.calls, calls, "no registry call");
          assert.equal(await attempts("sync", owner), 1);
          await finishJobs(asn.id);
        },
      );

      await t.test(
        "a refused charge waits for the request bucket its own request filled",
        async () => {
          await clearCounters();
          for (const action of ["publish", "sync"] as const) {
            await setBucket(accountBucket(action, owner), 60, 60);
            await setBucket(requestBucket(action, owner), 599, 600);
          }
          const calls = registry.calls;
          for (const seconds of [
            await rateLimited(
              await publish(asn.id, token),
              tooManyPublishes,
              600,
            ),
            await rateLimited(await sync(asn.id, token), tooManySyncs, 600),
          ])
            assert.ok(seconds >= 590, `Retry-After ${seconds}`);
          assert.equal(registry.calls, calls, "no registry call");
          for (const action of ["publish", "sync"] as const) {
            assert.equal(await requests(action, owner), 600);
            assert.equal(await attempts(action, owner), 60);
          }
        },
      );

      await t.test(
        "a half-signed-in session past its own request cap is refused; the owner's full session is not",
        async () => {
          await clearCounters();
          const half = (
            await store.issueSession(owner, "password_verified", fixture)
          ).token;
          const otherHalf = (
            await store.issueSession(owner, "email_pending", fixture)
          ).token;
          for (const action of ["publish", "sync"] as const)
            await setBucket(
              sessionBucket(action, half),
              taskRequestLimits[action],
              300,
            );
          await rateLimited(await publish(asn.id, half), tooManyPublishes, 300);
          await rateLimited(await sync(asn.id, half), tooManySyncs, 300);
          assert.equal(await count(sessionBucket("publish", half)), 601);
          // It spent nothing of the owner's, nor of another half session's.
          assert.equal(await requests("publish", owner), null);
          assert.equal(await requests("sync", owner), null);
          assert.equal((await publish(asn.id, otherHalf)).status, 403);
          assert.equal(await count(sessionBucket("publish", otherHalf)), 1);
          await jobOf(await publish(asn.id, token));
          const synced = await sync(asn.id, token);
          assert.equal(synced.status, 200, await synced.clone().text());
          assert.equal(await requests("publish", owner), 1);
          assert.equal(await requests("sync", owner), 1);
          // And the other way round: the owner at their cap leaves the half
          // session its own 403.
          await setBucket(requestBucket("publish", owner), 600, 300);
          await rateLimited(
            await publish(asn.id, token),
            tooManyPublishes,
            300,
          );
          assert.equal((await publish(asn.id, otherHalf)).status, 403);
          await finishJobs(asn.id);
        },
      );

      await t.test(
        "the wait counts every bucket the try filled, not only the one that refused it",
        async () => {
          await clearCounters();
          const refusedAfter = (buckets: { key: string; limit: number }[]) =>
            countBuckets(pool!, buckets).then(
              () => null,
              (error: unknown) => {
                assert.ok(error instanceof RateLimitFailure);
                return error.retryAfterSeconds;
              },
            );
          await setBucket("wait:a", 5, 60);
          await setBucket("wait:b", 9, 600);
          await setBucket("wait:c", 1, 800);
          // `a` refuses; `b` reaches its limit with this try; `c` has room.
          const seconds = await refusedAfter([
            { key: "wait:a", limit: 5 },
            { key: "wait:b", limit: 10 },
            { key: "wait:c", limit: 10 },
          ]);
          assert.ok(
            seconds !== null && seconds >= 590 && seconds <= 600,
            `wait ${seconds}`,
          );
          // Nothing but `a` full: its own wait.
          await setBucket("wait:b", 1, 600);
          const own = await refusedAfter([
            { key: "wait:a", limit: 5 },
            { key: "wait:b", limit: 10 },
          ]);
          assert.ok(own !== null && own >= 50 && own <= 60, `wait ${own}`);
          // A try that passes answers the wait it left, for a second count to
          // carry on; one with room everywhere answers 0.
          await setBucket("wait:b", 9, 600);
          const filled = await countBuckets(pool!, [
            { key: "wait:b", limit: 10 },
          ]);
          assert.ok(filled >= 590 && filled <= 600, `filled ${filled}`);
          assert.equal(
            await countBuckets(pool!, [{ key: "wait:c", limit: 10 }]),
            0,
          );
          await assert.rejects(
            countBuckets(pool!, [{ key: "wait:a", limit: 5 }], filled),
            (error: unknown) =>
              error instanceof RateLimitFailure &&
              error.retryAfterSeconds === filled,
          );
        },
      );

      await t.test(
        "a sync is charged once when it reaches the registry, a failed registry call included",
        async () => {
          await clearCounters();
          const before = registry.calls;
          const first = await sync(asn.id, token);
          assert.equal(first.status, 200, await first.clone().text());
          assert.equal(registry.calls, before + 1);
          assert.equal(await attempts("sync", owner), 1);
          // The call was made, so a registry failure still counts.
          registry.failing = true;
          try {
            const failed = await sync(asn.id, token);
            assert.equal(failed.status, 503);
            assert.equal((await failed.json()).code, "upstream_unavailable");
          } finally {
            registry.failing = false;
          }
          assert.equal(registry.calls, before + 2);
          assert.equal(await attempts("sync", owner), 2);
        },
      );

      await t.test(
        "a sync refused before the registry is charged nothing",
        async () => {
          await clearCounters();
          const before = await charges();
          const calls = registry.calls;
          // Another account's record.
          assert.equal((await sync(otherAsn.id, token)).status, 404);
          // An invalid body.
          assert.equal(
            (await sync(asn.id, token, JSON.stringify({ x: 1 }))).status,
            400,
          );
          // Another refresh of this record holds its single-flight lock.
          const holder = await root.connect();
          try {
            await holder.query(
              "SELECT pg_advisory_lock(hashtextextended($1, 0))",
              [`geofeed:prefix-sync:${asn.id}`],
            );
            const busy = await sync(asn.id, token);
            assert.equal(busy.status, 409);
            assert.equal((await busy.json()).code, "sync_in_progress");
          } finally {
            await holder
              .query("SELECT pg_advisory_unlock_all()")
              .catch(() => undefined);
            holder.release();
          }
          assert.equal(registry.calls, calls, "no registry call");
          assert.deepEqual(await charges(), before);
        },
      );

      await t.test(
        "reads are never counted, even past both limits",
        async () => {
          await clearCounters();
          await setBucket(accountBucket("publish", owner), 60, 600);
          await setBucket(requestBucket("publish", owner), 600, 600);
          await setBucket(requestBucket("sync", owner), 600, 600);
          const before = await counters();
          const anchor = await publishes.anchor(
            new Request(
              `${origin}/api/manage/asns/${asn.id}/feed-jobs/anchor`,
              { headers: { cookie: cookie(token) } },
            ),
            asn.id,
          );
          assert.equal(anchor.status, 200);
          const active = await publishes.active(
            new Request(`${origin}/api/manage/asns/${asn.id}/feed-jobs`, {
              headers: { cookie: cookie(token) },
            }),
            asn.id,
          );
          assert.equal(active.status, 200);
          const candidate = await syncs.candidate(
            new Request(
              `${origin}/api/manage/asns/${asn.id}/prefix-sync/candidates`,
              { headers: { cookie: cookie(token) } },
            ),
            asn.id,
          );
          assert.equal(candidate.status, 200);
          assert.deepEqual(await counters(), before);
        },
      );

      await t.test(
        "a half-signed-in session gets 403, starts nothing and is never charged",
        async () => {
          await clearCounters();
          // Owner decision 2026-11-22: only a full session spends the budget,
          // so a password alone cannot keep the owner at the cap.
          const half = await user();
          const halfAsn = await record(half, 64530);
          const passwordOnly = (
            await store.issueSession(half, "password_verified", fixture)
          ).token;
          const emailPending = (
            await store.issueSession(half, "email_pending", fixture)
          ).token;
          const before = await charges();
          const calls = registry.calls;
          // 100 publishes and 100 syncs, past both account limits. Each counts
          // on its own session's request bucket, never on the account's.
          for (const halfToken of [passwordOnly, emailPending])
            for (let i = 0; i < 50; i++) {
              const published = await publish(halfAsn.id, halfToken);
              assert.equal(published.status, 403);
              assert.equal((await published.json()).code, "forbidden");
              const synced = await sync(halfAsn.id, halfToken);
              assert.equal(synced.status, 403);
              assert.equal((await synced.json()).code, "forbidden");
            }
          assert.equal(await jobCount(halfAsn.id), 0);
          assert.equal(registry.calls, calls, "no registry call");
          assert.deepEqual(await charges(), before);
          for (const halfToken of [passwordOnly, emailPending])
            for (const action of ["publish", "sync"] as const) {
              assert.equal(await count(sessionBucket(action, halfToken)), 50);
              assert.equal(await requests(action, half), null);
            }
          // The same account's full session is charged from 1, as always.
          const halfFull = await full(half);
          await jobOf(await publish(halfAsn.id, halfFull));
          const synced = await sync(halfAsn.id, halfFull);
          assert.equal(synced.status, 200, await synced.clone().text());
          assert.equal(registry.calls, calls + 1);
          assert.equal(await attempts("publish", half), 1);
          assert.equal(await attempts("sync", half), 1);
          await finishJobs(halfAsn.id);
        },
      );

      await t.test(
        "a dead cookie answers 401 and touches no counter",
        async () => {
          await clearCounters();
          const revokedUser = await user();
          const revoked = await full(revokedUser);
          await record(revokedUser, 64510);
          await store.revokeCurrentSession(revoked);
          const expiredUser = await user();
          const expired = await full(expiredUser);
          await admin.query(
            "UPDATE sessions SET created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1",
            [expiredUser],
          );
          const staleUser = await user();
          const stale = await full(staleUser);
          await admin.query(
            "UPDATE users SET auth_version=auth_version+1 WHERE id=$1",
            [staleUser],
          );
          const malformed = "x".repeat(43);
          const before = await counters();
          for (const dead of [revoked, expired, stale, malformed]) {
            const published = await publish(asn.id, dead);
            assert.equal(published.status, 401);
            assert.equal((await published.json()).code, "unauthenticated");
            const synced = await sync(asn.id, dead);
            assert.equal(synced.status, 401);
          }
          assert.deepEqual(await counters(), before);
          // A missing cookie is refused before the limiter, as always.
          const anonymous = await publishes.create(
            new Request(`${origin}/api/manage/asns/${asn.id}/feed-jobs`, {
              method: "POST",
              headers: { origin, "content-type": "application/json" },
              body: "{}",
            }),
            asn.id,
          );
          assert.equal(anonymous.status, 401);
          assert.deepEqual(await counters(), before);
        },
      );

      await t.test("after the window a click counts from 1 again", async () => {
        await clearCounters();
        await setBucket(accountBucket("publish", owner), 60, 600);
        await setBucket(accountBucket("sync", owner), 60, 600);
        await admin.query(
          "UPDATE identity_rate_counters SET expires_at=clock_timestamp()-interval '1 second' WHERE bucket=$1",
          [accountBucket("publish", owner)],
        );
        await jobOf(await publish(asn.id, token));
        assert.equal(await attempts("publish", owner), 1);
        // The sync bucket kept its own window.
        await rateLimited(await sync(asn.id, token), tooManySyncs, 600);
        await finishJobs(asn.id);
      });

      await t.test(
        "parallel new clicks never pass the account's cap",
        async () => {
          await clearCounters();
          const small = handlers(
            new PostgresTaskLimiter(pool!, {
              account: { publish: 5, sync: 2 },
              requests: taskRequestLimits,
            }),
          );
          const racer = await user();
          const racerToken = await full(racer);
          const records = await Promise.all(
            Array.from({ length: 9 }, (_, i) => record(racer, 64600 + i)),
          );
          const results = await Promise.all(
            records.map((r) =>
              publishVia(small)(r.id, racerToken).then((x) => x.status),
            ),
          );
          assert.equal(results.filter((s) => s === 202).length, 5);
          assert.equal(results.filter((s) => s === 429).length, 4);
          assert.equal(await attempts("publish", racer), 5);
          let jobs = 0;
          for (const r of records) jobs += await jobCount(r.id);
          assert.equal(jobs, 5);
          // Three at most: the test pool holds four connections, and a sync
          // keeps one for its single-flight lock while it needs another to
          // write.
          const calls = registry.calls;
          const synced = await Promise.all(
            records
              .slice(0, 3)
              .map((r) =>
                syncVia(small)(r.id, racerToken).then((x) => x.status),
              ),
          );
          assert.equal(synced.filter((s) => s === 200).length, 2);
          assert.equal(synced.filter((s) => s === 429).length, 1);
          assert.equal(registry.calls, calls + 2);
          assert.equal(await attempts("sync", racer), 2);
          for (const r of records) await finishJobs(r.id);
        },
      );

      await t.test("parallel requests never pass the request cap", async () => {
        await clearCounters();
        const small = handlers(
          new PostgresTaskLimiter(pool!, {
            account: taskLimits,
            requests: { publish: 4, sync: 4 },
          }),
        );
        const racer = await user();
        const racerToken = await full(racer);
        const racerAsn = await record(racer, 64700);
        const results = await Promise.all(
          Array.from({ length: 7 }, () =>
            publishVia(small)(racerAsn.id, racerToken).then((x) => x.status),
          ),
        );
        assert.equal(results.filter((s) => s === 202).length, 4);
        assert.equal(results.filter((s) => s === 429).length, 3);
        assert.equal(await requests("publish", racer), 7);
        // One new job, the rest joined it.
        assert.equal(await jobCount(racerAsn.id), 1);
        assert.equal(await attempts("publish", racer), 1);
        await finishJobs(racerAsn.id);
      });

      await t.test(
        "a charge rides on the caller's transaction, and a refused one rolls back with it",
        async () => {
          await clearCounters();
          const limiter = new PostgresTaskLimiter(pool!, {
            account: { publish: 60, sync: 1 },
            requests: taskRequestLimits,
          });
          const inTransaction = async (end: "COMMIT" | "ROLLBACK") => {
            const client = await pool!.connect();
            try {
              await client.query("BEGIN");
              await limiter.charge("sync", owner, client, 0);
              await client.query(end);
            } catch (error) {
              await client.query("ROLLBACK");
              throw error;
            } finally {
              client.release();
            }
          };
          await inTransaction("ROLLBACK");
          assert.equal(await attempts("sync", owner), null);
          await inTransaction("COMMIT");
          assert.equal(await attempts("sync", owner), 1);
          await assert.rejects(
            inTransaction("COMMIT"),
            (error: unknown) =>
              error instanceof RateLimitFailure &&
              error.retryAfterSeconds >= 1 &&
              error.retryAfterSeconds <= 900,
          );
          assert.equal(await attempts("sync", owner), 1);
        },
      );

      await t.test(
        "the identity limiter shares the upsert and still limits sign-in",
        async () => {
          assert.equal(CredentialsRateLimitFailure, RateLimitFailure);
          const credentials = new PostgresCredentials(pool!, store, {
            keys: { active: "test", keys: { test: randomBytes(32) } },
            origin,
          });
          const account = `${randomUUID()}@example.test`;
          for (let i = 0; i < 10; i++)
            await credentials.throttle("login", "regression-source", account);
          await assert.rejects(
            credentials.throttle("login", "regression-source", account),
            RateLimitFailure,
          );
          const rows = (
            await admin.query(
              "SELECT bucket, attempts FROM identity_rate_counters WHERE bucket = ANY($1::text[]) ORDER BY bucket",
              [
                [
                  `login:account:${sha256(account)}`,
                  `login:pair:${sha256(JSON.stringify(["regression-source", account]))}`,
                ],
              ],
            )
          ).rows.map((r) => Number(r.attempts));
          // E2-F5 fix (2026-12-04): `throttle("login")` no longer counts or
          // consults `login:account` — only failed sign-ins spend the account
          // budget and a successful one clears it. The refused attempt here is
          // still fully counted on `login:pair` (11), and `login:account`
          // never got a row from the pre-check.
          assert.deepEqual(rows, [11]);
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK").catch(() => undefined);
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
