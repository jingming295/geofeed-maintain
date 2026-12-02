import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { hash } from "@node-rs/argon2";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresAccount } from "../../src/infra/db/account";
import {
  hashPlainPassword,
  passwordOptions,
  verifyPlainPassword,
} from "../../src/modules/identity/application/password";
import { digestToken } from "../../src/modules/identity/application/service";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { passwordHandlers } from "../../src/server/identity/password-http";
import { fixture, noStore, testSchema } from "./catalog-fixture";

/** A 429's `Retry-After`: the seconds left in the refusing window, 1–900. */
const retryWithinWindow = (response: Response) => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 900;
};

/*
 * Story 9.4: the account page's password change, one subtest per row of the
 * plan's I/O matrix, every request through the real handler with a real
 * `Request`. Browsers sign in for real: the password step goes through the
 * login handler and the second factor is the test verifier rotating that
 * session exactly as the MFA routes do. Each row ends by signing in with the
 * old and the new password, and "nothing changes" is a before/after snapshot
 * of every row the change could touch.
 */

const config = readPostgresConfig(process.env, "test");
const origin = "https://identity.example.test";
const password = "correct horse battery staple";
const replacement = "a brand-new passphrase 🔐 for this account";
const keys = { active: "test", keys: { test: randomBytes(32) } };

const agents = {
  chromeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  safariIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
};

const unauthenticated = {
  code: "unauthenticated",
  message: "Identity service: unauthenticated.",
};
const invalidRequest = {
  code: "invalid_request",
  message: "Identity service: invalid_request.",
};

const isFailure = (code: string) => (error: unknown) =>
  error instanceof IdentityFailure && error.code === code;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** The session cookie a successful change sets: the new token and its expiry. */
function issuedCookie(response: Response): { token: string; expires: string } {
  const match =
    /^geofeed_pg_session=([A-Za-z0-9_-]{43}); Expires=([^;]+); Path=\/; HttpOnly; SameSite=Lax; Secure$/.exec(
      response.headers.get("set-cookie") ?? "",
    );
  assert.ok(match, "the answer sets the session cookie");
  return { token: match[1], expires: match[2] };
}

test("PostgreSQL password change", { timeout: 180_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "password_change_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const account = new PostgresAccount(store);
    const credentials = new PostgresCredentials(pool, store, { keys, origin });
    const handlers = passwordHandlers(() => ({
      credentials,
      origin,
      secure: true,
      source: { mode: "shared" },
    }));
    const login = handlers("login");
    const change = handlers("change-password");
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
    // The password step through the login handler: its status, and the
    // restricted session's token when it signed in.
    async function passwordStep(
      email: string,
      secret: string,
      userAgent?: string,
    ) {
      const response = await login(
        new Request(`${origin}/api/identity/login`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            ...(userAgent ? { "user-agent": userAgent } : {}),
          },
          body: JSON.stringify({ email, password: secret }),
        }),
      );
      const token = /^geofeed_pg_session=([A-Za-z0-9_-]{43});/.exec(
        response.headers.get("set-cookie") ?? "",
      )?.[1];
      return { status: response.status, token };
    }
    // A browser signing in: the password step, then the second factor.
    async function signIn(email: string, userAgent?: string) {
      const step = await passwordStep(email, password, userAgent);
      assert.equal(step.status, 200);
      assert.ok(step.token);
      const issued = await store.rotateSession(step.token, "full", fixture);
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
    // A sign-in stopped at the two-step step.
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
    // A reset link waiting in the outbox, as "Forgot password" leaves it.
    const pendingReset = (email: string) =>
      credentials.requestMail(email, "reset_password", "fixture");
    // Every subtest starts with fresh budgets; the limits have their own.
    const resetLimits = () => admin.query("DELETE FROM identity_rate_counters");

    const post = (
      options: {
        token?: string;
        body?: string;
        origin?: string | null;
        contentType?: string;
        ip?: string;
        handler?: (request: Request) => Promise<Response>;
      } = {},
    ) => {
      const headers: Record<string, string> = {
        "content-type": options.contentType ?? "application/json",
      };
      if (options.origin !== null) headers.origin = options.origin ?? origin;
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      if (options.ip) headers["x-real-ip"] = options.ip;
      return (options.handler ?? change)(
        new Request(`${origin}/api/identity/change-password`, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        }),
      );
    };
    const changeWith = (
      token: string,
      currentPassword: unknown,
      newPassword: unknown,
    ) =>
      post({ token, body: JSON.stringify({ currentPassword, newPassword }) });

    const live = async (token: string) =>
      (await store.currentSession(token)) !== null;
    const authVersion = async (userId: string) =>
      (
        await admin.query("SELECT auth_version FROM users WHERE id = $1", [
          userId,
        ])
      ).rows[0].auth_version as number;
    const credential = async (userId: string) =>
      (
        await admin.query(
          `SELECT password_hash AS "passwordHash", credential_scheme AS "credentialScheme"
             FROM users WHERE id = $1`,
          [userId],
        )
      ).rows[0];
    const sessionRow = async (sessionId: string) =>
      (await admin.query("SELECT * FROM sessions WHERE id = $1", [sessionId]))
        .rows[0];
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
    // Every row a password change could touch, for "nothing changes".
    const state = async (userId: string) => ({
      user: (
        await admin.query(
          "SELECT password_hash, credential_scheme, auth_version, updated_at FROM users WHERE id = $1",
          [userId],
        )
      ).rows[0],
      sessions: (
        await admin.query(
          "SELECT * FROM sessions WHERE user_id = $1 ORDER BY created_at, id",
          [userId],
        )
      ).rows,
      tokens: (
        await admin.query(
          "SELECT * FROM identity_tokens WHERE user_id = $1 ORDER BY created_at, id",
          [userId],
        )
      ).rows,
      mail: (
        await admin.query(
          `SELECT m.* FROM mail_outbox m JOIN identity_tokens t ON t.id = m.token_id
            WHERE t.user_id = $1 ORDER BY m.created_at, m.id`,
          [userId],
        )
      ).rows,
      audits: await audits(userId),
    });
    // Signs in with each password: only `works` gets past the password step.
    async function onlySignsIn(
      email: string,
      works: string,
      refused: readonly string[],
    ) {
      for (const secret of refused)
        assert.equal((await passwordStep(email, secret)).status, 401, secret);
      assert.equal((await passwordStep(email, works)).status, 200, works);
    }

    await t.test(
      "a change: new cookie with the same expiry, the other full session and the two-step sign-in end, this one stays, only the new password signs in",
      async () => {
        await resetLimits();
        const owner = await user();
        const here = await signIn(owner.email, agents.chromeWindows);
        const other = await signIn(owner.email, agents.safariIos);
        const midway = await restricted(owner.id);
        const stranger = await user();
        const theirs = await full(stranger.id);
        await pendingReset(owner.email);
        const version = await authVersion(owner.id);
        const before = await sessionRow(here.id);

        const response = await changeWith(here.token, password, replacement);
        assert.equal(response.status, 200);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Password changed. Other sessions were signed out.",
          data: { revoked: 2 },
        });
        const cookie = issuedCookie(response);
        assert.notEqual(cookie.token, here.token);
        assert.equal(cookie.expires, before.expires_at.toUTCString());

        // This browser: the same row under the new token and version; its
        // sign-in time, label, expiry and factor evidence are untouched.
        const after = await sessionRow(here.id);
        assert.equal(after.token_digest, digestToken(cookie.token));
        assert.equal(after.auth_version, version + 1);
        assert.equal(after.revoked_at, null);
        const kept = (row: Record<string, unknown>) => {
          const rest = { ...row };
          delete rest.token_digest;
          delete rest.auth_version;
          return rest;
        };
        assert.deepEqual(kept(after), kept(before));
        assert.equal(after.device_label, "Chrome · Windows");
        assert.equal(await live(here.token), false);
        assert.equal(
          (await store.currentSession(cookie.token))?.session.id,
          here.id,
        );
        // Its Sessions card lists only itself.
        assert.deepEqual(
          (await account.summary(cookie.token)).sessions.map((s) => [
            s.id,
            s.current,
          ]),
          [[here.id, true]],
        );

        // The second browser and the sign-in stopped at two-step have ended:
        // their next page load goes to sign-in. Another account is untouched.
        for (const ended of [other, midway]) {
          assert.equal(await live(ended.token), false);
          assert.notEqual((await sessionRow(ended.id)).revoked_at, null);
        }
        await assert.rejects(
          store.requireCapability(other.token, "private_read"),
          isFailure("unauthenticated"),
        );
        assert.equal(await live(theirs.token), true);

        // The credential: Argon2id of the new password, one version later.
        const stored = await credential(owner.id);
        assert.equal(stored.credentialScheme, "argon2id");
        assert.equal(await verifyPlainPassword(replacement, stored), true);
        assert.equal(await verifyPlainPassword(password, stored), false);
        assert.equal(await authVersion(owner.id), version + 1);
        // The reset link is consumed and its mail cancelled.
        const { tokens, mail } = await state(owner.id);
        assert.equal(tokens.length, 1);
        assert.notEqual(tokens[0].consumed_at, null);
        assert.deepEqual(
          mail.map((m) => [m.state, m.ciphertext]),
          [["cancelled", null]],
        );
        // Audited once, actor and target the owner, with nothing in it.
        assert.deepEqual(await audits(owner.id), [
          {
            action: "password_change",
            actor_user_id: owner.id,
            target_user_id: owner.id,
            metadata: null,
          },
        ]);
        assert.deepEqual(await audits(stranger.id), []);

        await onlySignsIn(owner.email, replacement, [password]);
      },
    );

    await t.test(
      "a legacy hash: the change succeeds and the credential is stored as argon2id",
      async () => {
        await resetLimits();
        for (const scheme of [
          "legacy_double_sha256",
          "argon2id_sha256",
        ] as const) {
          const owner = await user();
          // Legacy passwords may be shorter than today's rule.
          const old = "oldpwd";
          const encoded =
            scheme === "legacy_double_sha256"
              ? sha(sha(old) + "m/tK+e3N:Pdn:SIwo4CN")
              : await hash(sha(old), passwordOptions);
          await admin.query(
            "UPDATE users SET credential_scheme = $2, password_hash = $3 WHERE id = $1",
            [owner.id, scheme, encoded],
          );
          const here = await full(owner.id);

          const response = await changeWith(here.token, old, replacement);
          assert.equal(response.status, 200, scheme);
          noStore(response);
          // The only session: nothing else to sign out.
          assert.deepEqual(await response.json(), {
            code: 0,
            message: "Password changed.",
            data: { revoked: 0 },
          });
          assert.equal(
            (await store.currentSession(issuedCookie(response).token))?.session
              .id,
            here.id,
          );
          const stored = await credential(owner.id);
          assert.equal(stored.credentialScheme, "argon2id");
          assert.match(stored.passwordHash, /^\$argon2id\$/);
          assert.equal(await verifyPlainPassword(replacement, stored), true);
          await onlySignsIn(owner.email, replacement, [old]);
        }
      },
    );

    await t.test(
      "a wrong current password is a 401 and nothing changes",
      async () => {
        await resetLimits();
        const owner = await user();
        const here = await signIn(owner.email);
        const other = await full(owner.id);
        await pendingReset(owner.email);
        const before = await state(owner.id);

        for (const wrong of [
          "not the password",
          password.toUpperCase(),
          ` ${password}`,
        ]) {
          const response = await changeWith(here.token, wrong, replacement);
          assert.equal(response.status, 401, wrong);
          noStore(response);
          assert.equal(response.headers.get("set-cookie"), null);
          assert.deepEqual(await response.json(), unauthenticated);
        }
        assert.deepEqual(await state(owner.id), before);
        assert.equal(await live(here.token), true);
        assert.equal(await live(other.token), true);
        await onlySignsIn(owner.email, password, [replacement]);
      },
    );

    await t.test(
      "a weak or missing new password is a 400 and nothing changes; 12 and 128 code points are accepted",
      async () => {
        const owner = await user();
        const here = await full(owner.id);
        const other = await full(owner.id);
        const before = await state(owner.id);

        for (const body of [
          { currentPassword: password, newPassword: "x".repeat(11) },
          // Code points, not UTF-16 units: eleven of them is 22 units.
          { currentPassword: password, newPassword: "🔐".repeat(11) },
          { currentPassword: password, newPassword: "x".repeat(129) },
          { currentPassword: password, newPassword: `${"x".repeat(12)}\ud800` },
          { currentPassword: password },
          { currentPassword: password, newPassword: 123456789012 },
          { currentPassword: password, newPassword: null },
          { newPassword: replacement },
          { currentPassword: "", newPassword: replacement },
        ]) {
          await resetLimits();
          const response = await post({
            token: here.token,
            body: JSON.stringify(body),
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          assert.deepEqual(await response.json(), invalidRequest);
        }
        assert.deepEqual(await state(owner.id), before);
        assert.equal(await live(here.token), true);
        assert.equal(await live(other.token), true);

        // The bounds themselves pass: twelve code points of 2 UTF-16 units
        // each, then 128 code points.
        await resetLimits();
        const twelve = "🔐".repeat(12);
        const first = await changeWith(here.token, password, twelve);
        assert.equal(first.status, 200);
        const longest = "x".repeat(128);
        const second = await changeWith(
          issuedCookie(first).token,
          twelve,
          longest,
        );
        assert.equal(second.status, 200);
        await onlySignsIn(owner.email, longest, [password, twelve]);
      },
    );

    await t.test(
      "raced: two changes at once from two sessions of the account, one succeeds and the other changes nothing (401)",
      async () => {
        await resetLimits();
        const owner = await user();
        const first = await signIn(owner.email, agents.chromeWindows);
        const second = await signIn(owner.email, agents.safariIos);
        const version = await authVersion(owner.id);
        const choices = [
          "the first browser's new password",
          "the second browser's new password",
        ];

        const responses = await Promise.all([
          changeWith(first.token, password, choices[0]),
          changeWith(second.token, password, choices[1]),
        ]);
        assert.deepEqual(
          responses.map((r) => r.status).sort((a, b) => a - b),
          [200, 401],
        );
        const won = responses.findIndex((r) => r.status === 200);
        const lost = 1 - won;
        const sessions = [first, second];
        assert.deepEqual(await responses[lost].json(), unauthenticated);
        assert.equal(responses[lost].headers.get("set-cookie"), null);

        // One change: one version step, one audit row, the winner's password.
        assert.equal(await authVersion(owner.id), version + 1);
        assert.deepEqual(
          (await audits(owner.id)).map((a) => a.action),
          ["password_change"],
        );
        // The winner stays signed in under its new cookie; the loser has ended.
        assert.equal(
          (await store.currentSession(issuedCookie(responses[won]).token))
            ?.session.id,
          sessions[won].id,
        );
        assert.equal(await live(sessions[lost].token), false);
        await onlySignsIn(owner.email, choices[won], [password, choices[lost]]);
      },
    );

    await t.test(
      "a credential that moved between the check and the lock is refused (401) with nothing written",
      async () => {
        const moved = await hashPlainPassword("moved in between password");
        for (const move of [
          ["the hash", "UPDATE users SET password_hash = $2 WHERE id = $1"],
          [
            "the scheme",
            "UPDATE users SET credential_scheme = 'argon2id_sha256' WHERE id = $1 AND $2::text IS NOT NULL",
          ],
          [
            "the version",
            "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1 AND $2::text IS NOT NULL",
          ],
        ] as const) {
          await resetLimits();
          const owner = await user();
          const here = await full(owner.id);
          const other = await full(owner.id);
          let before: Awaited<ReturnType<typeof state>> | undefined;
          // The proof is taken outside the lock; this lands just after it.
          const original = store.changePassword.bind(store);
          store.changePassword = async (token, write) => {
            await admin.query(move[1], [owner.id, moved]);
            before = await state(owner.id);
            return original(token, write);
          };
          let response: Response;
          try {
            response = await changeWith(here.token, password, replacement);
          } finally {
            store.changePassword = original;
          }
          assert.equal(response.status, 401, move[0]);
          noStore(response);
          assert.deepEqual(await response.json(), unauthenticated);
          assert.ok(before);
          assert.deepEqual(await state(owner.id), before, move[0]);
          if (move[0] !== "the version") {
            assert.equal(await live(here.token), true);
            assert.equal(await live(other.token), true);
          }
        }
      },
    );

    await t.test(
      "not allowed: no cookie, an ended, stale-version or restricted session is a 401, the owner's budget is untouched, and nothing changes",
      async () => {
        await resetLimits();
        const owner = await user();
        // Issued on the old version, then left behind by a version change.
        const stale = await full(owner.id);
        await admin.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1",
          [owner.id],
        );
        const here = await full(owner.id);
        const ended = await full(owner.id);
        assert.equal(await store.revokeCurrentSession(ended.token), true);
        const expired = await full(owner.id);
        await expire(expired.id);
        const midway = await restricted(owner.id);
        const before = await state(owner.id);
        const body = JSON.stringify({
          currentPassword: password,
          newPassword: replacement,
        });

        for (const [label, token] of [
          ["no cookie", undefined],
          ["a malformed cookie", "not-a-session-token"],
          ["an unknown token", randomBytes(32).toString("base64url")],
          ["a signed-out session", ended.token],
          ["an expired session", expired.token],
          ["a stale-version session", stale.token],
          // A sign-in stopped at two-step knows the password but is not a
          // full session: it may not spend the owner's budget either.
          ["a restricted session", midway.token],
        ] as const) {
          // Seven dead cookies from one source would pass the shared
          // "invalid-session" pair's five: only that bucket is cleared, so a
          // charge to the owner would still show below.
          await admin.query(
            "DELETE FROM identity_rate_counters WHERE bucket = $1",
            [
              `change-password:pair:${sha(JSON.stringify(["shared-ingress", "invalid-session"]))}`,
            ],
          );
          const response = await post({ token, body });
          assert.equal(response.status, 401, label);
          noStore(response);
          assert.deepEqual(await response.json(), unauthenticated);
          assert.equal(response.headers.get("set-cookie"), null, label);
        }
        // None of them names a live full session: their tries count against
        // "invalid-session" and leave the owner's budget alone.
        assert.deepEqual(
          (
            await admin.query(
              "SELECT bucket FROM identity_rate_counters WHERE bucket = ANY($1::text[])",
              [
                [
                  `change-password:account:${sha(owner.id)}`,
                  `change-password:pair:${sha(JSON.stringify(["shared-ingress", owner.id]))}`,
                ],
              ],
            )
          ).rows,
          [],
        );

        assert.deepEqual(await state(owner.id), before);
        assert.equal(await live(here.token), true);
        assert.equal(await live(midway.token), true);
        await onlySignsIn(owner.email, password, [replacement]);
      },
    );

    await t.test(
      "too many: the 6th try from one source in 15 minutes is a 429 with the seconds left as Retry-After, and the account allows 10",
      async () => {
        await resetLimits();
        const owner = await user();
        const here = await full(owner.id);
        const before = await state(owner.id);
        const correct = JSON.stringify({
          currentPassword: password,
          newPassword: replacement,
        });
        const wrong = JSON.stringify({
          currentPassword: "not the password",
          newPassword: replacement,
        });

        // Every try counts, whatever it holds: the limiter runs before either
        // password is validated or verified.
        const statuses: number[] = [];
        for (const body of [
          wrong,
          JSON.stringify({ currentPassword: password, newPassword: "short" }),
          wrong,
          JSON.stringify({ currentPassword: password }),
          wrong,
        ])
          statuses.push((await post({ token: here.token, body })).status);
        assert.deepEqual(statuses, [401, 400, 401, 400, 401]);
        const sixth = await post({ token: here.token, body: correct });
        assert.equal(sixth.status, 429);
        noStore(sixth);
        assert.ok(retryWithinWindow(sixth));
        assert.deepEqual(await sixth.json(), {
          code: "rate_limited",
          message: "Too many attempts. Try again later.",
        });
        assert.deepEqual(await state(owner.id), before);

        // Another source has its own five, but the account stops at ten.
        const elsewhere = passwordHandlers(() => ({
          credentials,
          origin,
          secure: true,
          source: { mode: "trusted-ingress", header: "x-real-ip" },
        }))("change-password");
        const from = (body: string) =>
          post({
            token: here.token,
            body,
            ip: "192.0.2.7",
            handler: elsewhere,
          });
        for (let i = 0; i < 4; i++)
          assert.equal((await from(wrong)).status, 401, `try ${7 + i}`);
        const eleventh = await from(correct);
        assert.equal(eleventh.status, 429);
        assert.ok(retryWithinWindow(eleventh));
        assert.deepEqual(await state(owner.id), before);
        await onlySignsIn(owner.email, password, [replacement]);

        // Once the window has passed, the same change goes through.
        await admin.query(
          "UPDATE identity_rate_counters SET expires_at = clock_timestamp() - interval '1 second'",
        );
        assert.equal(
          (await post({ token: here.token, body: correct })).status,
          200,
        );
      },
    );

    await t.test(
      "a bad request is 403 / 413 / 400 and nothing changes; a fault is the sanitized 503",
      async () => {
        await resetLimits();
        const owner = await user();
        const here = await full(owner.id);
        const before = await state(owner.id);
        const body = JSON.stringify({
          currentPassword: password,
          newPassword: replacement,
        });

        // The exact Origin comes first, whatever the body.
        for (const wrong of [
          null,
          "null",
          `${origin}.evil`,
          "http://identity.example.test",
        ]) {
          const response = await post({
            token: here.token,
            origin: wrong,
            body: "x".repeat(9000),
          });
          assert.equal(response.status, 403, String(wrong));
          noStore(response);
          assert.equal((await response.json()).code, "forbidden");
        }
        const large = await post({
          token: here.token,
          body: JSON.stringify({
            currentPassword: password,
            newPassword: "x".repeat(9000),
          }),
        });
        assert.equal(large.status, 413);
        noStore(large);
        assert.deepEqual(await large.json(), {
          code: "body_too_large",
          message: "Request body is too large.",
        });
        for (const options of [
          {
            body: JSON.stringify({
              currentPassword: password,
              newPassword: replacement,
              userId: owner.id,
            }),
          },
          {
            body: JSON.stringify({
              currentPassword: password,
              newPassword: replacement,
              password: replacement,
            }),
          },
          { body: JSON.stringify({ password, newPassword: replacement }) },
          { body: "[]" },
          { body: "not json" },
          { body, contentType: "text/plain" },
        ]) {
          const response = await post({ token: here.token, ...options });
          assert.equal(response.status, 400, options.body);
          noStore(response);
          assert.deepEqual(await response.json(), invalidRequest);
        }
        assert.deepEqual(await state(owner.id), before);
        assert.equal(await live(here.token), true);

        const faulty = passwordHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        })("change-password");
        const failure = await post({
          token: here.token,
          body,
          handler: faulty,
        });
        assert.equal(failure.status, 503);
        noStore(failure);
        assert.doesNotMatch(await failure.text(), /secret|private-host/);
        await onlySignsIn(owner.email, password, [replacement]);
      },
    );

    await t.test(
      "one transaction: when the audit row fails, the hash, version, revokes, token swap and consumed links all roll back",
      async () => {
        await resetLimits();
        const owner = await user();
        const here = await signIn(owner.email);
        const other = await full(owner.id);
        const midway = await restricted(owner.id);
        await pendingReset(owner.email);
        const before = await state(owner.id);
        await admin.query(
          `ALTER TABLE identity_audit_events ADD CONSTRAINT test_password_change_failure
             CHECK (action <> 'password_change') NOT VALID`,
        );
        let response: Response;
        try {
          response = await changeWith(here.token, password, replacement);
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_password_change_failure",
          );
        }
        assert.equal(response.status, 503);
        noStore(response);
        assert.equal(response.headers.get("set-cookie"), null);
        assert.doesNotMatch(
          await response.text(),
          /constraint|SQL|password_hash|argon2/i,
        );
        assert.deepEqual(await state(owner.id), before);
        for (const session of [here, other, midway])
          assert.equal(await live(session.token), true);
        await onlySignsIn(owner.email, password, [replacement]);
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
