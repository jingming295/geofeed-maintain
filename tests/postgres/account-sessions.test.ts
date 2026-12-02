import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresAccount } from "../../src/infra/db/account";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import {
  accountView,
  settleAccount,
  unknownDevice,
} from "../../src/components/app/account-view";
import { sessionHandlers } from "../../src/server/identity/http";
import { passwordHandlers } from "../../src/server/identity/password-http";
import { fixture, noStore, testSchema } from "./catalog-fixture";

/*
 * Story 9.3: the account page's Sessions card, one subtest per row of the
 * plan's I/O matrix. Browsers sign in for real: the password step goes through
 * the login handler, which reads the User-Agent, and the second factor is the
 * test verifier rotating that session exactly as the MFA routes do. The
 * sign-outs go through the route handlers with real `Request`s, and the list
 * is read back through `PostgresAccount.summary` and the page's own words.
 */

const config = readPostgresConfig(process.env, "test");
const origin = "https://identity.example.test";
const password = "correct horse battery staple";
const keys = { active: "test", keys: { test: randomBytes(32) } };

const agents = {
  chromeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  safariIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  firefoxMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
};

const isFailure = (code: string) => (error: unknown) =>
  error instanceof IdentityFailure && error.code === code;

test("PostgreSQL account sessions", { timeout: 150_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "account_sessions_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const account = new PostgresAccount(store);
    const credentials = new PostgresCredentials(pool, store, { keys, origin });
    const login = passwordHandlers(() => ({
      credentials,
      origin,
      secure: true,
      source: { mode: "shared" },
    }))("login");
    const handlers = sessionHandlers(() => ({ account, origin }));
    const passwordHash = await hashPlainPassword(password);

    // An active, verified account that signs in with `password`.
    async function user() {
      const email = `${randomUUID()}@example.test`;
      const id = (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
           VALUES ($1,$2,'argon2id','active',$3,'email') RETURNING id`,
          [email, passwordHash, new Date()],
        )
      ).rows[0].id as string;
      return { id, email };
    }
    // A browser signing in: the password step through the login handler, then
    // the second factor.
    async function signIn(email: string, userAgent?: string) {
      const response = await login(
        new Request(`${origin}/api/identity/login`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            ...(userAgent ? { "user-agent": userAgent } : {}),
          },
          body: JSON.stringify({ email, password }),
        }),
      );
      assert.equal(response.status, 200);
      const restricted = /^geofeed_pg_session=([A-Za-z0-9_-]{43});/.exec(
        response.headers.get("set-cookie") ?? "",
      )?.[1];
      assert.ok(restricted);
      const issued = await store.rotateSession(restricted, "full", fixture);
      return { token: issued.token, id: issued.session.id };
    }
    // A full session issued without the login handler: it names no device.
    async function full(userId: string) {
      const limited = await store.issueSession(
        userId,
        "password_verified",
        fixture,
      );
      const issued = await store.rotateSession(limited.token, "full", fixture);
      return { token: issued.token, id: issued.session.id };
    }
    async function restricted(userId: string) {
      const issued = await store.issueSession(
        userId,
        "password_verified",
        fixture,
      );
      return { token: issued.token, id: issued.session.id };
    }
    async function expire(sessionId: string) {
      await admin.query(
        `UPDATE sessions SET created_at = clock_timestamp() - interval '3 days',
                             expires_at = clock_timestamp() - interval '1 day'
          WHERE id = $1`,
        [sessionId],
      );
    }

    const post = (
      path: "revoke" | "revoke-others",
      options: {
        token?: string;
        body?: string;
        origin?: string | null;
        contentType?: string;
      } = {},
    ) => {
      const headers: Record<string, string> = {
        "content-type": options.contentType ?? "application/json",
      };
      if (options.origin !== null) headers.origin = options.origin ?? origin;
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      const request = new Request(`${origin}/api/identity/sessions/${path}`, {
        method: "POST",
        headers,
        body: options.body ?? "{}",
      });
      return path === "revoke"
        ? handlers.revoke(request)
        : handlers.revokeOthers(request);
    };
    const revoke = (token: string, sessionId: unknown) =>
      post("revoke", { token, body: JSON.stringify({ sessionId }) });

    const live = async (token: string) =>
      (await store.currentSession(token)) !== null;
    const audits = async (userId: string) =>
      (
        await admin.query(
          `SELECT action, actor_user_id, target_user_id, metadata
             FROM identity_audit_events
            WHERE target_user_id = $1 OR actor_user_id = $1
            ORDER BY created_at, id`,
          [userId],
        )
      ).rows;
    const authVersion = async (userId: string) =>
      (await admin.query("SELECT auth_version FROM users WHERE id = $1", [userId]))
        .rows[0].auth_version as number;

    await t.test(
      "two browsers: both listed, this one marked; Sign out sends the other to sign-in",
      async () => {
        const owner = await user();
        const first = await signIn(owner.email, agents.chromeWindows);
        const second = await signIn(owner.email, agents.safariIos);
        const version = await authVersion(owner.id);

        const view = accountView(await account.summary(first.token));
        assert.deepEqual(
          view.sessions.map((s) => [s.id, s.device, s.current]),
          [
            [second.id, "Safari · iOS", false],
            [first.id, "Chrome · Windows", true],
          ],
        );

        const response = await revoke(first.token, second.id);
        assert.equal(response.status, 200);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Session signed out.",
          data: { revoked: 1 },
        });

        // Its next page load: the page gate refuses the session, and the page
        // sends a refused session to sign in.
        await assert.rejects(
          store.requireCapability(second.token, "private_read"),
          isFailure("unauthenticated"),
        );
        await assert.rejects(account.summary(second.token), IdentityFailure);
        // This one stays, and is now the only one listed.
        assert.deepEqual(
          (await account.summary(first.token)).sessions.map((s) => [
            s.id,
            s.current,
          ]),
          [[first.id, true]],
        );
        // Audited with the revoke, with nothing in it; no version bump.
        assert.deepEqual(await audits(owner.id), [
          {
            action: "session_revoke",
            actor_user_id: owner.id,
            target_user_id: owner.id,
            metadata: null,
          },
        ]);
        assert.equal(await authVersion(owner.id), version);
      },
    );

    await t.test(
      "the label: Chrome on Windows is named, an unknown or missing User-Agent is Unknown device",
      async () => {
        const owner = await user();
        const chrome = await signIn(owner.email, agents.chromeWindows);
        await signIn(owner.email, "curl/8.5.0");
        await signIn(owner.email);

        // The restricted session the password step issued and the full session
        // it rotated into carry the same label.
        const rows = (
          await admin.query(
            "SELECT * FROM sessions WHERE user_id = $1 ORDER BY created_at, id",
            [owner.id],
          )
        ).rows;
        assert.deepEqual(
          rows.map((row) => [row.purpose, row.device_label]),
          [
            ["password_verified", "Chrome · Windows"],
            ["full", "Chrome · Windows"],
            ["password_verified", null],
            ["full", null],
            ["password_verified", null],
            ["full", null],
          ],
        );
        // Only the label: the raw User-Agent is nowhere in the row, and the
        // table has no column that could hold it or an address.
        const dump = JSON.stringify(rows);
        for (const fragment of ["Mozilla", "AppleWebKit", "curl", "Win64"])
          assert.ok(!dump.includes(fragment), fragment);
        const columns = (
          await admin.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = $1 AND table_name = 'sessions'`,
            [name],
          )
        ).rows.map((row) => row.column_name);
        assert.ok(columns.includes("device_label"));
        for (const column of columns)
          assert.doesNotMatch(column, /agent|ip|addr|host/, column);

        assert.deepEqual(
          accountView(await account.summary(chrome.token)).sessions.map(
            (s) => s.device,
          ),
          [unknownDevice, unknownDevice, "Chrome · Windows"],
        );
        assert.equal(unknownDevice, "Unknown device");
      },
    );

    await t.test(
      "a label never fails a sign-in, and the column holds at most 64 characters",
      async () => {
        const owner = await user();
        for (const label of ["x".repeat(65), "", "Chrome · Plan 9"]) {
          const issued = await credentials.login(
            owner.email,
            password,
            "fixture",
            label,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT device_label FROM sessions WHERE id = $1",
                [issued.session.id],
              )
            ).rows[0].device_label,
            null,
            label,
          );
        }
        const { id } = await full(owner.id);
        for (const label of ["x".repeat(65), ""])
          await assert.rejects(
            admin.query("UPDATE sessions SET device_label = $2 WHERE id = $1", [
              id,
              label,
            ]),
            /sessions_device_label/,
          );
        await admin.query(
          "UPDATE sessions SET device_label = $2 WHERE id = $1",
          [id, "x".repeat(64)],
        );
      },
    );

    await t.test(
      "the list: two live full sessions, newest first, in UTC; revoked, expired, restricted and stale-version ones are left out",
      async () => {
        const owner = await user();
        // Issued on the old version, then left behind by a version change.
        await full(owner.id);
        await admin.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1",
          [owner.id],
        );
        const older = await signIn(owner.email, agents.chromeWindows);
        const newer = await signIn(owner.email, agents.firefoxMac);
        const ended = await full(owner.id);
        assert.equal(await store.revokeCurrentSession(ended.token), true);
        await expire((await full(owner.id)).id);
        await restricted(owner.id);
        // Another account's session is never this account's.
        await full((await user()).id);
        // Draft B's own times, so the card's words are known exactly.
        await admin.query("UPDATE sessions SET created_at = $2 WHERE id = $1", [
          older.id,
          new Date("2026-11-12T23:58:00Z"),
        ]);
        await admin.query("UPDATE sessions SET created_at = $2 WHERE id = $1", [
          newer.id,
          new Date("2026-11-13T09:12:00Z"),
        ]);
        const audited = (await audits(owner.id)).length;

        for (const reader of [newer, older])
          assert.deepEqual((await account.summary(reader.token)).sessions, [
            {
              id: newer.id,
              label: "Firefox · macOS",
              createdAt: new Date("2026-11-13T09:12:00Z"),
              current: reader === newer,
            },
            {
              id: older.id,
              label: "Chrome · Windows",
              createdAt: new Date("2026-11-12T23:58:00Z"),
              current: reader === older,
            },
          ]);
        assert.deepEqual(
          accountView(await account.summary(older.token)).sessions,
          [
            {
              id: newer.id,
              device: "Firefox · macOS",
              since: "13 Nov 09:12 UTC",
              sinceIso: "2026-11-13T09:12:00.000Z",
              current: false,
            },
            {
              id: older.id,
              device: "Chrome · Windows",
              since: "12 Nov 23:58 UTC",
              sinceIso: "2026-11-12T23:58:00.000Z",
              current: true,
            },
          ],
        );
        // Reading the card writes nothing.
        assert.equal((await audits(owner.id)).length, audited);
      },
    );

    await t.test(
      "waiting sign-ins: only live restricted sessions on the current version are counted, and Sign out all other sessions ends them",
      async () => {
        const owner = await user();
        // Left behind by a version change: not counted.
        await restricted(owner.id);
        await admin.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1",
          [owner.id],
        );
        const here = await full(owner.id);
        const waiting = [await restricted(owner.id), await restricted(owner.id)];
        // Signed out, expired, and another account's: not counted.
        const ended = await restricted(owner.id);
        assert.equal(await store.revokeCurrentSession(ended.token), true);
        await expire((await restricted(owner.id)).id);
        await restricted((await user()).id);

        const summary = await account.summary(here.token);
        assert.equal(summary.waiting, 2);
        // Counted, never listed: the only listed session is this one.
        assert.deepEqual(
          summary.sessions.map((s) => s.id),
          [here.id],
        );
        assert.equal(accountView(summary).waiting, 2);

        const response = await post("revoke-others", { token: here.token });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Other sessions signed out.",
          // The two waiting, and the stale-version one (`revokeSessionsExcept`
          // ends every unrevoked, unexpired other session, as before).
          data: { revoked: 3 },
        });
        for (const session of waiting)
          assert.equal(await live(session.token), false);
        assert.equal((await account.summary(here.token)).waiting, 0);
        assert.equal(await live(here.token), true);
      },
    );

    await t.test(
      "Sign out all other sessions: every other session of the account ends, whatever its purpose; this one stays",
      async () => {
        const owner = await user();
        const here = await signIn(owner.email, agents.chromeWindows);
        const phone = await signIn(owner.email, agents.safariIos);
        const laptop = await full(owner.id);
        // A sign-in still at its two-step step is not on the card, but ends too.
        const midway = await restricted(owner.id);
        const stranger = await user();
        const theirs = await full(stranger.id);
        const version = await authVersion(owner.id);

        const response = await post("revoke-others", { token: here.token });
        assert.equal(response.status, 200);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Other sessions signed out.",
          data: { revoked: 3 },
        });
        for (const other of [phone, laptop, midway])
          assert.equal(await live(other.token), false);
        assert.equal(await live(here.token), true);
        assert.equal(await live(theirs.token), true);
        assert.equal(await authVersion(owner.id), version);
        assert.deepEqual(
          (await account.summary(here.token)).sessions.map((s) => s.id),
          [here.id],
        );
        assert.deepEqual(await audits(owner.id), [
          {
            action: "session_revoke_others",
            actor_user_id: owner.id,
            target_user_id: owner.id,
            metadata: null,
          },
        ]);
        assert.deepEqual(await audits(stranger.id), []);

        // Nothing left to end: the same success, and nothing written.
        const again = await post("revoke-others", { token: here.token });
        assert.equal(again.status, 200);
        assert.deepEqual(await again.json(), {
          code: 0,
          message: "No other session was signed in.",
          data: { revoked: 0 },
        });
        assert.equal((await audits(owner.id)).length, 1);
      },
    );

    await t.test(
      "an ended, unknown or another account's session id: nothing changes, the same answer as an ended session",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        const ended = await full(owner.id);
        assert.equal(await store.revokeCurrentSession(ended.token), true);
        const expired = await full(owner.id);
        await expire(expired.id);
        const midway = await restricted(owner.id);
        const stranger = await user();
        const theirs = await full(stranger.id);

        const bodies: string[] = [];
        for (const id of [
          ended.id,
          expired.id,
          midway.id,
          randomUUID(),
          theirs.id,
        ]) {
          const response = await revoke(here.token, id);
          assert.equal(response.status, 200, id);
          noStore(response);
          bodies.push(await response.text());
        }
        for (const body of bodies) assert.equal(body, bodies[0]);
        assert.deepEqual(JSON.parse(bodies[0]), {
          code: 0,
          message: "That session had already ended.",
          data: { revoked: 0 },
        });

        assert.equal(await live(theirs.token), true);
        assert.equal(await live(midway.token), true);
        assert.equal(await live(here.token), true);
        assert.equal(
          (
            await admin.query("SELECT revoked_at FROM sessions WHERE id = $1", [
              expired.id,
            ])
          ).rows[0].revoked_at,
          null,
        );
        assert.deepEqual(await audits(owner.id), []);
        assert.deepEqual(await audits(stranger.id), []);
      },
    );

    await t.test(
      "the caller's own session id is a 400 and nothing changes",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        const response = await revoke(here.token, here.id);
        assert.equal(response.status, 400);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: "invalid_request",
          message: "Identity service: invalid_request.",
        });
        assert.equal(await live(here.token), true);
        assert.deepEqual(await audits(owner.id), []);
      },
    );

    await t.test(
      "a bad request is 403 / 413 / 400, checked before anything is written",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        const other = await full(owner.id);
        const body = JSON.stringify({ sessionId: other.id });

        for (const path of ["revoke", "revoke-others"] as const) {
          // The exact Origin comes first, whatever the body.
          for (const wrong of [
            null,
            "null",
            `${origin}.evil`,
            "http://identity.example.test",
          ]) {
            const response = await post(path, {
              token: here.token,
              origin: wrong,
              body: "x".repeat(9000),
            });
            assert.equal(response.status, 403, `${path} ${wrong}`);
            noStore(response);
            assert.equal((await response.json()).code, "forbidden");
          }
          const large = await post(path, {
            token: here.token,
            body: JSON.stringify({ sessionId: "x".repeat(9000) }),
          });
          assert.equal(large.status, 413, path);
          noStore(large);
          assert.equal((await large.json()).code, "body_too_large");
          for (const options of [
            { body: "[]" },
            { body: "not json" },
            { body: "{}", contentType: "text/plain" },
            { body: JSON.stringify({ sessionId: other.id, userId: owner.id }) },
          ]) {
            const response = await post(path, { token: here.token, ...options });
            assert.equal(response.status, 400, `${path} ${options.body}`);
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
        }
        // Signing out all others takes no keys at all.
        const extra = await post("revoke-others", { token: here.token, body });
        assert.equal(extra.status, 400);
        // A malformed or missing id.
        for (const bad of [
          "not-a-uuid",
          other.id.toUpperCase(),
          `${other.id}x`,
          42,
          null,
          undefined,
          { id: other.id },
        ]) {
          const response = await revoke(here.token, bad);
          assert.equal(response.status, 400, String(bad));
          noStore(response);
        }
        // Without a live full session the token answers first, whatever the id.
        const anonymous = await post("revoke", {
          body: JSON.stringify({ sessionId: "not-a-uuid" }),
        });
        assert.equal(anonymous.status, 401);
        noStore(anonymous);
        const midway = await restricted(owner.id);
        assert.equal((await revoke(midway.token, other.id)).status, 403);
        assert.equal(
          (await post("revoke-others", { token: midway.token })).status,
          403,
        );
        const ended = await full(owner.id);
        assert.equal(await store.revokeCurrentSession(ended.token), true);
        assert.equal((await revoke(ended.token, other.id)).status, 401);
        assert.equal(
          (await post("revoke-others", { token: ended.token })).status,
          401,
        );
        // A fault is the sanitized 503.
        const faulty = sessionHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        const failure = await faulty.revoke(
          new Request(`${origin}/api/identity/sessions/revoke`, {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body,
          }),
        );
        assert.equal(failure.status, 503);
        noStore(failure);
        assert.doesNotMatch(await failure.text(), /secret|private-host/);

        for (const session of [here, other, midway])
          assert.equal(await live(session.token), true);
        assert.deepEqual(await audits(owner.id), []);
      },
    );

    await t.test(
      "a sign-out commits with its audit row or not at all",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        const other = await full(owner.id);
        await admin.query(
          `ALTER TABLE identity_audit_events ADD CONSTRAINT test_session_audit_failure
             CHECK (action NOT IN ('session_revoke','session_revoke_others')) NOT VALID`,
        );
        try {
          assert.equal((await revoke(here.token, other.id)).status, 503);
          assert.equal(
            (await post("revoke-others", { token: here.token })).status,
            503,
          );
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_session_audit_failure",
          );
        }
        assert.equal(await live(other.token), true);
        assert.equal(await live(here.token), true);
        assert.deepEqual(await audits(owner.id), []);
      },
    );

    await t.test(
      "a database error reads as the page's failure line, with no values",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        assert.ok(await settleAccount(account.summary(here.token)));
        // The session list's own statement fails after the session check passed.
        await admin.query(
          "ALTER TABLE sessions RENAME COLUMN device_label TO device_label_away",
        );
        try {
          await assert.rejects(
            account.summary(here.token),
            (error: unknown) => !(error instanceof IdentityFailure),
          );
          assert.equal(await settleAccount(account.summary(here.token)), null);
        } finally {
          await admin.query(
            "ALTER TABLE sessions RENAME COLUMN device_label_away TO device_label",
          );
        }
        assert.deepEqual(
          (await settleAccount(account.summary(here.token)))?.sessions.map(
            (s) => [s.id, s.current],
          ),
          [[here.id, true]],
        );
      },
    );
  } finally {
    await pool?.end();
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
