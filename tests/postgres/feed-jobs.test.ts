import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { PostgresAdmin } from "../../src/infra/db/admin";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { createFeedAnchorSigner } from "../../src/infra/security/anchor";
import { feedJobHandlers } from "../../src/server/catalog/feed-http";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const base = (asnId: string) =>
  `https://catalog.example/api/manage/asns/${asnId}/feed-jobs`;
const cookie = (token: string) => ({ cookie: `geofeed_pg_session=${token}` });
const secret = "anchor-secret-for-tests-only-0123456789";

type JobView = {
  id: string;
  state: string;
  deadlineAt: string;
  receivedAt: string;
  failureCode: string | null;
  versionId: string | null;
};

type AnchorView = {
  anchor: string;
  serverTime: string;
  expiresAt: string;
  ttlMs: number;
  remainingBudgetMs: number;
};

test("PostgreSQL feed jobs", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-feed-jobs-"));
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
    name = await testSchema(admin, "feed_jobs_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const { user, record, full, prefix: addPrefix } = catalogRows(admin, store);
    const jobs = new PostgresFeedJobs(store);
    const queue = new PostgresFeedQueue(pool);
    const prefixes = new PostgresPrefixes(store);
    const adminStore = new PostgresAdmin(store);
    const anchors = createFeedAnchorSigner(secret);
    const files = new FileFeedStore(storage);
    // The limiter has its own suite (rate-limit-tasks); here every click passes.
    const limiter = { admit: async () => 0, charge: async () => {} };
    const handlers = feedJobHandlers(() => ({
      jobs,
      anchors,
      origin,
      limiter,
    }));
    // The anonymous read is part of every assertion below: a save that changed
    // the feed would be visible in the bytes the public link serves.
    const publication = publicationHandlers(() => ({
      feeds: new PostgresPublication(pool!),
      files,
    }));

    const anchorRequest = (asnId: string, token?: string) =>
      new Request(base(asnId) + "/anchor", {
        headers: token ? cookie(token) : {},
      });
    const createRequest = (
      asnId: string,
      body: unknown,
      options: {
        token?: string;
        origin?: string | null;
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
      return new Request(base(asnId), {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    };
    const jobRequest = (
      asnId: string,
      jobId: string,
      options: { token?: string } = {},
    ) =>
      new Request(`${base(asnId)}/${jobId}`, {
        headers: options.token ? cookie(options.token) : {},
      });

    async function freshAnchor(
      asnId: string,
      token: string,
    ): Promise<AnchorView> {
      const response = await handlers.anchor(
        anchorRequest(asnId, token),
        asnId,
      );
      assert.equal(response.status, 200);
      return ((await response.json()) as { data: AnchorView }).data;
    }
    const create = async (
      asnId: string,
      token: string,
      anchor?: string,
      key = randomUUID(),
    ) => {
      const tokenValue = anchor ?? (await freshAnchor(asnId, token)).anchor;
      const response = await handlers.create(
        createRequest(
          asnId,
          { idempotencyKey: key, anchor: tokenValue },
          { token },
        ),
        asnId,
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          code: number | string;
          data?: { job?: JobView };
        },
      };
    };
    const count = async (asnId?: string) =>
      Number(
        (
          await admin.query(
            `SELECT count(*)::int AS n FROM feed_jobs${asnId ? " WHERE user_asn_id=$1" : ""}`,
            asnId ? [asnId] : [],
          )
        ).rows[0].n,
      );
    // The worker claims the runnable job with the most budget left across every
    // record, so tests that exercise the queue isolate themselves by closing
    // what earlier cases left pending.
    const drainQueue = () =>
      admin.query(
        `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
           finished_at=clock_timestamp(), lease_until=NULL
         WHERE state IN ('queued', 'running')`,
      );
    // The exact version the record publishes right now: `null` means the link
    // has never been published, which is a different fact from "some version".
    const pointer = async (asnId: string): Promise<string | null> =>
      (
        await admin.query(
          "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
          [asnId],
        )
      ).rows[0]?.version_id ?? null;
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
    // What the record has published, and its revision: the facts an audit insert
    // that fails must leave exactly as they were.
    const publishedState = async (asnId: string) =>
      (
        await admin.query(
          `SELECT a.revision,
                  (SELECT version_id FROM feed_pointers WHERE user_asn_id = a.id) AS pointer,
                  (SELECT count(*)::int FROM feed_versions WHERE user_asn_id = a.id) AS versions
             FROM user_asns a WHERE a.id = $1`,
          [asnId],
        )
      ).rows[0];
    // Runs one click for this record all the way to its finish, writing the file
    // the worker would have written. Returns the version the job committed.
    async function publish(asnId: string, csv: string): Promise<string> {
      const { body } = await create(asnId, token);
      const job = body.data?.job;
      assert.ok(job, "the click was not accepted");
      const claim = await queue.claim();
      assert.ok(claim, "the job was not claimable");
      assert.equal(claim.id, job.id);
      const bytes = Buffer.from(csv, "utf8");
      const versionId = randomUUID();
      await files.writeFeedVersion(versionId, bytes);
      assert.equal(
        await queue.complete(claim, {
          id: versionId,
          contentSha256: createHash("sha256").update(bytes).digest("hex"),
          byteSize: bytes.byteLength,
          lineCount: csv.split("\r\n").filter(Boolean).length,
        }),
        "ok",
      );
      return versionId;
    }

    const owner = await user();
    const other = await user();
    const token = await full(owner);
    const otherToken = await full(other);
    const asn = await record(owner, 64500);
    const second = await record(owner, 64501);
    const foreign = await record(other, 64500);

    await t.test(
      "the anchor carries server time, its TTL and the click budget",
      async () => {
        const response = await handlers.anchor(
          anchorRequest(asn.id, token),
          asn.id,
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const { code, data } = (await response.json()) as {
          code: number;
          data: AnchorView;
        };
        assert.equal(code, 0);
        assert.equal(data.remainingBudgetMs, 60_000);
        assert.ok(data.ttlMs > 0 && data.ttlMs < data.remainingBudgetMs);
        const serverTime = Date.parse(data.serverTime);
        assert.ok(Number.isFinite(serverTime));
        assert.equal(
          Date.parse(data.expiresAt) - serverTime,
          data.ttlMs,
          "the expiry is the server instant plus its TTL",
        );
        // The anchor is the server's own instant, so it can never be far ahead
        // of the database clock that will compute the deadline.
        const drift = Math.abs(
          Number(
            (
              await admin.query(
                "SELECT extract(epoch FROM clock_timestamp() - $1::timestamptz) * 1000 AS ms",
                [data.serverTime],
              )
            ).rows[0].ms,
          ),
        );
        assert.ok(drift < 5_000, `anchor drift ${drift} ms`);
        assert.equal(anchors.verify(data.anchor)?.getTime(), serverTime);
      },
    );

    await t.test(
      "the anchor is refused without a session or for an unowned record",
      async () => {
        const anonymous = await handlers.anchor(anchorRequest(asn.id), asn.id);
        assert.equal(anonymous.status, 401);
        assert.equal(anonymous.headers.get("cache-control"), "no-store");
        assert.equal((await anonymous.json()).code, "unauthenticated");

        const stranger = await handlers.anchor(
          anchorRequest(foreign.id, token),
          foreign.id,
        );
        assert.equal(stranger.status, 404);
        assert.equal((await stranger.json()).code, "not_found");
        const missing = await handlers.anchor(
          anchorRequest(randomUUID(), token),
          randomUUID(),
        );
        assert.equal(missing.status, 404);
        assert.equal((await missing.json()).code, "not_found");
      },
    );

    await t.test(
      "a fresh anchor creates one job with the receipt time plus 60 seconds",
      async () => {
        await drainQueue();
        const { status, body } = await create(asn.id, token);
        assert.equal(status, 202, JSON.stringify(body));
        assert.equal(body.code, 0);
        const job = body.data?.job;
        assert.ok(job);
        const row = (
          await admin.query(
            `SELECT id, state, attempts, failure_code, version_id, deadline_at,
                    deadline_at > clock_timestamp() AS in_future,
                    (deadline_at - received_at) = interval '60 seconds' AS exact
               FROM feed_jobs WHERE id=$1`,
            [job.id],
          )
        ).rows[0];
        assert.equal(row.state, "queued");
        assert.equal(Number(row.attempts), 0);
        assert.equal(row.failure_code, null);
        assert.equal(row.version_id, null);
        // The budget is exactly 60 seconds from receipt, and it is still ahead
        // of the database clock when the click returns.
        assert.equal(row.exact, true);
        assert.equal(row.in_future, true);
        assert.equal(job.state, "queued");
        assert.equal(job.failureCode, null);
        // The response carries the database's own instant, not a copy computed
        // in the web process.
        assert.equal(
          Date.parse(job.deadlineAt),
          (row.deadline_at as Date).getTime(),
        );
        assert.equal(await count(asn.id), 1);
      },
    );

    await t.test(
      "the same key returns the same job and never extends the deadline",
      async () => {
        await drainQueue();
        const key = randomUUID();
        const first = await create(asn.id, token, undefined, key);
        const original = first.body.data?.job;
        assert.ok(original);
        const before = (
          await admin.query("SELECT deadline_at FROM feed_jobs WHERE id=$1", [
            original.id,
          ])
        ).rows[0].deadline_at as Date;
        // A second click with a fresh anchor, a different deadline and the same
        // key must still answer the original row.
        await new Promise((resolve) => setTimeout(resolve, 30));
        const again = await create(asn.id, token, undefined, key);
        assert.equal(again.status, 202);
        assert.equal(again.body.data?.job?.id, original.id);
        assert.equal(again.body.data?.job?.deadlineAt, original.deadlineAt);
        const after = (
          await admin.query("SELECT deadline_at FROM feed_jobs WHERE id=$1", [
            original.id,
          ])
        ).rows[0].deadline_at as Date;
        assert.equal(after.getTime(), before.getTime());
        // One row for this key, however often it is submitted.
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1 AND idempotency_key=$2",
                [asn.id, key],
              )
            ).rows[0].n,
          ),
          1,
        );
      },
    );

    await t.test(
      "a different key joins the job already in flight",
      async () => {
        await drainQueue();
        const joined = await record(owner, 64550);
        const first = await create(joined.id, token);
        const original = first.body.data?.job;
        assert.ok(original);
        // A second click is a different key, so idempotency cannot answer it;
        // the single-flight index makes it join the queued job instead.
        const second = await create(joined.id, token);
        assert.equal(second.status, 202);
        assert.equal(second.body.data?.job?.id, original.id);
        assert.equal(second.body.data?.job?.deadlineAt, original.deadlineAt);
        assert.equal(await count(joined.id), 1);
        // Once that job is terminal, a new click starts a new one.
        await admin.query(
          `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
             finished_at=clock_timestamp(), lease_until=NULL WHERE id=$1`,
          [original.id],
        );
        const third = await create(joined.id, token);
        assert.equal(third.status, 202);
        assert.notEqual(third.body.data?.job?.id, original.id);
        assert.equal(await count(joined.id), 2);
      },
    );

    await t.test(
      "a click after the deadline starts new work, never the expired job",
      async () => {
        await drainQueue();
        const expiredOn = await record(owner, 64563);
        const first = await create(expiredOn.id, token);
        const expired = first.body.data?.job;
        assert.ok(expired);
        // The deadline passes while the job still sits `queued`: no poll and no
        // sweep has touched it. Joining it would answer with work that can only
        // fail, so the click must end it and start a new one.
        await admin.query(
          `UPDATE feed_jobs SET
             received_at = clock_timestamp() - interval '61 seconds',
             deadline_at = clock_timestamp() - interval '1 second'
           WHERE id=$1`,
          [expired.id],
        );
        const second = await create(expiredOn.id, token);
        assert.equal(second.status, 202);
        assert.notEqual(second.body.data?.job?.id, expired.id);
        assert.equal(second.body.data?.job?.state, "queued");
        const row = (
          await admin.query(
            "SELECT state, failure_code, finished_at FROM feed_jobs WHERE id=$1",
            [expired.id],
          )
        ).rows[0];
        assert.equal(row.state, "failed");
        assert.equal(row.failure_code, "deadline_exceeded");
        assert.ok(row.finished_at instanceof Date);
        assert.equal(await count(expiredOn.id), 2);
      },
    );

    await t.test(
      "the answered job carries the database's instant, not this process's",
      async () => {
        await drainQueue();
        const clocked = await record(owner, 64564);
        const { job, now } = await jobs.enqueue(
          token,
          clocked.id,
          randomUUID(),
        );
        const row = (
          await admin.query(
            "SELECT received_at, deadline_at FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        // Same transaction, same clock: `now` comes after the receipt instant it
        // was written with and before the deadline computed from it.
        assert.ok(now.getTime() >= (row.received_at as Date).getTime());
        assert.ok(now.getTime() <= (row.deadline_at as Date).getTime());
        // And the HTTP surface judges the effective state with it: a `new Date()`
        // here would compare the deadline against a clock that never computed it.
        const source = readFileSync("src/server/catalog/feed-http.ts", "utf8");
        assert.match(source, /jobView\(job\.job, job\.now\)/);
        assert.doesNotMatch(source, /jobView\([^)]*new Date\(\)/);
      },
    );

    await t.test(
      "a key reused on another ASN is refused and creates no job",
      async () => {
        const key = randomUUID();
        const first = await create(asn.id, token, undefined, key);
        assert.equal(first.status, 202);
        const before = await count(second.id);
        const reused = await create(second.id, token, undefined, key);
        assert.equal(reused.status, 400);
        assert.equal(reused.body.code, "invalid_request");
        assert.equal(await count(second.id), before);
      },
    );

    await t.test(
      "stale and forged anchors are refused before any row exists",
      async () => {
        const stale = anchors.issue(new Date(Date.now() - 20_000));
        const staleResult = await create(second.id, token, stale);
        assert.equal(staleResult.status, 409);
        assert.equal(staleResult.body.code, "stale_anchor");
        const foreignSecret = createFeedAnchorSigner(
          "other-anchor-secret-0123456789abcdef",
        );
        const forged = foreignSecret.issue(new Date());
        const forgedResult = await create(second.id, token, forged);
        assert.equal(forgedResult.status, 409);
        assert.equal(forgedResult.body.code, "stale_anchor");
        const garbage = await create(second.id, token, "1700000000000.zzzz");
        assert.equal(garbage.status, 400);
        assert.equal(await count(second.id), 0);
      },
    );

    await t.test(
      "a cross-site or oversize write is rejected before any row",
      async () => {
        const anchor = (await freshAnchor(second.id, token)).anchor;
        const wrongOrigin = await handlers.create(
          createRequest(
            second.id,
            { idempotencyKey: randomUUID(), anchor },
            { token, origin: "https://evil.example" },
          ),
          second.id,
        );
        assert.equal(wrongOrigin.status, 403);
        assert.equal((await wrongOrigin.json()).code, "origin_not_allowed");
        const noOrigin = await handlers.create(
          createRequest(
            second.id,
            { idempotencyKey: randomUUID(), anchor },
            { token, origin: null },
          ),
          second.id,
        );
        assert.equal(noOrigin.status, 403);
        const oversize = await handlers.create(
          createRequest(
            second.id,
            JSON.stringify({
              idempotencyKey: randomUUID(),
              anchor,
              padding: "x".repeat(9_000),
            }),
            { token },
          ),
          second.id,
        );
        assert.equal(oversize.status, 413);
        assert.equal(await count(second.id), 0);
      },
    );

    await t.test(
      "malformed bodies are one 400 and never reach the store",
      async () => {
        const anchor = (await freshAnchor(second.id, token)).anchor;
        const cases: unknown[] = [
          {},
          { idempotencyKey: randomUUID() },
          { anchor },
          { idempotencyKey: "short", anchor },
          { idempotencyKey: randomUUID(), anchor, extra: 1 },
          { idempotencyKey: 42, anchor },
          { idempotencyKey: randomUUID(), anchor: 42 },
          { idempotencyKey: `${randomUUID()} `, anchor },
        ];
        for (const body of cases) {
          const response = await handlers.create(
            createRequest(second.id, body, { token }),
            second.id,
          );
          assert.equal(response.status, 400, JSON.stringify(body));
          assert.equal((await response.json()).code, "invalid_request");
        }
        const notJson = await handlers.create(
          createRequest(second.id, "not json", {
            token,
            contentType: "text/plain",
          }),
          second.id,
        );
        assert.equal(notJson.status, 400);
        assert.equal(await count(second.id), 0);
      },
    );

    await t.test(
      "a foreign record cannot be enqueued for and leaks no id",
      async () => {
        // The anchor comes from a record this account owns: the anchor route
        // itself refuses the foreign id, which is checked separately.
        const anchor = (await freshAnchor(asn.id, token)).anchor;
        const { status, body } = await create(foreign.id, token, anchor);
        assert.equal(status, 404);
        assert.equal(body.code, "not_found");
        const unknown = await create(randomUUID(), token, anchor);
        assert.equal(unknown.status, 404);
        assert.equal(unknown.body.code, "not_found");
        assert.equal(await count(foreign.id), 0);
        // The same record is normal for its actual owner.
        const owned = await create(foreign.id, otherToken);
        assert.equal(owned.status, 202);
        assert.equal(await count(foreign.id), 1);
      },
    );

    await t.test(
      "a record under a moderation block cannot enqueue at all",
      async () => {
        await drainQueue();
        const blocked = await record(owner, 64565);
        await admin.query(
          "UPDATE user_asns SET moderation_block = true WHERE id=$1",
          [blocked.id],
        );
        // The finish would refuse this job, so the click must not start one: the
        // enqueue asks the same authority the public read and the restore ask.
        const response = await create(blocked.id, token);
        assert.equal(response.status, 404);
        assert.equal(response.body.code, "not_found");
        assert.equal(await count(blocked.id), 0);
        // Lifting the block makes the same click work, which proves the refusal
        // came from the record's state and not from the record.
        await admin.query(
          "UPDATE user_asns SET moderation_block = false WHERE id=$1",
          [blocked.id],
        );
        assert.equal((await create(blocked.id, token)).status, 202);
      },
    );

    await t.test("polling reports the job's state and deadline", async () => {
      await drainQueue();
      const { body } = await create(asn.id, token);
      const job = body.data?.job;
      assert.ok(job);
      const response = await handlers.read(
        jobRequest(asn.id, job.id, { token }),
        asn.id,
        job.id,
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const payload = (await response.json()) as {
        code: number;
        data: { job: JobView };
      };
      assert.equal(payload.code, 0);
      assert.equal(payload.data.job.id, job.id);
      assert.equal(payload.data.job.state, "queued");
      assert.equal(payload.data.job.deadlineAt, job.deadlineAt);
      assert.equal(payload.data.job.failureCode, null);
    });

    await t.test(
      "a reloaded page finds the record's job still in flight",
      async () => {
        await drainQueue();
        const ask = async (asnId: string, as: string | undefined = token) => {
          const response = await handlers.active(
            new Request(base(asnId), { headers: as ? cookie(as) : {} }),
            asnId,
          );
          return {
            status: response.status,
            cache: response.headers.get("cache-control"),
            body: (await response.json()) as {
              code: number | string;
              data?: { job: JobView | null; serverTime: string };
            },
          };
        };
        const idle = await ask(asn.id);
        assert.equal(idle.status, 200);
        assert.equal(idle.cache, "no-store");
        assert.equal(idle.body.data?.job, null);
        assert.ok(
          Number.isFinite(Date.parse(idle.body.data?.serverTime ?? "")),
        );

        const { body } = await create(asn.id, token);
        const job = body.data?.job;
        assert.ok(job);
        const busy = await ask(asn.id);
        assert.equal(busy.body.data?.job?.id, job.id);
        assert.equal(busy.body.data?.job?.state, "queued");
        assert.equal(busy.body.data?.job?.deadlineAt, job.deadlineAt);

        // Another account's record, or none at all, learns nothing.
        assert.equal((await ask(asn.id, otherToken)).status, 404);
        assert.equal((await ask(asn.id, "")).status, 401);

        // A finished job is no longer in flight.
        await drainQueue();
        assert.equal((await ask(asn.id)).body.data?.job, null);

        // Nor is one past its deadline, even before anything swept it.
        const late = (await create(asn.id, token)).body.data?.job;
        assert.ok(late);
        await admin.query(
          `UPDATE feed_jobs SET deadline_at = received_at + interval '1 millisecond'
           WHERE id = $1`,
          [late.id],
        );
        assert.equal((await ask(asn.id)).body.data?.job, null);
        await drainQueue();
      },
    );

    await t.test(
      "a foreign, unknown or mismatched job is one identical 404",
      async () => {
        await drainQueue();
        const { body } = await create(asn.id, token);
        const mine = body.data?.job;
        assert.ok(mine);
        const responses = [
          await handlers.read(
            jobRequest(foreign.id, mine.id, { token }),
            foreign.id,
            mine.id,
          ),
          await handlers.read(
            jobRequest(asn.id, randomUUID(), { token }),
            asn.id,
            randomUUID(),
          ),
          await handlers.read(
            jobRequest(foreign.id, mine.id, { token: otherToken }),
            foreign.id,
            mine.id,
          ),
          await handlers.read(
            jobRequest(asn.id, mine.id, { token: otherToken }),
            asn.id,
            mine.id,
          ),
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
        const malformed = await handlers.read(
          jobRequest(asn.id, "not-a-uuid", { token }),
          asn.id,
          "not-a-uuid",
        );
        assert.equal(malformed.status, 400);
      },
    );

    await t.test(
      "a poll after the deadline fails the job and persists it",
      async () => {
        await drainQueue();
        const { body } = await create(asn.id, token);
        const job = body.data?.job;
        assert.ok(job);
        // The SQL clock is rewritten, not the deadline arithmetic: received_at
        // moves back with it so the 60-second CHECK still holds.
        await admin.query(
          `UPDATE feed_jobs SET
             received_at = clock_timestamp() - interval '61 seconds',
             deadline_at = clock_timestamp() - interval '1 second'
           WHERE id=$1`,
          [job.id],
        );
        const response = await handlers.read(
          jobRequest(asn.id, job.id, { token }),
          asn.id,
          job.id,
        );
        assert.equal(response.status, 200);
        const payload = (await response.json()) as { data: { job: JobView } };
        assert.equal(payload.data.job.state, "failed");
        assert.equal(payload.data.job.failureCode, "deadline_exceeded");
        const row = (
          await admin.query(
            "SELECT state, failure_code, finished_at, lease_until FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(row.state, "failed");
        assert.equal(row.failure_code, "deadline_exceeded");
        assert.ok(row.finished_at instanceof Date);
        assert.equal(row.lease_until, null);
      },
    );

    await t.test("a job born late is swept, never claimed", async () => {
      await drainQueue();
      const { body } = await create(asn.id, token);
      const job = body.data?.job;
      assert.ok(job);
      await admin.query(
        `UPDATE feed_jobs SET
             received_at = clock_timestamp() - interval '61 seconds',
             deadline_at = clock_timestamp() - interval '1 second'
           WHERE id=$1`,
        [job.id],
      );
      // Nothing runnable is left, because the only pending job is expired.
      assert.equal(await queue.claim(), null);
      const row = (
        await admin.query(
          "SELECT state, failure_code FROM feed_jobs WHERE id=$1",
          [job.id],
        )
      ).rows[0];
      assert.equal(row.state, "failed");
      assert.equal(row.failure_code, "deadline_exceeded");
    });

    // Places a job on the database clock: received `agoMs` before now, with the
    // full budget from there, as if it had been clicked that long ago.
    const receivedAgo = (jobId: string, agoMs: number) =>
      admin.query(
        `UPDATE feed_jobs SET
           received_at = clock_timestamp() - make_interval(secs => $2::double precision),
           deadline_at = clock_timestamp() - make_interval(secs => $2::double precision)
                         + interval '60 seconds'
         WHERE id=$1`,
        [jobId, agoMs / 1000],
      );

    await t.test(
      "in a backlog the claim takes the job with the most budget left first",
      async () => {
        await drainQueue();
        const queued: string[] = [];
        // Received at t, t+5 s and t+10 s, in that order.
        for (const [asNumber, agoMs] of [
          [64630, 20_000],
          [64631, 15_000],
          [64632, 10_000],
        ]) {
          const target = await record(owner, asNumber);
          const { body } = await create(target.id, token);
          const job = body.data?.job;
          assert.ok(job);
          await receivedAgo(job.id, agoMs);
          queued.push(job.id);
        }
        const order: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const claim = await queue.claim();
          assert.ok(claim);
          order.push(claim.id);
        }
        assert.deepEqual(order, [...queued].reverse());
        assert.equal(await queue.claim(), null);
        await drainQueue();
      },
    );

    await t.test(
      "a lapsed lease waits behind a later deadline and stays claimable",
      async () => {
        await drainQueue();
        const lapsedRecord = await record(owner, 64633);
        const freshRecord = await record(owner, 64634);
        const lapsedJob = (await create(lapsedRecord.id, token)).body.data?.job;
        assert.ok(lapsedJob);
        const first = await queue.claim();
        assert.ok(first);
        assert.equal(first.id, lapsedJob.id);
        // The worker that held it stopped renewing 20 s into the budget.
        await receivedAgo(lapsedJob.id, 20_000);
        await admin.query(
          "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
          [lapsedJob.id],
        );
        const freshJob = (await create(freshRecord.id, token)).body.data?.job;
        assert.ok(freshJob);
        const next = await queue.claim();
        assert.ok(next);
        assert.equal(next.id, freshJob.id, "the later deadline goes first");
        const reclaimed = await queue.claim();
        assert.ok(reclaimed);
        assert.equal(reclaimed.id, lapsedJob.id);
        assert.equal(reclaimed.attempts, 2);
        assert.equal(await queue.claim(), null);
        await drainQueue();
      },
    );

    await t.test(
      "the claim's candidate scan narrows by deadline through the index",
      async () => {
        // The claim's candidate scan, as `PostgresFeedQueue.claim` runs it. The
        // suite's table is tiny, so a full scan and a sort are switched off for
        // this one transaction: the question is whether the index can serve the
        // scan in deadline order, not what the planner picks for a few rows.
        await admin.query("BEGIN");
        try {
          await admin.query("SET LOCAL enable_seqscan = off");
          await admin.query("SET LOCAL enable_bitmapscan = off");
          await admin.query("SET LOCAL enable_sort = off");
          const plan = (
            await admin.query<{ "QUERY PLAN": string }>(
              `EXPLAIN SELECT id FROM feed_jobs
                WHERE deadline_at > statement_timestamp()
                  AND state IN ('queued', 'running')
                  AND (state = 'queued' OR lease_until <= clock_timestamp())
                ORDER BY deadline_at DESC, id
                FOR UPDATE SKIP LOCKED
                LIMIT 1`,
            )
          ).rows
            .map((row) => row["QUERY PLAN"])
            .join("\n");
          assert.match(plan, /feed_jobs_deadline_active_idx/, plan);
          // The deadline comparison is an index condition, not a filter: the
          // index narrows the scan instead of only supplying the order.
          assert.match(
            plan,
            /Index Cond: \(deadline_at > statement_timestamp\(\)\)/,
            plan,
          );
        } finally {
          await admin.query("ROLLBACK");
        }
      },
    );

    await t.test(
      "a claim takes a lease and a stale attempt cannot finish",
      async () => {
        await drainQueue();
        const { body } = await create(asn.id, token);
        const job = body.data?.job;
        assert.ok(job);
        const first = await queue.claim();
        assert.ok(first);
        assert.equal(first.id, job.id);
        assert.equal(first.attempts, 1);
        const claimed = (
          await admin.query(
            "SELECT state, lease_until, deadline_at, started_at FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(claimed.state, "running");
        assert.ok(claimed.lease_until instanceof Date);
        // The lease is a short window inside the budget, not the deadline: it is
        // what makes a killed worker's job claimable again long before the job
        // itself ends.
        assert.ok(
          claimed.lease_until.getTime() < claimed.deadline_at.getTime(),
          "the lease ends before the deadline",
        );
        const leaseMs =
          claimed.lease_until.getTime() - claimed.started_at.getTime();
        assert.ok(
          leaseMs > 5_000 && leaseMs < 20_000,
          `the lease is about a fifth of the budget, got ${leaseMs} ms`,
        );
        assert.ok(claimed.started_at instanceof Date);
        // A second claim while the lease is live is impossible.
        assert.equal(await queue.claim(), null);
        // The owning attempt renews its own lease, never past the deadline.
        const renewed = await queue.renew(first);
        assert.ok(renewed instanceof Date);
        assert.equal(renewed.getTime() <= first.deadlineAt.getTime(), true);
        assert.ok(renewed.getTime() > claimed.lease_until.getTime());
        // Expire the lease the way a crashed worker would.
        await admin.query(
          "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
          [job.id],
        );
        // An expired attempt cannot revive its own lease: the job is up for
        // reclaim, and renewing it would hand back the work the reclaim exists
        // to move on.
        assert.equal(await queue.renew(first), null);
        const second = await queue.claim();
        assert.ok(second);
        assert.equal(second.id, job.id);
        assert.equal(second.attempts, 2);
        assert.equal(await queue.renew(first), null);
        assert.ok((await queue.renew(second)) instanceof Date);
        const swallowed = await queue.complete(first, {
          id: randomUUID(),
          contentSha256: "0".repeat(64),
          byteSize: 1,
          lineCount: 1,
        });
        assert.equal(swallowed, "lost");
        assert.equal(await queue.fail(first, "generation_failed"), false);
        // The stale attempt wrote nothing, and the live one still owns the job.
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [asn.id],
              )
            ).rows[0].n,
          ),
          0,
        );
        assert.equal(await queue.fail(second, "generation_failed"), true);
        const row = (
          await admin.query(
            "SELECT state, failure_code, attempts FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(row.state, "failed");
        assert.equal(row.failure_code, "generation_failed");
        assert.equal(Number(row.attempts), 2);
      },
    );

    await t.test(
      "a completed job publishes one successful version and points at it",
      async () => {
        await drainQueue();
        const publisher = await record(owner, 64570);
        const { body } = await create(publisher.id, token);
        const job = body.data?.job;
        assert.ok(job);
        const claim = await queue.claim();
        assert.ok(claim);
        assert.equal(claim.id, job.id);
        const versionId = randomUUID();
        const bytes = Buffer.from(
          "203.0.113.0/24,US,US-CA,San Jose,\r\n",
          "utf8",
        );
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        await files.writeFeedVersion(versionId, bytes);
        // Before the finish there is nothing to serve: the bytes exist but no
        // version row and no pointer do, so the link answers as unpublished.
        assert.equal(await pointer(publisher.id), null);
        assert.equal(
          await new PostgresPublication(pool!).currentFeed(publisher.publicId),
          null,
        );
        assert.equal(
          await queue.complete(claim, {
            id: versionId,
            contentSha256: sha256,
            byteSize: bytes.byteLength,
            lineCount: 1,
          }),
          "ok",
        );
        const row = (
          await admin.query(
            "SELECT state, version_id, finished_at, lease_until FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(row.state, "succeeded");
        assert.equal(row.version_id, versionId);
        assert.ok(row.finished_at instanceof Date);
        assert.equal(row.lease_until, null);
        const version = (
          await admin.query(
            "SELECT version, state, content_sha256, byte_size, line_count FROM feed_versions WHERE id=$1",
            [versionId],
          )
        ).rows[0];
        assert.equal(version.version, 1);
        // The version is servable in the same commit that named it: no `staged`
        // row survives, and the first publish creates the pointer row.
        assert.equal(version.state, "successful");
        assert.equal(version.content_sha256, sha256);
        assert.equal(Number(version.byte_size), bytes.byteLength);
        assert.equal(Number(version.line_count), 1);
        assert.equal(await pointer(publisher.id), versionId);
        // The public read resolves the pointer and serves exactly these bytes.
        const feed = await new PostgresPublication(pool!).currentFeed(
          publisher.publicId,
        );
        assert.ok(feed);
        assert.equal(feed.versionId, versionId);
        assert.equal(feed.contentSha256, sha256);
        const served = await files.readFeedVersion(versionId);
        assert.ok(served);
        assert.equal(Buffer.from(served).equals(bytes), true);
        // Polling shows the finished job and the version it produced.
        const polled = (await (
          await handlers.read(
            jobRequest(publisher.id, job.id, { token }),
            publisher.id,
            job.id,
          )
        ).json()) as { data: { job: JobView } };
        assert.equal(polled.data.job.state, "succeeded");
        assert.equal(polled.data.job.versionId, versionId);
        // A second completion for the same claim cannot run twice, and cannot
        // move the pointer to the version it would have written.
        const lateId = randomUUID();
        assert.equal(
          await queue.complete(claim, {
            id: lateId,
            contentSha256: sha256,
            byteSize: bytes.byteLength,
            lineCount: 1,
          }),
          "lost",
        );
        assert.equal(await pointer(publisher.id), versionId);
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [publisher.id],
              )
            ).rows[0].n,
          ),
          1,
        );
      },
    );

    await t.test(
      "a second success moves the pointer and leaves the old version whole",
      async () => {
        await drainQueue();
        const replacement = await record(owner, 64580);
        const firstCsv = "198.51.100.0/24,US,US-NY,New York,10001\r\n";
        const secondCsv = "203.0.113.0/24,US,US-CA,San Jose,95101\r\n";
        const first = await publish(replacement.id, firstCsv);
        const before = await new PostgresPublication(pool!).currentFeed(
          replacement.publicId,
        );
        assert.ok(before);
        assert.equal(before.versionId, first);
        const second = await publish(replacement.id, secondCsv);
        // Replacing is one pointer write: the record still has exactly one.
        assert.equal(await pointer(replacement.id), second);
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id=$1",
                [replacement.id],
              )
            ).rows[0].n,
          ),
          1,
        );
        // Both versions stay `successful` so 3.4 can restore the older one by
        // pointing at it, and the older file still holds its own bytes.
        const rows = (
          await admin.query(
            "SELECT id, version, state FROM feed_versions WHERE user_asn_id=$1 ORDER BY version",
            [replacement.id],
          )
        ).rows;
        assert.deepEqual(
          rows.map((version) => [Number(version.version), version.state]),
          [
            [1, "successful"],
            [2, "successful"],
          ],
        );
        assert.equal(rows[0].id, first);
        assert.equal(rows[1].id, second);
        const oldBytes = await files.readFeedVersion(first);
        assert.ok(oldBytes);
        assert.equal(Buffer.from(oldBytes).toString(), firstCsv);
        const after = await new PostgresPublication(pool!).currentFeed(
          replacement.publicId,
        );
        assert.ok(after);
        assert.equal(after.versionId, second);
        const newBytes = await files.readFeedVersion(second);
        assert.ok(newBytes);
        assert.equal(Buffer.from(newBytes).toString(), secondCsv);
      },
    );

    await t.test(
      "a refused finish leaves the pointer and the served bytes alone",
      async () => {
        await drainQueue();
        const guarded = await record(owner, 64590);
        const csv = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\r\n";
        const published = await publish(guarded.id, csv);
        const servedBefore = Buffer.from(
          (await files.readFeedVersion(published))!,
        );
        const attempt = () => ({
          id: randomUUID(),
          contentSha256: "0".repeat(64),
          byteSize: 1,
          lineCount: 1,
        });
        // Every refusal is asserted against the same three facts: the exact
        // pointer, the version count and the bytes the link serves.
        const unchanged = async (label: string) => {
          assert.equal(await pointer(guarded.id), published, label);
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                  [guarded.id],
                )
              ).rows[0].n,
            ),
            1,
            label,
          );
          const feed = await new PostgresPublication(pool!).currentFeed(
            guarded.publicId,
          );
          assert.ok(feed, label);
          assert.equal(feed.versionId, published, label);
          const served = await files.readFeedVersion(published);
          assert.ok(served, label);
          assert.equal(Buffer.from(served).equals(servedBefore), true, label);
          // Only the publish above is in the trail: a refusal writes no row.
          assert.equal((await feedAudits(guarded.id)).length, 1, label);
        };

        {
          // Deadline passed while the worker was running: the finish is `lost`.
          const { body } = await create(guarded.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const claim = await queue.claim();
          assert.ok(claim);
          await admin.query(
            `UPDATE feed_jobs SET
               received_at = clock_timestamp() - interval '61 seconds',
               deadline_at = clock_timestamp() - interval '1 second'
             WHERE id=$1`,
            [job.id],
          );
          assert.equal(await queue.complete(claim, attempt()), "lost");
          await queue.sweep();
          const row = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(row.state, "failed");
          assert.equal(row.failure_code, "deadline_exceeded");
          assert.equal(row.version_id, null);
          await unchanged("deadline");
        }

        {
          // Lost fence: another attempt took the job over.
          const { body } = await create(guarded.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const stale = await queue.claim();
          assert.ok(stale);
          await admin.query(
            "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [job.id],
          );
          const fresh = await queue.claim();
          assert.ok(fresh);
          assert.equal(await queue.complete(stale, attempt()), "lost");
          await unchanged("lost");
          assert.equal(await queue.fail(fresh, "generation_failed"), true);
        }

        {
          // Record re-annotated mid-run: the result is `stale`, not publishable.
          const { body } = await create(guarded.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const claim = await queue.claim();
          assert.ok(claim);
          await admin.query(
            "UPDATE user_asns SET revision = revision + 1 WHERE id=$1",
            [guarded.id],
          );
          assert.equal(await queue.complete(claim, attempt()), "stale");
          // A stale finish has its own failure code: the feed was fine, and
          // publishing again includes the change.
          assert.equal(await queue.fail(claim, "stale"), true);
          assert.equal(
            (
              await admin.query(
                "SELECT failure_code FROM feed_jobs WHERE id=$1",
                [job.id],
              )
            ).rows[0].failure_code,
            "stale",
          );
          await unchanged("stale");
        }

        {
          // Owner disabled mid-run: also `stale`, and still nothing published.
          const { body } = await create(guarded.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const claim = await queue.claim();
          assert.ok(claim);
          await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
            owner,
          ]);
          assert.equal(await queue.complete(claim, attempt()), "stale");
          await admin.query("UPDATE users SET status='active' WHERE id=$1", [
            owner,
          ]);
          assert.equal(await queue.fail(claim, "stale"), true);
          assert.equal(
            (
              await admin.query(
                "SELECT failure_code FROM feed_jobs WHERE id=$1",
                [job.id],
              )
            ).rows[0].failure_code,
            "stale",
          );
          await unchanged("disabled");
        }

        {
          // Record placed under a moderation block mid-run: the public gate would
          // answer 404, so publishing would report a success the link cannot serve.
          const { body } = await create(guarded.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const claim = await queue.claim();
          assert.ok(claim);
          await admin.query(
            "UPDATE user_asns SET moderation_block = true WHERE id=$1",
            [guarded.id],
          );
          assert.equal(await queue.complete(claim, attempt()), "stale");
          assert.equal(await queue.fail(claim, "stale"), true);
          assert.equal(
            (
              await admin.query(
                "SELECT failure_code FROM feed_jobs WHERE id=$1",
                [job.id],
              )
            ).rows[0].failure_code,
            "stale",
          );
          // While blocked the gate hides the feed, so the unchanged-byte check
          // has to run after the block is lifted; the refusal already happened.
          assert.equal(
            await new PostgresPublication(pool!).currentFeed(guarded.publicId),
            null,
          );
          await admin.query(
            "UPDATE user_asns SET moderation_block = false WHERE id=$1",
            [guarded.id],
          );
          await unchanged("blocked");
        }
      },
    );

    await t.test(
      "every publish writes one audit row naming the version it replaced",
      async () => {
        await drainQueue();
        const audited = await record(owner, 64620);
        const csv = "203.0.113.0/24,US,US-CA,San Jose,\r\n";
        const first = await publish(audited.id, csv);
        const second = await publish(audited.id, csv);
        const jobOf = async (versionId: string) =>
          (
            await admin.query("SELECT id FROM feed_jobs WHERE version_id=$1", [
              versionId,
            ])
          ).rows[0].id as string;
        const row = async (
          versionId: string,
          version: number,
          previousVersionId: string | null,
        ) => ({
          actor_user_id: owner,
          target_user_id: owner,
          action: "publish_feed",
          metadata: {
            asnId: audited.id,
            asNumber: 64620,
            versionId,
            version,
            previousVersionId,
            jobId: await jobOf(versionId),
          },
        });
        assert.deepEqual(await feedAudits(audited.id), [
          await row(first, 1, null),
          await row(second, 2, first),
        ]);

        // The actor is the job's requester and the target the record's owner.
        // Every click today is the owner's own, so only direct SQL tells the two
        // apart.
        const { body } = await create(audited.id, token);
        assert.ok(body.data?.job);
        await admin.query(
          `UPDATE feed_jobs SET requested_by = $2,
                  requester_auth_version = (SELECT auth_version FROM users WHERE id = $2)
            WHERE id = $1`,
          [body.data.job.id, other],
        );
        const claim = await queue.claim();
        assert.ok(claim);
        assert.equal(claim.id, body.data.job.id);
        const third = randomUUID();
        assert.equal(
          await queue.complete(claim, {
            id: third,
            contentSha256: "0".repeat(64),
            byteSize: 1,
            lineCount: 1,
          }),
          "ok",
        );
        assert.deepEqual((await feedAudits(audited.id))[2], {
          ...(await row(third, 3, second)),
          actor_user_id: other,
        });
      },
    );

    await t.test(
      "a publish whose audit row cannot be written publishes nothing",
      async () => {
        await drainQueue();
        const audited = await record(owner, 64621);
        await publish(audited.id, "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\r\n");
        const before = await publishedState(audited.id);
        const { body } = await create(audited.id, token);
        assert.ok(body.data?.job);
        const claim = await queue.claim();
        assert.ok(claim);
        const attempt = {
          id: randomUUID(),
          contentSha256: "0".repeat(64),
          byteSize: 1,
          lineCount: 1,
        };
        await admin.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT test_publish_audit_failure CHECK (action <> 'publish_feed') NOT VALID",
        );
        try {
          await assert.rejects(
            queue.complete(claim, attempt),
            (error: { code?: string }) => error.code === "23514",
          );
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_publish_audit_failure",
          );
        }
        assert.deepEqual(await publishedState(audited.id), before);
        assert.equal((await feedAudits(audited.id)).length, 1);
        const row = (
          await admin.query(
            "SELECT state, version_id FROM feed_jobs WHERE id=$1",
            [claim.id],
          )
        ).rows[0];
        assert.deepEqual(row, { state: "running", version_id: null });
        assert.equal(await queue.fail(claim, "generation_failed"), true);
      },
    );

    await t.test(
      "a finish waits for an owner's save before it takes the record",
      async () => {
        await drainQueue();
        const contended = await record(owner, 64622);
        const { body } = await create(contended.id, token);
        assert.ok(body.data?.job);
        const claim = await queue.claim();
        assert.ok(claim);
        const versionId = randomUUID();
        // What an authorized save does: the users row first, then the record. The
        // save here changes nothing, so the finish goes all the way to its audit
        // row, whose foreign keys need the users row.
        const save = await pool!.connect();
        let finish: Promise<string> | undefined;
        try {
          await save.query("BEGIN");
          const savePid = (await save.query("SELECT pg_backend_pid() AS pid"))
            .rows[0].pid as number;
          await save.query("SELECT 1 FROM users WHERE id=$1 FOR UPDATE", [
            owner,
          ]);
          finish = queue.complete(claim, {
            id: versionId,
            contentSha256: "0".repeat(64),
            byteSize: 1,
            lineCount: 1,
          });
          // A failure is asserted where it is awaited, never as an unhandled one.
          finish.catch(() => undefined);
          const until = Date.now() + 5_000;
          let waiting = false;
          while (!waiting && Date.now() < until) {
            waiting =
              Number(
                (
                  await admin.query(
                    `SELECT count(*)::int AS n FROM pg_stat_activity
                      WHERE $1 = ANY(pg_blocking_pids(pid))`,
                    [savePid],
                  )
                ).rows[0].n,
              ) > 0;
            if (!waiting)
              await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(waiting, true, "the finish did not wait for the save");
          // Were the finish already holding the record, this would close the
          // cycle and one of the two would end with 40P01.
          await save.query("SELECT 1 FROM user_asns WHERE id=$1 FOR UPDATE", [
            contended.id,
          ]);
          await save.query("COMMIT");
        } finally {
          await save.query("ROLLBACK").catch(() => undefined);
          save.release();
        }
        assert.equal(await finish, "ok");
        assert.equal(await pointer(contended.id), versionId);
        assert.equal((await feedAudits(contended.id)).length, 1);
      },
    );

    await t.test(
      "the job records the authority it was accepted under",
      async () => {
        await drainQueue();
        const governed = await record(owner, 64560);
        const { body } = await create(governed.id, token);
        const job = body.data?.job;
        assert.ok(job);
        const row = (
          await admin.query(
            `SELECT j.requester_auth_version, j.owner_auth_version, j.record_revision,
                    u.auth_version, a.revision
               FROM feed_jobs j
               JOIN users u ON u.id = j.requested_by
               JOIN user_asns a ON a.id = j.user_asn_id
              WHERE j.id = $1`,
            [job.id],
          )
        ).rows[0];
        assert.equal(
          Number(row.requester_auth_version),
          Number(row.auth_version),
        );
        assert.equal(Number(row.owner_auth_version), Number(row.auth_version));
        assert.equal(Number(row.record_revision), Number(row.revision));
        // A success without a version cannot be stored at all.
        await assert.rejects(
          admin.query(
            `UPDATE feed_jobs SET state='succeeded', finished_at=clock_timestamp(), lease_until=NULL
              WHERE id=$1`,
            [job.id],
          ),
          (error: { code?: string }) => error.code === "23514",
        );
      },
    );

    await t.test(
      "a finish is refused when the authority it was accepted under is gone",
      async () => {
        const cases: Array<{
          name: string;
          mutate: (asnId: string, userId: string) => Promise<unknown>;
        }> = [
          {
            name: "record soft-deleted",
            mutate: (asnId) =>
              admin.query(
                "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
                [asnId],
              ),
          },
          {
            name: "owner disabled",
            mutate: (_asnId, userId) =>
              admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
                userId,
              ]),
          },
          {
            name: "owner sessions revoked",
            mutate: (_asnId, userId) =>
              admin.query(
                "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
                [userId],
              ),
          },
          {
            name: "record revision moved",
            mutate: (asnId) =>
              admin.query(
                "UPDATE user_asns SET revision = revision + 1 WHERE id=$1",
                [asnId],
              ),
          },
        ];
        let asNumber = 64600;
        const baseline = (
          await admin.query("SELECT auth_version FROM users WHERE id=$1", [
            owner,
          ])
        ).rows[0].auth_version as number;
        for (const scenario of cases) {
          await drainQueue();
          const governed = await record(owner, asNumber++);
          const { body } = await create(governed.id, token);
          const job = body.data?.job;
          assert.ok(job);
          const claim = await queue.claim();
          assert.ok(claim);
          await scenario.mutate(governed.id, owner);
          const versionId = randomUUID();
          assert.equal(
            await queue.complete(claim, {
              id: versionId,
              contentSha256: "0".repeat(64),
              byteSize: 1,
              lineCount: 1,
            }),
            "stale",
            scenario.name,
          );
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM feed_versions WHERE id=$1",
                  [versionId],
                )
              ).rows[0].n,
            ),
            0,
            scenario.name,
          );
          // The attempt still owns the job, so it can record the refusal.
          assert.equal(await queue.fail(claim, "stale"), true, scenario.name);
          const row = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(row.state, "failed", scenario.name);
          assert.equal(row.failure_code, "stale", scenario.name);
          assert.equal(row.version_id, null, scenario.name);
          // Restore the account for the next case.
          await admin.query(
            "UPDATE users SET status='active', auth_version=$2 WHERE id=$1",
            [owner, baseline],
          );
        }
      },
    );

    await t.test(
      "a job that cannot finish in time fails and leaves the published feed alone",
      async () => {
        await drainQueue();
        // A separate record with its own published version, so the count below
        // is about this record only.
        const publishedAsn = await record(owner, 64700);
        const publishedId = randomUUID();
        const published = Buffer.from("192.0.2.0/24,CA,CA-QC,Montreal,H2Y\r\n");
        await mkdir(join(storage, publishedId));
        await writeFile(join(storage, publishedId, "geofeed.csv"), published);
        const versionRow = (
          await admin.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,99,'successful',$3,$4,1) RETURNING id`,
            [
              publishedId,
              publishedAsn.id,
              createHash("sha256").update(published).digest("hex"),
              published.byteLength,
            ],
          )
        ).rows[0].id as string;
        await admin.query(
          "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
          [publishedAsn.id, versionRow],
        );

        const { body } = await create(publishedAsn.id, token);
        const job = body.data?.job;
        assert.ok(job);
        const claim = await queue.claim();
        assert.ok(claim);
        await admin.query(
          `UPDATE feed_jobs SET
             received_at = clock_timestamp() - interval '61 seconds',
             deadline_at = clock_timestamp() - interval '1 second'
           WHERE id=$1`,
          [job.id],
        );
        assert.equal(
          await queue.complete(claim, {
            id: randomUUID(),
            contentSha256: "0".repeat(64),
            byteSize: 1,
            lineCount: 1,
          }),
          "lost",
        );
        assert.equal((await queue.sweep()) >= 1, true);
        const row = (
          await admin.query(
            "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(row.state, "failed");
        assert.equal(row.failure_code, "deadline_exceeded");
        assert.equal(row.version_id, null);
        // No version row survived for that attempt.
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [publishedAsn.id],
              )
            ).rows[0].n,
          ),
          1,
        );
        // The published version still serves its own bytes.
        const feed = await new PostgresPublication(pool!).currentFeed(
          publishedAsn.publicId,
        );
        assert.ok(feed);
        assert.equal(feed.versionId, versionRow);
        const served = await files.readFeedVersion(versionRow);
        assert.ok(served);
        assert.equal(Buffer.from(served).equals(published), true);
      },
    );

    await t.test(
      "saving content never publishes: pointer, versions and served bytes stay put",
      async () => {
        await drainQueue();
        // The dictionaries both annotation paths resolve against.
        await admin.query(
          `INSERT INTO countries (code, name) VALUES
             ('US','United States'), ('CA','Canada')
           ON CONFLICT (code) DO NOTHING`,
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name) VALUES
             ('US','CA','California'), ('CA','ON','Ontario')
           ON CONFLICT (country_code, code) DO NOTHING`,
        );
        const quiet = await record(owner, 64610);
        const annotated = await addPrefix(owner, quiet.id, "203.0.113.0/24");
        const csv = "203.0.113.0/24,US,US-CA,San Jose,95101\r\n";
        const published = await publish(quiet.id, csv);
        const bytes = Buffer.from(csv, "utf8");
        const versionCount = async () =>
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [quiet.id],
              )
            ).rows[0].n,
          );
        const revision = async () =>
          Number(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                quiet.id,
              ])
            ).rows[0].revision,
          );
        const served = async () => {
          const response = await publication.read(quiet.publicId);
          assert.equal(response.status, 200);
          assert.equal(
            response.headers.get("cache-control"),
            "no-cache, must-revalidate",
          );
          return Buffer.from(await response.arrayBuffer());
        };
        assert.equal(await pointer(quiet.id), published);
        assert.equal(await versionCount(), 1);
        assert.equal((await served()).equals(bytes), true);
        // Every content write is asserted against the same three facts: the
        // exact pointer, the version count and the bytes the link serves.
        const unchanged = async (label: string) => {
          assert.equal(await pointer(quiet.id), published, label);
          assert.equal(await versionCount(), 1, label);
          assert.equal((await served()).equals(bytes), true, label);
        };

        const beforeRevision = await revision();
        const located = await prefixes.setLocation(
          token,
          quiet.id,
          annotated.id,
          { countryCode: "US" },
        );
        assert.equal(located.countryCode, "US");
        await unchanged("owner annotation");
        // Each write did happen, and each is a feed-input write: the revision
        // moves once per write while the published version stays where it was.
        const annotationRevision = await revision();
        assert.equal(annotationRevision, beforeRevision + 1);

        const adminUser = await user();
        await admin.query(
          "UPDATE users SET role='platform_admin' WHERE id=$1",
          [adminUser],
        );
        const adminToken = await full(adminUser);
        const audited = await adminStore.setPrefixLocation(
          adminToken,
          owner,
          annotated.id,
          { countryCode: "CA", subdivisionCode: "ON" },
        );
        assert.equal(audited.countryCode, "CA");
        await unchanged("admin annotation");
        assert.equal(await revision(), annotationRevision + 1);
      },
    );

    await t.test(
      "a record with annotations but no publish is still the same 404",
      async () => {
        await drainQueue();
        await admin.query(
          `INSERT INTO countries (code, name) VALUES ('US','United States')
           ON CONFLICT (code) DO NOTHING`,
        );
        const draft = await record(owner, 64611);
        const draftPrefix = await addPrefix(owner, draft.id, "192.0.2.0/24");
        await prefixes.setLocation(token, draft.id, draftPrefix.id, {
          countryCode: "US",
        });
        // The content is real — an annotated prefix — but no job ever ran, so
        // there is nothing to serve: no version row and no pointer.
        assert.equal(
          Number(
            (
              await admin.query(
                `SELECT count(*)::int AS n FROM prefixes
                  WHERE user_asn_id=$1 AND country_code IS NOT NULL`,
                [draft.id],
              )
            ).rows[0].n,
          ),
          1,
        );
        assert.equal(await pointer(draft.id), null);
        assert.equal(
          Number(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
                [draft.id],
              )
            ).rows[0].n,
          ),
          0,
        );
        const miss = await publication.read(draft.publicId);
        const unknown = await publication.read(`f_${randomUUID()}`);
        assert.equal(miss.status, 404);
        assert.equal(unknown.status, 404);
        assert.equal(await miss.text(), await unknown.text());
      },
    );

    await t.test("a revoked account cannot enqueue or poll", async () => {
      const revoked = await user();
      const revokedToken = await full(revoked);
      const revokedAsn = await record(revoked, 64999);
      const { body } = await create(revokedAsn.id, revokedToken);
      const job = body.data?.job;
      assert.ok(job);
      // A fresh anchor cannot be fetched after revocation, so it is taken now.
      const anchor = (await freshAnchor(revokedAsn.id, revokedToken)).anchor;
      await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
        revoked,
      ]);
      const createAfter = await create(
        revokedAsn.id,
        revokedToken,
        anchor,
        randomUUID(),
      );
      assert.equal(createAfter.status, 401);
      const pollAfter = await handlers.read(
        jobRequest(revokedAsn.id, job.id, { token: revokedToken }),
        revokedAsn.id,
        job.id,
      );
      assert.equal(pollAfter.status, 401);
      // The row is untouched: revocation does not rewrite job history.
      assert.equal(
        (await admin.query("SELECT state FROM feed_jobs WHERE id=$1", [job.id]))
          .rows[0].state,
        "queued",
      );
    });
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
    await rm(storage, { recursive: true, force: true });
  }
});
