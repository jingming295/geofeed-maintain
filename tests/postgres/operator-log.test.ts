import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  OPERATOR_LOG_LIMIT,
  PostgresOverview,
} from "../../src/infra/db/overview";
import { quoteSchema } from "../../src/infra/db/migrate";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

/*
 * Story 8.8: the Operator log's read. The suite pins the contract the right
 * column leans on — only the two traceable sources appear (a succeeded job's
 * version, the actor's own `mfa_login` audit row), both halves merge in one
 * time order, ownership is derived from the session token, and every entry
 * can be walked back to the exact database row it claims.
 */

test("PostgreSQL operator log", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "operator_log_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const { user, record, full } = catalogRows(admin, store);
    const overview = new PostgresOverview(store);
    const sha = createHash("sha256").update("operator-log-test").digest("hex");

    // A complete publish with a controlled finish time: version row, and the
    // succeeded job that produced it, `minutesAgo` back on the database clock.
    const seedPublish = async (
      userId: string,
      asnId: string,
      version: number,
      minutesAgo: number,
      lines: number,
      state: "succeeded" | "failed" = "succeeded",
    ) => {
      const versionId = randomUUID();
      await admin.query(
        `INSERT INTO feed_versions
           (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
         VALUES ($1, $2, $3, 'successful', $4, 10, $5)`,
        [versionId, asnId, version, sha, lines],
      );
      const authVersion = (
        await admin.query<{ auth_version: number }>(
          "SELECT auth_version FROM users WHERE id = $1",
          [userId],
        )
      ).rows[0].auth_version;
      const job = (
        await admin.query<{ id: string }>(
          `INSERT INTO feed_jobs
             (user_asn_id, requested_by, idempotency_key, state, failure_code,
              requester_auth_version, owner_auth_version, record_revision,
              received_at, deadline_at, started_at, finished_at, attempts, version_id)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 1,
                   now() - ($7 || ' seconds')::interval,
                   now() - ($7 || ' seconds')::interval + interval '60 seconds',
                   now() - ($7 || ' seconds')::interval,
                   now() - ($7 || ' seconds')::interval,
                   1, $8)
           RETURNING id`,
          [
            asnId,
            userId,
            `k${randomUUID().replaceAll("-", "")}`,
            state,
            state === "failed" ? "upstream_unavailable" : null,
            authVersion,
            minutesAgo * 60,
            state === "succeeded" ? versionId : null,
          ],
        )
      ).rows[0];
      return { jobId: job.id, versionId };
    };

    // One sign-in audit row, `minutesAgo` back, exactly as the MFA finish
    // writes it — the only action the log reads as a sign-in.
    const seedSignIn = async (userId: string, minutesAgo: number) =>
      admin.query(
        `INSERT INTO identity_audit_events
           (actor_user_id, target_user_id, action, created_at)
         VALUES ($1, $1, 'mfa_login', now() - ($2 || ' seconds')::interval)`,
        [userId, minutesAgo * 60],
      );

    await t.test(
      "an account with no rows sees no events, none invented",
      async () => {
        const token = await full(await user());
        assert.deepEqual(await overview.operatorLog(token), []);
      },
    );

    await t.test(
      "publishes and sign-ins merge newest-first, each traceable",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64550);
        await seedSignIn(u, 30); // older sign-in
        await seedPublish(u, asn.id, 1, 20, 12); // older publish
        await seedSignIn(u, 10); // newest sign-in
        await seedPublish(u, asn.id, 2, 5, 64); // newest publish

        const events = await overview.operatorLog(token);
        assert.equal(events.length, 4);
        // One time order across both sources, newest first.
        assert.deepEqual(
          events.map((event) => event.kind),
          ["publish", "signin", "publish", "signin"],
        );
        for (let i = 1; i < events.length; i++)
          assert.ok(events[i - 1].at >= events[i].at);

        const [publish2, signIn, publish1] = events;
        // The publish entries carry the real record, version and line count.
        assert.equal(publish2.asNumber, 64550);
        assert.equal(publish2.version, 2);
        assert.equal(publish2.lineCount, 64);
        assert.equal(publish1.version, 1);
        assert.equal(publish1.lineCount, 12);
        // The audit action names the finish the row really records.
        assert.equal(signIn.method, "two-step");
        assert.equal(signIn.asNumber, null);

        // Every entry walks back to its row: the job's id and its version.
        for (const [event, version] of [
          [publish2, 2],
          [publish1, 1],
        ] as const) {
          const row = (
            await admin.query<{
              version: number;
              state: string;
              as_number: string;
            }>(
              `SELECT fv.version, fj.state, ua.as_number::text AS as_number
                 FROM feed_jobs fj
                 JOIN feed_versions fv ON fv.id = fj.version_id
                 JOIN user_asns ua ON ua.id = fj.user_asn_id
                WHERE fj.id = $1`,
              [event.id.slice("publish:".length)],
            )
          ).rows[0];
          assert.ok(row);
          assert.equal(row.version, version);
          assert.equal(row.state, "succeeded");
          assert.equal(Number(row.as_number), 64550);
        }
        const audit = (
          await admin.query<{ action: string }>(
            "SELECT action FROM identity_audit_events WHERE id = $1",
            [signIn.id.slice("signin:".length)],
          )
        ).rows[0];
        assert.equal(audit.action, "mfa_login");

        // A fresh sign-in still leads the window, newest first.
        await seedSignIn(u, 1);
        const after = await overview.operatorLog(token);
        assert.equal(after[0].kind, "signin");
        assert.equal(after[0].method, "two-step");
      },
    );

    await t.test(
      "ownership isolates; failed jobs and quiet actions never appear",
      async () => {
        const a = await user();
        const b = await user();
        const aToken = await full(a);
        const bToken = await full(b);
        const aAsn = await record(a, 64560);
        const bAsn = await record(b, 64561);
        await seedPublish(a, aAsn.id, 1, 5, 7);
        await seedPublish(b, bAsn.id, 1, 5, 9); // foreign publish
        await seedPublish(a, aAsn.id, 2, 2, 7, "failed"); // own failed job
        await seedSignIn(b, 3); // foreign sign-in
        // Actions the log does not claim to know about — including a plain
        // 'login' row: no code path writes one, and the log must not read it.
        await admin.query(
          `INSERT INTO identity_audit_events (actor_user_id, target_user_id, action)
           VALUES ($1, $1, 'mfa_setup'), ($1, $1, 'reset_password'),
                  ($1, $1, 'login')`,
          [a],
        );

        const aLog = await overview.operatorLog(aToken);
        assert.equal(aLog.length, 1);
        assert.equal(aLog[0].kind, "publish");
        assert.equal(aLog[0].version, 1);

        const bLog = await overview.operatorLog(bToken);
        assert.equal(bLog.length, 2);
        assert.equal(bLog[0].kind, "signin"); // newest: the sign-in at 3 min
        assert.equal(bLog[1].kind, "publish");
        assert.equal(bLog[1].asNumber, 64561);

        // A soft-deleted record takes its publishes with it, like every other
        // overview read of that record.
        await admin.query(
          "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
          [aAsn.id],
        );
        assert.deepEqual(await overview.operatorLog(aToken), []);
      },
    );

    await t.test(
      "the window holds the newest 20, no pagination invented",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64570);
        await seedPublish(u, asn.id, 1, 60, 3);
        // 25 sign-ins, each a minute apart: only the newest 20 can be listed.
        for (let i = 0; i < 25; i++) await seedSignIn(u, 50 - i);
        const events = await overview.operatorLog(token);
        assert.equal(events.length, OPERATOR_LOG_LIMIT);
        // The publish (60 minutes back) fell out of the window; the newest
        // sign-in leads.
        assert.equal(events[0].kind, "signin");
        assert.ok(events.every((event) => event.kind === "signin"));
      },
    );
  } finally {
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    await admin.release();
    await root.end();
  }
});
