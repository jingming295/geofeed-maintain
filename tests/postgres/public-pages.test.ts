import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import {
  PostgresPublicPagesSettings,
  readPublicPages,
} from "../../src/infra/db/public-pages-settings";
import { homeSessionTarget } from "../../src/server/home-session";
import { publicPagesSettingsHandlers } from "../../src/server/settings/public-pages-http";
import { fixture, noStore, testSchema } from "./catalog-fixture";

/*
 * Epic 11, ticket 1: the switch behind the public pages, one subtest per row of
 * the plan's I/O matrix. Every request goes through the real handler with a
 * real `Request`, and "nothing written" is a before/after look at the switch
 * and the audit rows. What the pages do with it is `tests/browser/public-pages.ts`.
 */

const origin = "https://site.example.test";
const url = `${origin}/api/admin/settings/public-pages`;

test("PostgreSQL public pages switch", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(readPostgresConfig(process.env, "test"));
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  const logged: string[] = [];
  const original = console.error;

  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "public_pages_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    const db = pool;
    db.on("error", () => {});
    db.on("connect", (client) => client.on("error", () => {}));
    console.error = (...values: unknown[]) => {
      logged.push(values.map(String).join(" "));
    };

    const store = new PostgresIdentityStore(db);
    const settings = new PostgresPublicPagesSettings(store);
    const handlers = publicPagesSettingsHandlers(() => ({ settings, origin }));

    async function account(role: "platform_admin" | "user" = "platform_admin") {
      const id = (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
           VALUES ($1,'test-only','argon2id',$2,'active',clock_timestamp(),'email') RETURNING id`,
          [`${randomUUID()}@example.test`, role],
        )
      ).rows[0].id as string;
      const midway = await store.issueSession(id, "password_verified", fixture);
      const { token } = await store.rotateSession(
        midway.token,
        "full",
        fixture,
      );
      return { id, token };
    }
    const operator = await account();
    const colleague = await account();

    async function post(
      body: unknown,
      {
        token = operator.token,
        from = origin,
      }: { token?: string | null; from?: string | null } = {},
    ) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (from) headers.origin = from;
      if (token) headers.cookie = `geofeed_pg_session=${token}`;
      const response = await handlers.save(
        new Request(url, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      );
      noStore(response);
      assert.equal(response.headers.get("set-cookie"), null);
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    }
    const saved = (enabled: boolean) => ({
      status: 200,
      body: { code: 0, message: "Public pages saved.", data: { enabled } },
    });
    const refused = (status: number, code: string) => ({
      status,
      body: { code, message: `Identity service: ${code}.` },
    });

    // The switch's row and who touched it: all that a request could change.
    const rows = async () => ({
      switch: (await admin.query("SELECT * FROM public_pages_settings")).rows,
      audits: (
        await admin.query(
          `SELECT action, actor_user_id AS actor, target_user_id AS target, metadata
             FROM identity_audit_events ORDER BY created_at, id`,
        )
      ).rows,
    });
    const audited = (id: string, after: "on" | "off") => ({
      action: "set_public_pages",
      actor: id,
      target: id,
      metadata: { after },
    });
    async function fresh() {
      await admin.query("DELETE FROM public_pages_settings");
      await admin.query("DELETE FROM identity_audit_events");
      logged.length = 0;
    }

    await t.test(
      "never touched is off, and reading writes nothing",
      async () => {
        await fresh();
        assert.equal(await readPublicPages(db), false);
        assert.equal(await settings.read(operator.token), false);
        assert.deepEqual(await rows(), { switch: [], audits: [] });
      },
    );

    await t.test(
      "on, then off: what is stored, the answer and one audit row each time; the next read already sees it",
      async () => {
        await fresh();
        assert.deepEqual(await post({ enabled: true }), saved(true));
        assert.equal(await readPublicPages(db), true);
        assert.equal(await settings.read(colleague.token), true);
        assert.deepEqual(
          await post({ enabled: false }, { token: colleague.token }),
          saved(false),
        );
        assert.equal(await readPublicPages(db), false);
        // Again the same way round: no harm, and still on the record.
        assert.deepEqual(await post({ enabled: false }), saved(false));
        assert.deepEqual(await rows(), {
          switch: [{ key: "global", enabled: false }],
          audits: [
            audited(operator.id, "on"),
            audited(colleague.id, "off"),
            audited(operator.id, "off"),
          ],
        });
        assert.deepEqual(logged, []);
      },
    );

    await t.test(
      "who may not: signed out 401; a user, half signed in, an admin no more, another site 403; nothing written",
      async () => {
        await fresh();
        assert.deepEqual(await post({ enabled: true }), saved(true));
        const before = await rows();
        const user = await account("user");
        const former = await account();
        await admin.query("UPDATE users SET role = 'user' WHERE id = $1", [
          former.id,
        ]);
        const midway = await store.issueSession(
          operator.id,
          "password_verified",
          fixture,
        );
        const ended = await account();
        await store.revokeCurrentSession(ended.token);
        const off = { enabled: false };
        for (const [label, call, answer] of [
          ["no cookie", { token: null }, refused(401, "unauthenticated")],
          [
            "an ended session",
            { token: ended.token },
            refused(401, "unauthenticated"),
          ],
          ["a user", { token: user.token }, refused(403, "forbidden")],
          [
            "an admin before the second step",
            { token: midway.token },
            refused(403, "forbidden"),
          ],
          [
            "an admin no more",
            { token: former.token },
            refused(403, "forbidden"),
          ],
          [
            "another site",
            { from: "https://elsewhere.example.test" },
            refused(403, "forbidden"),
          ],
          ["no Origin", { from: null }, refused(403, "forbidden")],
          // The Origin comes first: a foreign page learns nothing else.
          [
            "another site without a cookie",
            { from: "https://elsewhere.example.test", token: null },
            refused(403, "forbidden"),
          ],
        ] as const)
          assert.deepEqual(await post(off, call), answer, label);
        for (const token of [user.token, former.token, midway.token])
          await assert.rejects(settings.read(token), { code: "forbidden" });
        assert.deepEqual(await rows(), before);
        assert.deepEqual(logged, []);
      },
    );

    await t.test(
      "a body that is not one boolean is a 400, a body over 8 KiB a 413; nothing written",
      async () => {
        await fresh();
        for (const body of [
          {},
          { enabled: "true" },
          { enabled: 1 },
          { enabled: null },
          { enabled: [true] },
          { enabled: true, extra: 1 },
          { enabled: true, key: "global" },
          "",
          "true",
          "[]",
          "{",
        ])
          assert.deepEqual(
            await post(body),
            refused(400, "invalid_request"),
            JSON.stringify(body),
          );
        assert.deepEqual(
          await post({ enabled: true, extra: "x".repeat(8 * 1024) }),
          {
            status: 413,
            body: {
              code: "body_too_large",
              message: "Request body is too large.",
            },
          },
        );
        assert.deepEqual(await rows(), { switch: [], audits: [] });
        assert.deepEqual(logged, []);
      },
    );

    await t.test(
      "a database error is a 503 with one line naming its class, and the switch and its audit row stand or fall together",
      async () => {
        await fresh();
        const down = refused(503, "unavailable");
        // The audit row cannot be written: the switch does not move either.
        await admin.query(
          `ALTER TABLE identity_audit_events ADD CONSTRAINT refuses_the_switch CHECK (action <> 'set_public_pages')`,
        );
        try {
          assert.deepEqual(await post({ enabled: true }), down);
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT refuses_the_switch",
          );
        }
        assert.deepEqual(await rows(), { switch: [], audits: [] });
        assert.deepEqual(logged, [
          "[public pages settings] request failed (23514)",
        ]);

        await admin.query(
          "ALTER TABLE public_pages_settings RENAME TO elsewhere",
        );
        try {
          assert.deepEqual(await post({ enabled: true }), down);
          // Unreadable is a fault, never "off".
          await assert.rejects(settings.read(operator.token), {
            code: "42P01",
          });
          await assert.rejects(readPublicPages(db), { code: "42P01" });
        } finally {
          await admin.query(
            "ALTER TABLE elsewhere RENAME TO public_pages_settings",
          );
        }
        assert.deepEqual(await rows(), { switch: [], audits: [] });
        assert.equal(
          logged[1],
          "[public pages settings] request failed (42P01)",
        );
      },
    );

    await t.test(
      "two admins at once: On is held open before its commit, Off waits for it, and the later commit stands with a row for each",
      async () => {
        await fresh();
        const waitsFor = async (pid: number, who: string) => {
          for (let tries = 0; ; tries++) {
            const { rows: blocked } = await admin.query<{ pid: number }>(
              "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
              [pid],
            );
            if (blocked.length) return blocked[0].pid;
            assert.ok(tries < 200, `${who} never queued`);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        };
        const holder = await db.connect();
        try {
          const { pid } = (
            await holder.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            )
          ).rows[0];
          await holder.query("BEGIN");
          // Lets the switch be written and stops the audit row after it.
          await holder.query(
            "LOCK TABLE identity_audit_events IN SHARE ROW EXCLUSIVE MODE",
          );
          const on = post({ enabled: true });
          const first = await waitsFor(pid, "On");
          const off = post({ enabled: false }, { token: colleague.token });
          await waitsFor(first, "Off");
          await holder.query("COMMIT");
          assert.deepEqual([await on, await off], [saved(true), saved(false)]);
        } finally {
          holder.release();
        }
        const after = await rows();
        assert.deepEqual(after.switch, [{ key: "global", enabled: false }]);
        // `created_at` is each transaction's start, so the two rows' order says
        // nothing about which was committed last.
        assert.equal(after.audits.length, 2);
        for (const row of [
          audited(operator.id, "on"),
          audited(colleague.id, "off"),
        ])
          assert.ok(
            after.audits.some(
              (each) => JSON.stringify(each) === JSON.stringify(row),
            ),
            JSON.stringify(row),
          );
      },
    );

    await t.test("the table holds one row and no other key", async () => {
      await fresh();
      await post({ enabled: true });
      await assert.rejects(
        admin.query(
          "INSERT INTO public_pages_settings (key, enabled) VALUES ('site-2', true)",
        ),
        { code: "23514", constraint: "public_pages_settings_key" },
      );
      await assert.rejects(
        admin.query("UPDATE public_pages_settings SET enabled = NULL"),
        { code: "23502" },
      );
    });

    await t.test(
      "homeSessionTarget routes healthy sessions and fails closed to /identity/login on store/DB faults",
      async () => {
        await fresh();
        const unverifiedId = (
          await admin.query(
            `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
             VALUES ($1,'test-only','argon2id','user','pending',NULL,NULL) RETURNING id`,
            [`${randomUUID()}@example.test`],
          )
        ).rows[0].id as string;
        const emailPending = (
          await store.issueSession(unverifiedId, "email_pending", fixture)
        ).token;
        const restricted = (
          await store.issueSession(operator.id, "password_verified", fixture)
        ).token;
        const full = (
          await store.rotateSession(
            (
              await store.issueSession(
                operator.id,
                "password_verified",
                fixture,
              )
            ).token,
            "full",
            fixture,
          )
        ).token;
        const revoked = (
          await store.rotateSession(
            (
              await store.issueSession(
                operator.id,
                "password_verified",
                fixture,
              )
            ).token,
            "full",
            fixture,
          )
        ).token;
        assert.equal(await store.revokeCurrentSession(revoked), true);
        const expired = (
          await store.rotateSession(
            (
              await store.issueSession(
                operator.id,
                "password_verified",
                fixture,
              )
            ).token,
            "full",
            fixture,
          )
        ).token;
        const expiredRow = await store.currentSession(expired);
        assert.ok(expiredRow);
        await admin.query(
          `UPDATE sessions
              SET created_at = clock_timestamp() - interval '2 minutes',
                  expires_at = clock_timestamp() - interval '1 minute'
            WHERE id = $1`,
          [expiredRow.session.id],
        );
        const unknown = randomBytes(32).toString("base64url");
        const malformed = "not-a-session-token";

        // Healthy DB: full -> /app, MFA -> /identity/mfa, email_pending -> /identity/status, invalid/empty -> null.
        assert.equal(await homeSessionTarget(() => store, full), "/app");
        assert.equal(
          await homeSessionTarget(() => store, restricted),
          "/identity/mfa",
        );
        assert.equal(
          await homeSessionTarget(() => store, emailPending),
          "/identity/status",
        );
        for (const token of [revoked, expired, unknown, malformed, ""])
          assert.equal(await homeSessionTarget(() => store, token), null);
        assert.equal(logged.length, 0);

        // Empty token never touches getStore().
        let storeConstructed = false;
        assert.equal(
          await homeSessionTarget(() => {
            storeConstructed = true;
            return store;
          }, ""),
          null,
        );
        assert.equal(storeConstructed, false);

        // Config fault inside getStore() fails closed for every cookie shape,
        // logging only the redacted fault code with zero token/URL/secret leak.
        for (const token of [
          full,
          restricted,
          emailPending,
          expired,
          revoked,
          malformed,
        ]) {
          const captured: string[] = [];
          const target = await homeSessionTarget(
            () => {
              throw new Error(
                `postgres://admin:super-secret@private.db:5432/prod token=${token}`,
              );
            },
            token,
            (line) => captured.push(line),
          );
          assert.equal(target, "/identity/login");
          assert.equal(captured.length, 1);
          const parsed = JSON.parse(captured[0]) as Record<string, unknown>;
          assert.equal(parsed.scope, "public");
          assert.equal(parsed.event, "session_unreadable");
          assert.equal(parsed.error, "Error");
          assert.ok(!captured[0].includes(token));
          assert.ok(!captured[0].includes("super-secret"));
          assert.ok(!captured[0].includes("private.db"));
        }

        // Driver fault inside currentSession() maps to a known faultCode.
        const driverCaptured: string[] = [];
        assert.equal(
          await homeSessionTarget(
            () => ({
              currentSession: async () => {
                throw new Error("Connection terminated unexpectedly");
              },
            }),
            full,
            (line) => driverCaptured.push(line),
          ),
          "/identity/login",
        );
        assert.equal(driverCaptured.length, 1);
        const driverRecord = JSON.parse(driverCaptured[0]) as Record<
          string,
          unknown
        >;
        assert.equal(driverRecord.scope, "public");
        assert.equal(driverRecord.event, "session_unreadable");
        assert.equal(driverRecord.error, "connection_lost");
        assert.ok(!driverCaptured[0].includes(full));

        // Unknown runtime session purpose (e.g. rollback under a newer schema)
        // fails closed to /identity/login with a redacted error log.
        const unknownPurposeCaptured: string[] = [];
        const fullActor = await store.currentSession(full);
        assert.ok(fullActor);
        assert.equal(
          await homeSessionTarget(
            () => ({
              currentSession: async () => ({
                ...fullActor,
                session: {
                  ...fullActor.session,
                  purpose: "future_purpose" as never,
                },
              }),
            }),
            full,
            (line) => unknownPurposeCaptured.push(line),
          ),
          "/identity/login",
        );
        assert.equal(unknownPurposeCaptured.length, 1);
        const unknownPurposeRecord = JSON.parse(
          unknownPurposeCaptured[0],
        ) as Record<string, unknown>;
        assert.equal(unknownPurposeRecord.scope, "public");
        assert.equal(unknownPurposeRecord.event, "session_unreadable");
        assert.equal(unknownPurposeRecord.error, "Error");
        assert.ok(!unknownPurposeCaptured[0].includes("future_purpose"));
        assert.ok(!unknownPurposeCaptured[0].includes(full));

        // Real PostgreSQL table fault through the default logger: every opaque
        // token shape (valid, expired, revoked, unknown) hits `sessions` and
        // fails closed; a syntactically malformed token is rejected before the
        // query (and still fails closed on store/connection faults above).
        await admin.query("ALTER TABLE sessions RENAME TO sessions_away");
        try {
          for (const token of [
            full,
            restricted,
            emailPending,
            expired,
            revoked,
            unknown,
          ]) {
            const before: number = logged.length;
            assert.equal(
              await homeSessionTarget(() => store, token),
              "/identity/login",
            );
            const added = logged.slice(before);
            assert.equal(added.length, 1);
            const [line] = added;
            const record = JSON.parse(line) as Record<string, unknown>;
            assert.equal(record.scope, "public");
            assert.equal(record.event, "session_unreadable");
            assert.equal(record.error, "42P01");
            assert.ok(!line.includes(token));
          }
          assert.equal(await homeSessionTarget(() => store, malformed), null);
        } finally {
          await admin.query("ALTER TABLE sessions_away RENAME TO sessions");
        }
      },
    );
  } finally {
    console.error = original;
    await pool?.end();
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
