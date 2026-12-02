import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { generate } from "otplib";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresMfa } from "../../src/infra/db/identity-mfa";
import { PostgresPasskey } from "../../src/infra/db/identity-passkey";
import { PostgresAdmin } from "../../src/infra/db/admin";
import {
  parseMfaResetInput,
  parseTargetUserId,
} from "../../src/modules/catalog/domain/admin";
import { mfaResetNoteMax } from "../../src/modules/shared/limits";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import { decryptMail, mailAAD } from "../../src/infra/mail/crypto";
import { MailOutbox } from "../../src/infra/mail/outbox";
import { enqueueIdentityToken } from "../../src/infra/db/identity-tokens";
import { createTotp } from "../../src/infra/security/totp";
import { createRecoveryCodes } from "../../src/infra/security/recovery";
import { authenticator } from "./passkey-fixture";
import { fixture, invalid, noStore } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
// Admin HTTP origin and WebAuthn RP origin are different knobs; keeping them
// apart proves the reset never borrows the Passkey configuration.
const origin = "https://admin.example";
const api = `${origin}/api/admin`;
const mailKeys = { active: "test", keys: { test: randomBytes(32) } };
const passkeyConfig = {
  origin: "https://identity.example.test",
  rpId: "identity.example.test",
};
const password = "MFA reset test password";
const denied = (promise: Promise<unknown>) =>
  assert.rejects(promise, IdentityFailure);
const timestamp = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString();

type UserOptions = {
  role?: "user" | "platform_admin";
  status?: "pending" | "active" | "disabled";
  verified?: boolean;
  deleted?: boolean;
};

test("PostgreSQL administrator MFA reset", { timeout: 240_000 }, async (t) => {
  const root = createPostgresPool(config);
  const owner = await root.connect();
  const name = `mfa_reset_${randomUUID().replaceAll("-", "")}`;
  const schema = quoteSchema(name);
  let pool: Pool | undefined;
  let created = false;
  try {
    assert.match(
      (await owner.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await owner.query("SHOW server_version")).rows[0].server_version}`,
    );
    await owner.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await owner.query(`SET search_path TO ${schema}`);
    await migrateConnection(owner, name);
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const credentials = new PostgresCredentials(pool, store, {
      keys: mailKeys,
      origin,
    });
    const mfa = new PostgresMfa(pool, store, mailKeys, credentials);
    const passkey = new PostgresPasskey(
      pool,
      store,
      mailKeys,
      credentials,
      passkeyConfig,
    );
    const gateway = new PostgresAdmin(store, () => ({
      keys: mailKeys,
      origin,
    }));
    const handlers = adminHandlers(() => ({ admin: gateway, origin }));
    const hash = await hashPlainPassword(password);

    async function account(options: UserOptions = {}) {
      const email = `${randomUUID()}@example.test`;
      const verified = options.verified ?? true;
      const id = (
        await owner.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source,deleted_at)
             VALUES ($1,$2,'argon2id',$3,$4,$5,$6,$7) RETURNING id`,
          [
            email,
            hash,
            options.status ?? "active",
            options.role ?? "user",
            verified ? new Date() : null,
            verified ? "email" : null,
            options.deleted ? new Date() : null,
          ],
        )
      ).rows[0].id as string;
      return {
        id,
        email,
        login: () => credentials.login(email, password, randomUUID()),
        device: authenticator(),
      };
    }
    // Passwords are hashed once, so a "wrong password" attempt would mask the
    // gate under test; these assertions use real ceremonies instead.
    const full = async (id: string) =>
      store.rotateSession(
        (await store.issueSession(id, "password_verified", fixture)).token,
        "full",
        fixture,
      );
    // Database-anchored TOTP, exactly like the sibling MFA suite: the code comes
    // from the server clock, not from this process.
    const otp = async (secret: string, offset = 0) => {
      const clock = async () =>
        (
          await owner.query(
            "SELECT extract(epoch from clock_timestamp())::double precision epoch",
          )
        ).rows[0].epoch as number;
      let now = await clock();
      // A code for a past step is only one step from being refused: if the
      // database clock crossed a boundary before the server checked it, it
      // would be two steps old. Near a boundary, wait it out and sign after.
      const left = 30 - (now % 30);
      if (offset < 0 && left < 5) {
        await new Promise((resolve) => setTimeout(resolve, left * 1000 + 50));
        now = await clock();
      }
      return generate({
        secret,
        epoch: Math.floor(now / 30) * 30 + offset * 30,
        digits: 6,
        period: 30,
        algorithm: "sha1",
      });
    };
    const rows = async (sql: string, values: unknown[] = []) =>
      (await owner.query(sql, values)).rows;
    const count = async (sql: string, values: unknown[] = []) =>
      (await rows(sql, values))[0].n as number;
    const user = async (id: string) =>
      (
        await rows(
          `SELECT id,email,role,status,deleted_at,auth_version,email_verified_at FROM users WHERE id=$1`,
          [id],
        )
      )[0];
    const post = (
      userId: string,
      body: unknown,
      options: { token?: string; origin?: string; contentType?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return new Request(`${api}/users/${userId}/mfa-reset`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    };
    const reset = (
      userId: string,
      body: unknown,
      options?: Parameters<typeof post>[2],
    ) => handlers.resetMfa(post(userId, body, options), userId);
    const note = {
      reason: "Device lost",
      verification: "Video call + passport",
    };

    await t.test("only two bounded trimmed notes are accepted", () => {
      assert.deepEqual(parseMfaResetInput({ ...note }), note);
      assert.deepEqual(
        parseMfaResetInput({
          reason: "r".repeat(mfaResetNoteMax),
          verification: "v",
        }),
        { reason: "r".repeat(mfaResetNoteMax), verification: "v" },
      );
      for (const body of [
        {},
        { reason: note.reason },
        { verification: note.verification },
        { reason: "", verification: note.verification },
        { reason: note.reason, verification: "" },
        // A padded value is a client bug, not something to rewrite silently.
        { reason: ` ${note.reason}`, verification: note.verification },
        { reason: note.reason, verification: `${note.verification} ` },
        { reason: "r".repeat(mfaResetNoteMax + 1), verification: "v" },
        { reason: note.reason, verification: "v".repeat(mfaResetNoteMax + 1) },
        // Control characters and lone surrogates never reach the jsonb column:
        // U+0000 cannot be stored and an unpaired surrogate cannot be encoded,
        // so both are client errors instead of a sanitized 503.
        { reason: `Device${String.fromCharCode(0)}lost`, verification: "v" },
        { reason: note.reason, verification: "video\tcall" },
        { reason: note.reason, verification: `video${"\uD800"}call` },
        // Strings only: no numbers, arrays, nulls or nested objects.
        { reason: 42, verification: note.verification },
        { reason: [note.reason], verification: note.verification },
        { reason: null, verification: note.verification },
        { ...note, userId: randomUUID() },
        { ...note, authVersion: 1 },
        { ...note, mfaVerified: true },
      ])
        invalid(() => parseMfaResetInput(body as Record<string, unknown>));
      // A paired surrogate is one code point: an emoji in a note is not a
      // malformed value and must survive the same path.
      assert.deepEqual(
        parseMfaResetInput({
          reason: "Device lost 📱",
          verification: "Video call 中文",
        }),
        { reason: "Device lost 📱", verification: "Video call 中文" },
      );
      assert.equal(parseTargetUserId(randomUUID()).length, 36);
      for (const value of ["not-a-uuid", randomUUID().toUpperCase(), "", 42])
        invalid(() => parseTargetUserId(value));
    });

    await t.test(
      "a full reset clears factors, codes, challenges, sessions, tokens and mail in one commit",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminLogin = await admin.login();
        const adminSetup = await mfa.begin(
          adminLogin.token,
          "authenticate",
          randomUUID(),
        );
        const adminSecret = new URL(adminSetup.uri!).searchParams.get(
          "secret",
        )!;
        const adminFull = (
          await mfa.complete(
            adminLogin.token,
            adminSetup.challenge,
            "setup",
            { code: await otp(adminSecret, -1) },
            randomUUID(),
          )
        ).issued!;

        const target = await account();
        const first = await target.login();
        const setup = await mfa.begin(
          first.token,
          "authenticate",
          randomUUID(),
        );
        const secret = new URL(setup.uri!).searchParams.get("secret")!;
        const targetFull = (
          await mfa.complete(
            first.token,
            setup.challenge,
            "setup",
            { code: await otp(secret, -1) },
            randomUUID(),
          )
        ).issued!;
        // A second real full session, plus a restricted one and an unfinished
        // login challenge, so the reset has to clear all three kinds of row.
        const second = await target.login();
        const secondChallenge = await mfa.begin(
          second.token,
          "authenticate",
          randomUUID(),
        );
        const secondFull = (
          await mfa.complete(
            second.token,
            secondChallenge.challenge,
            "login",
            { code: await otp(secret) },
            randomUUID(),
          )
        ).issued!;
        const restricted = await store.issueSession(
          target.id,
          "password_verified",
          fixture,
        );
        await mfa.begin(restricted.token, "authenticate", randomUUID());
        // A pending password reset proves token and outbox cleanup is part of
        // the same action.
        await credentials.requestMail(
          target.email,
          "reset_password",
          randomUUID(),
        );
        const before = await user(target.id);
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1",
            [target.id],
          ),
          10,
        );
        const sessionsBefore = await count(
          "SELECT count(*)::int n FROM sessions WHERE user_id=$1",
          [target.id],
        );
        // Two rotated logins, the restricted session and the two source
        // sessions they rotated from: every row is revoked, none is removed.
        assert.ok(sessionsBefore >= 4);

        const response = await reset(target.id, note, {
          token: adminFull.token,
        });
        assert.equal(response.status, 200);
        noStore(response);
        const body = await response.json();
        assert.equal(body.code, 0);
        assert.equal(body.data.userId, target.id);
        // The operator's own notes are audit material, never echoed back.
        const text = await JSON.stringify(body);
        assert.ok(!text.includes(note.reason));
        assert.ok(!text.includes(note.verification));

        for (const [table, column] of [
          ["mfa_credentials", "user_id"],
          ["mfa_accounts", "user_id"],
          ["passkey_credentials", "user_id"],
          ["mfa_recovery_codes", "user_id"],
          ["mfa_challenges", "user_id"],
        ])
          assert.equal(
            await count(
              `SELECT count(*)::int n FROM ${table} WHERE ${column}=$1`,
              [target.id],
            ),
            0,
            `${table} still has rows`,
          );
        const sessions = await rows(
          "SELECT id,revoked_at FROM sessions WHERE user_id=$1",
          [target.id],
        );
        assert.equal(sessions.length, sessionsBefore);
        assert.ok(
          sessions.every((row) => row.revoked_at !== null),
          "a session survived the reset",
        );

        // Account state is untouched: only the version moves.
        const after = await user(target.id);
        assert.deepEqual(
          { ...after, auth_version: undefined },
          { ...before, auth_version: undefined },
        );
        assert.equal(after.auth_version, before.auth_version + 1);

        const audits = await rows(
          `SELECT actor_user_id,target_user_id,action,metadata
             FROM identity_audit_events WHERE action='admin_mfa_reset'`,
        );
        assert.equal(audits.length, 1);
        assert.equal(audits[0].actor_user_id, admin.id);
        assert.equal(audits[0].target_user_id, target.id);
        assert.deepEqual(audits[0].metadata, {
          reason: note.reason,
          verification: note.verification,
          authVersion: {
            before: before.auth_version,
            after: after.auth_version,
          },
        });

        // The old reset token is spent and its queued mail cancelled; exactly one
        // notice token and one queued mail replace them.
        const tokens = await rows(
          "SELECT id,purpose,auth_version,consumed_at,expires_at,created_at FROM identity_tokens WHERE user_id=$1 ORDER BY purpose",
          [target.id],
        );
        assert.deepEqual(
          tokens.map((row) => row.purpose),
          ["mfa_reset_notice", "reset_password"],
        );
        const notice = tokens[0];
        assert.equal(notice.auth_version, after.auth_version);
        assert.equal(notice.consumed_at, null);
        // `expires_at` comes from clock_timestamp() while `created_at` defaults to
        // the transaction's now(), so allow the few milliseconds between them.
        const noticeLife =
          new Date(notice.expires_at).getTime() -
          new Date(notice.created_at).getTime();
        assert.ok(
          noticeLife >= 86_400_000 && noticeLife < 86_405_000,
          `the notice token must live 24 hours, got ${noticeLife}ms`,
        );
        assert.ok(tokens[1].consumed_at !== null);

        const mail = await rows(
          `SELECT m.id,m.token_id,m.key_id,m.ciphertext,m.state,m.finished_at
             FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
            WHERE t.user_id=$1 ORDER BY m.state`,
          [target.id],
        );
        assert.equal(mail.length, 2);
        const queued = mail.find((row) => row.state === "queued")!;
        const cancelled = mail.find((row) => row.state === "cancelled")!;
        assert.equal(queued.token_id, notice.id);
        assert.ok(queued.ciphertext);
        assert.equal(queued.finished_at, null);
        assert.equal(cancelled.ciphertext, null);
        assert.ok(cancelled.finished_at);
        assert.equal(cancelled.token_id, tokens[1].id);

        // The notice is decryptable with the adapter's keys and carries no token
        // and no link: nothing in it can be replayed as authority.
        const payload = decryptMail(
          mailKeys,
          queued.key_id,
          mailAAD(queued.id, queued.token_id),
          queued.ciphertext,
        ) as { to: string; subject: string; text: string };
        assert.equal(payload.to, target.email);
        assert.match(payload.subject, /two-step verification was reset/i);
        assert.doesNotMatch(payload.text, /#token=/);
        assert.doesNotMatch(payload.text, /[A-Za-z0-9_-]{43}/);
        assert.match(payload.text, /signed out everywhere/i);
        assert.ok(!payload.text.includes(targetFull.token));

        // Old sessions and old recovery codes are worthless; the next sign-in
        // has to bind a new factor.
        for (const stale of [
          targetFull.token,
          secondFull.token,
          restricted.token,
          first.token,
        ]) {
          assert.equal(await store.currentSession(stale), null);
          await denied(store.requireCapability(stale, "private_read"));
        }
        const next = await target.login();
        // No factor and no recovery set survives, so a recovery ceremony cannot
        // even be started with an old code.
        await denied(mfa.begin(next.token, "recovery", randomUUID()));
        assert.equal(
          (await mfa.begin(next.token, "authenticate", randomUUID())).action,
          "setup",
        );

        // The operator's own factor and session are untouched by a target reset.
        assert.ok(await store.requireCapability(adminFull.token, "admin"));
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1 AND enabled",
            [admin.id],
          ),
          1,
        );
      },
    );

    await t.test(
      "TOTP and Passkey material on one account are both removed",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const target = await account();
        // A real Passkey ceremony establishes the account row, the Passkey and a
        // recovery set; the TOTP credential is then written with the production
        // material functions into that same account row, which is the only way
        // both kinds coexist in this schema.
        const restricted = await target.login();
        const begin = await passkey.begin(
          restricted.token,
          "authenticate",
          randomUUID(),
        );
        const activated = await passkey.complete(
          restricted.token,
          begin.challenge,
          "setup",
          { response: target.device(begin, target.id) },
          randomUUID(),
        );
        assert.equal(activated.recoveryCodes!.length, 10);
        const accountRow = (
          await rows("SELECT id FROM mfa_accounts WHERE user_id=$1", [
            target.id,
          ])
        )[0];
        const totp = createTotp(
          mailKeys,
          target.id,
          accountRow.id,
          target.email,
        );
        await owner.query(
          `INSERT INTO mfa_credentials (id,user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,$2,$3,$4,true,7)`,
          [accountRow.id, target.id, totp.keyId, totp.ciphertext],
        );
        const codes = createRecoveryCodes(target.id, accountRow.id);
        await owner.query(
          `INSERT INTO mfa_recovery_codes (user_id,credential_id,set_version,code_digest)
             SELECT $1,$2,1,unnest($3::text[])`,
          [target.id, accountRow.id, codes.digests],
        );

        const response = await reset(target.id, note, {
          token: adminSession.token,
        });
        assert.equal(response.status, 200);
        for (const table of [
          "mfa_credentials",
          "mfa_accounts",
          "passkey_credentials",
          "mfa_recovery_codes",
        ])
          assert.equal(
            await count(
              `SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,
              [target.id],
            ),
            0,
            `${table} survived`,
          );
        // Binding starts from scratch again: an unauthenticated begin offers a
        // fresh setup rather than a login challenge.
        const next = await target.login();
        assert.equal(
          (await mfa.begin(next.token, "authenticate", randomUUID())).action,
          "setup",
        );
      },
    );

    await t.test(
      "disabled, pending and soft-deleted targets are cleared without state changes",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        for (const options of [
          { status: "disabled" as const },
          { status: "pending" as const, verified: false },
          { deleted: true },
        ]) {
          const target = await account(options);
          const accountId = (
            await owner.query(
              "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true) RETURNING id",
              [target.id],
            )
          ).rows[0].id as string;
          await owner.query(
            `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
               VALUES ($1,'k1','ciphertext-holder',true,3)`,
            [target.id],
          );
          await owner.query(
            `INSERT INTO mfa_recovery_codes (user_id,credential_id,set_version,code_digest)
               VALUES ($1,$2,1,$3)`,
            [target.id, accountId, "a".repeat(64)],
          );
          const before = await user(target.id);
          const response = await reset(target.id, note, {
            token: adminSession.token,
          });
          assert.equal(response.status, 200);
          noStore(response);
          const after = await user(target.id);
          assert.equal(after.status, before.status);
          assert.equal(after.role, before.role);
          assert.equal(after.email, before.email);
          assert.equal(
            timestamp(after.deleted_at),
            timestamp(before.deleted_at),
          );
          assert.equal(
            timestamp(after.email_verified_at),
            timestamp(before.email_verified_at),
          );
          assert.equal(after.auth_version, before.auth_version + 1);
          for (const table of [
            "mfa_credentials",
            "mfa_accounts",
            "mfa_recovery_codes",
          ])
            assert.equal(
              await count(
                `SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,
                [target.id],
              ),
              0,
            );
          // One equivalence assertion for the shared clearing function: the
          // self-service reset must leave exactly this same set terminal.
          assert.deepEqual(
            (
              await owner.query(
                `SELECT
                   (SELECT count(*)::int FROM mfa_credentials WHERE user_id=$1) AS credentials,
                   (SELECT count(*)::int FROM mfa_accounts WHERE user_id=$1) AS accounts,
                   (SELECT count(*)::int FROM sessions WHERE user_id=$1 AND revoked_at IS NULL) AS sessions,
                   (SELECT count(*)::int FROM identity_tokens WHERE user_id=$1 AND consumed_at IS NULL AND purpose<>'mfa_reset_notice') AS tokens,
                   (SELECT count(*)::int FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
                      WHERE t.user_id=$1 AND t.purpose<>'mfa_reset_notice' AND m.state IN ('queued','running')) AS queued
                `,
                [target.id],
              )
            ).rows[0],
            { credentials: 0, accounts: 0, sessions: 0, tokens: 0, queued: 0 },
          );
          // The notice is queued for these accounts too; delivery policy stays
          // the worker's, which delivers it even to a disabled or soft-deleted
          // recipient because the notice carries no link (next case).
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND purpose='mfa_reset_notice' AND consumed_at IS NULL",
              [target.id],
            ),
            1,
          );
          assert.equal(
            await count(
              `SELECT count(*)::int n FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
                WHERE t.user_id=$1 AND m.state='queued'`,
              [target.id],
            ),
            1,
          );
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1 AND action='admin_mfa_reset'",
              [target.id],
            ),
            1,
          );
        }
      },
    );

    await t.test(
      "the notice is delivered to a disabled or soft-deleted account while actionable mail is still discarded",
      async () => {
        // Leftover queued mail from the earlier cases would be claimed by the
        // same worker run; making it terminal keeps processed/sent exact.
        await owner.query(
          `UPDATE mail_outbox SET state='cancelled',ciphertext=NULL,lease_until=NULL,
             finished_at=clock_timestamp(),fence=fence+1 WHERE state IN ('queued','running')`,
        );
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const sent: { to: string; subject: string; text: string }[] = [];
        const worker = new MailOutbox(pool!, mailKeys, async (message) => {
          sent.push({
            to: message.to,
            subject: message.subject,
            text: message.text,
          });
        });

        for (const { label, options } of [
          { label: "disabled", options: { status: "disabled" as const } },
          { label: "soft-deleted", options: { deleted: true } },
        ]) {
          const target = await account(options);
          const response = await reset(target.id, note, {
            token: adminSession.token,
          });
          assert.equal(response.status, 200, label);
          // Queued *after* the reset, at the account's current auth_version, so
          // the only thing standing between this actionable link and the account
          // is the recipient status under test.
          const current = await user(target.id);
          await enqueueIdentityToken(
            owner,
            {
              id: target.id,
              email: target.email,
              authVersion: current.auth_version,
            },
            "reset_password",
            { keys: mailKeys, origin },
          );
          const queued = await count(
            "SELECT count(*)::int n FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id WHERE t.user_id=$1 AND m.state='queued'",
            [target.id],
          );
          assert.equal(queued, 2, `${label}: notice + actionable mail`);

          assert.deepEqual(
            await worker.run(),
            { processed: 1, sent: 1 },
            label,
          );
          assert.equal(sent.length, 1, label);
          assert.equal(sent[0].to, target.email);
          assert.match(sent[0].subject, /two-step verification was reset/i);
          // The delivered notice is not a link: nothing in it can be replayed.
          assert.doesNotMatch(sent[0].text, /#token=/);
          assert.doesNotMatch(sent[0].text, /[A-Za-z0-9_-]{43}/);

          const mail = await rows(
            `SELECT t.purpose, m.state, m.ciphertext, m.finished_at
               FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
              WHERE t.user_id=$1 ORDER BY t.purpose`,
            [target.id],
          );
          const delivered = mail.find(
            (row) => row.purpose === "mfa_reset_notice",
          )!;
          const discarded = mail.find(
            (row) => row.purpose === "reset_password",
          )!;
          assert.equal(delivered.state, "succeeded", label);
          assert.equal(delivered.ciphertext, null);
          assert.ok(delivered.finished_at);
          // The unchanged gate: an actionable link for the same account is still
          // cancelled before it can be claimed or sent.
          assert.equal(discarded.state, "cancelled", label);
          assert.equal(discarded.ciphertext, null);
          assert.ok(discarded.finished_at, label);
          // Delivering the notice does not consume its inert token, and nothing
          // else could: no endpoint accepts the purpose.
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND purpose='mfa_reset_notice' AND consumed_at IS NULL",
              [target.id],
            ),
            1,
            label,
          );
          sent.length = 0;
        }
      },
    );

    await t.test(
      "an account with no factor still resets, is signed out and is notified",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const target = await account();
        const live = await full(target.id);
        const before = await user(target.id);
        const response = await reset(target.id, note, {
          token: adminSession.token,
        });
        assert.equal(response.status, 200);
        assert.equal(
          (await user(target.id)).auth_version,
          before.auth_version + 1,
        );
        assert.equal(await store.currentSession(live.token), null);
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND purpose='mfa_reset_notice'",
            [target.id],
          ),
          1,
        );
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1 AND action='admin_mfa_reset'",
            [target.id],
          ),
          1,
        );
      },
    );

    await t.test("an operator may not reset their own account", async () => {
      const admin = await account({ role: "platform_admin" });
      const adminSession = await full(admin.id);
      await owner.query(
        "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true)",
        [admin.id],
      );
      await owner.query(
        `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,'k1','own-factor',true,5)`,
        [admin.id],
      );
      const before = await user(admin.id);
      const response = await reset(admin.id, note, {
        token: adminSession.token,
      });
      assert.equal(response.status, 403);
      noStore(response);
      assert.equal((await response.json()).code, "forbidden");
      assert.equal((await user(admin.id)).auth_version, before.auth_version);
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1",
          [admin.id],
        ),
        1,
      );
      assert.ok(await store.currentSession(adminSession.token));
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
          [admin.id],
        ),
        0,
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1",
          [admin.id],
        ),
        0,
      );
    });

    await t.test(
      "non-admins and weak administrator sessions never write",
      async () => {
        const target = await account();
        await owner.query(
          "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true)",
          [target.id],
        );
        await owner.query(
          `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,'k1','target-factor',true,2)`,
          [target.id],
        );
        const before = await user(target.id);
        const auditsBefore = await count(
          "SELECT count(*)::int n FROM identity_audit_events",
        );
        const expectBlocked = async (response: Response, status: number) => {
          assert.equal(response.status, status);
          noStore(response);
          assert.equal(
            (await user(target.id)).auth_version,
            before.auth_version,
          );
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1",
              [target.id],
            ),
            1,
          );
          assert.equal(
            await count("SELECT count(*)::int n FROM identity_audit_events"),
            auditsBefore,
          );
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1",
              [target.id],
            ),
            0,
          );
        };

        // An ordinary full session is not an administrator session.
        await expectBlocked(
          await reset(target.id, note, {
            token: (await full(target.id)).token,
          }),
          403,
        );
        // A restricted administrator session is not a full one.
        const limitedAdmin = await account({ role: "platform_admin" });
        const limited = await store.issueSession(
          limitedAdmin.id,
          "password_verified",
          fixture,
        );
        await expectBlocked(
          await reset(target.id, note, { token: limited.token }),
          403,
        );
        // A revoked session, a disabled account and a stale version are 401.
        const revokedAdmin = await account({ role: "platform_admin" });
        const revoked = await full(revokedAdmin.id);
        assert.equal(await store.revokeCurrentSession(revoked.token), true);
        await expectBlocked(
          await reset(target.id, note, { token: revoked.token }),
          401,
        );
        const disabledAdmin = await account({ role: "platform_admin" });
        const disabled = await full(disabledAdmin.id);
        await owner.query("UPDATE users SET status='disabled' WHERE id=$1", [
          disabledAdmin.id,
        ]);
        await expectBlocked(
          await reset(target.id, note, { token: disabled.token }),
          401,
        );
        const deletedAdmin = await account({ role: "platform_admin" });
        const deleted = await full(deletedAdmin.id);
        await owner.query(
          "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1",
          [deletedAdmin.id],
        );
        await expectBlocked(
          await reset(target.id, note, { token: deleted.token }),
          401,
        );
        const staleAdmin = await account({ role: "platform_admin" });
        const stale = await full(staleAdmin.id);
        await owner.query(
          "UPDATE users SET auth_version=auth_version+1 WHERE id=$1",
          [staleAdmin.id],
        );
        await expectBlocked(
          await reset(target.id, note, { token: stale.token }),
          401,
        );
        // No cookie at all, and a syntactically useless one.
        await expectBlocked(await reset(target.id, note), 401);
        await expectBlocked(
          await reset(target.id, note, { token: "bogus" }),
          401,
        );
      },
    );

    await t.test("a revoked role denies the very next call", async () => {
      const admin = await account({ role: "platform_admin" });
      const adminSession = await full(admin.id);
      const target = await account();
      await owner.query("UPDATE users SET role='user' WHERE id=$1", [admin.id]);
      const response = await reset(target.id, note, {
        token: adminSession.token,
      });
      assert.equal(response.status, 403);
      noStore(response);
      assert.equal((await response.json()).code, "forbidden");
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
          [target.id],
        ),
        0,
      );
      await owner.query("UPDATE users SET role='platform_admin' WHERE id=$1", [
        admin.id,
      ]);
      assert.equal(
        (await reset(target.id, note, { token: adminSession.token })).status,
        200,
      );
    });

    await t.test(
      "unknown targets answer one identical 404 and malformed ids a 400",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const auditsBefore = await count(
          "SELECT count(*)::int n FROM identity_audit_events",
        );
        const mailBefore = await count(
          "SELECT count(*)::int n FROM mail_outbox",
        );
        const first = await reset(randomUUID(), note, {
          token: adminSession.token,
        });
        const second = await reset(randomUUID(), note, {
          token: adminSession.token,
        });
        assert.equal(first.status, 404);
        assert.equal(second.status, 404);
        noStore(first);
        const bodies = [await first.text(), await second.text()];
        assert.equal(bodies[0], bodies[1]);
        assert.equal(JSON.parse(bodies[0]).code, "not_found");
        // The same copy the other admin misses use, so nothing distinguishes an
        // unknown account from an unknown prefix.
        assert.match(bodies[0], /not available/);
        assert.equal(
          await count("SELECT count(*)::int n FROM identity_audit_events"),
          auditsBefore,
        );
        assert.equal(
          await count("SELECT count(*)::int n FROM mail_outbox"),
          mailBefore,
        );
        // A malformed path id is a 400 after the cookie check, never a 404.
        assert.equal(
          (await reset("not-a-uuid", note, { token: adminSession.token }))
            .status,
          400,
        );
        // An anonymous caller with a malformed id is a 401, not a 400 oracle.
        assert.equal((await reset("not-a-uuid", note)).status, 401);
      },
    );

    await t.test(
      "request abuse is rejected before anything is written",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const target = await account();
        await owner.query(
          "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true)",
          [target.id],
        );
        await owner.query(
          `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,'k1','abuse-factor',true,1)`,
          [target.id],
        );
        const before = await user(target.id);
        const expectClean = async (response: Response, status: number) => {
          assert.equal(response.status, status);
          noStore(response);
          assert.equal(
            (await user(target.id)).auth_version,
            before.auth_version,
          );
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1",
              [target.id],
            ),
            1,
          );
          assert.ok(await store.currentSession(adminSession.token));
          assert.equal(
            await count(
              "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1",
              [target.id],
            ),
            0,
          );
        };
        for (const wrong of [
          undefined,
          "https://evil.example",
          `${origin}.evil`,
        ])
          await expectClean(
            await reset(
              target.id,
              note,
              wrong === undefined
                ? { token: adminSession.token, origin: "" }
                : { token: adminSession.token, origin: wrong },
            ),
            403,
          );
        // A wrong Origin is refused before the cookie, so an anonymous foreign
        // write is a 403 and not a 401.
        assert.equal(
          (await reset(target.id, note, { origin: "" })).status,
          403,
        );
        await expectClean(
          await reset(target.id, note, {
            token: adminSession.token,
            contentType: "text/plain",
          }),
          400,
        );
        await expectClean(
          await reset(target.id, "{not json", { token: adminSession.token }),
          400,
        );
        await expectClean(
          await reset(
            target.id,
            { ...note, pad: "x".repeat(9000) },
            {
              token: adminSession.token,
            },
          ),
          413,
        );
        for (const body of [
          {},
          { reason: note.reason },
          { reason: "", verification: note.verification },
          { ...note, userId: randomUUID() },
          { ...note, role: "platform_admin" },
        ])
          await expectClean(
            await reset(target.id, body, { token: adminSession.token }),
            400,
          );
        // The identical request with an exact origin and a valid body succeeds,
        // which proves the rejections above were the gates, not the payload.
        assert.equal(
          (await reset(target.id, note, { token: adminSession.token })).status,
          200,
        );
      },
    );

    await t.test(
      "an audit failure rolls back factors, sessions, tokens and mail",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const target = await account();
        const accountId = (
          await owner.query(
            "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true) RETURNING id",
            [target.id],
          )
        ).rows[0].id as string;
        await owner.query(
          `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,'k1','rollback-factor',true,9)`,
          [target.id],
        );
        await owner.query(
          `INSERT INTO mfa_recovery_codes (user_id,credential_id,set_version,code_digest)
             VALUES ($1,$2,1,$3)`,
          [target.id, accountId, "b".repeat(64)],
        );
        await owner.query(
          `INSERT INTO identity_tokens (user_id,purpose,token_digest,auth_version,expires_at)
             VALUES ($1,'reset_password',$2,1,clock_timestamp()+interval '30 minutes')`,
          [target.id, "c".repeat(64)],
        );
        await owner.query(
          `INSERT INTO mail_outbox (token_id,key_id,ciphertext,expires_at)
             SELECT id,'test','pending-ciphertext',expires_at FROM identity_tokens WHERE user_id=$1`,
          [target.id],
        );
        const live = await full(target.id);
        const before = await user(target.id);
        const snapshot = async () => ({
          credentials: await count(
            "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1 AND enabled",
            [target.id],
          ),
          accounts: await count(
            "SELECT count(*)::int n FROM mfa_accounts WHERE user_id=$1",
            [target.id],
          ),
          codes: await count(
            "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NULL",
            [target.id],
          ),
          sessions: await count(
            "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL",
            [target.id],
          ),
          tokens: await count(
            "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND consumed_at IS NULL",
            [target.id],
          ),
          queued: await count(
            `SELECT count(*)::int n FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
              WHERE t.user_id=$1 AND m.state='queued'`,
            [target.id],
          ),
          audits: await count(
            "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
            [target.id],
          ),
        });
        const expected = {
          credentials: 1,
          accounts: 1,
          codes: 1,
          sessions: 1,
          tokens: 1,
          queued: 1,
          audits: 0,
        };
        assert.deepEqual(await snapshot(), expected);

        await owner.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_reset_audit CHECK(action<>'admin_mfa_reset') NOT VALID",
        );
        try {
          const response = await reset(target.id, note, {
            token: adminSession.token,
          });
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.equal(JSON.parse(text).code, "unavailable");
          assert.ok(!text.includes("injected_reset_audit"));
          assert.deepEqual(await snapshot(), expected);
          assert.equal(
            (await user(target.id)).auth_version,
            before.auth_version,
          );
          assert.ok(await store.currentSession(live.token));
        } finally {
          await owner.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_reset_audit",
          );
        }
        // The same request succeeds once the audit table accepts the action.
        assert.equal(
          (await reset(target.id, note, { token: adminSession.token })).status,
          200,
        );
        assert.equal(
          (await snapshot()).audits,
          1,
          "exactly one audit row after the retry",
        );
        assert.equal(await store.currentSession(live.token), null);
        assert.equal(
          (await user(target.id)).auth_version,
          before.auth_version + 1,
        );
      },
    );

    await t.test("a notice failure rolls the whole reset back", async () => {
      const admin = await account({ role: "platform_admin" });
      const adminSession = await full(admin.id);
      const target = await account();
      await owner.query(
        "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true)",
        [target.id],
      );
      await owner.query(
        `INSERT INTO mfa_credentials (user_id,key_id,ciphertext,enabled,last_verified_time_step)
             VALUES ($1,'k1','notice-factor',true,4)`,
        [target.id],
      );
      const live = await full(target.id);
      const before = await user(target.id);
      // Only this purpose fails, so a retry after the trigger is dropped is a
      // genuine second attempt rather than a different code path.
      await owner.query(
        `CREATE FUNCTION injected_reset_notice() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF EXISTS (SELECT 1 FROM identity_tokens WHERE id=NEW.token_id AND purpose='mfa_reset_notice') THEN
                 RAISE EXCEPTION 'injected notice failure';
               END IF;
               RETURN NEW;
             END $$`,
      );
      await owner.query(
        "CREATE TRIGGER injected_reset_notice BEFORE INSERT ON mail_outbox FOR EACH ROW EXECUTE FUNCTION injected_reset_notice()",
      );
      try {
        const response = await reset(target.id, note, {
          token: adminSession.token,
        });
        assert.equal(response.status, 503);
        noStore(response);
        const text = await response.text();
        assert.equal(JSON.parse(text).code, "unavailable");
        assert.ok(!text.includes("injected notice failure"));
        assert.equal((await user(target.id)).auth_version, before.auth_version);
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1 AND enabled",
            [target.id],
          ),
          1,
        );
        assert.ok(await store.currentSession(live.token));
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1",
            [target.id],
          ),
          0,
        );
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
            [target.id],
          ),
          0,
        );
      } finally {
        await owner.query("DROP TRIGGER injected_reset_notice ON mail_outbox");
        await owner.query("DROP FUNCTION injected_reset_notice()");
      }
      assert.equal(
        (await reset(target.id, note, { token: adminSession.token })).status,
        200,
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND purpose='mfa_reset_notice'",
          [target.id],
        ),
        1,
      );
    });

    await t.test(
      "a deployment without mail keys fails closed instead of resetting silently",
      async () => {
        const admin = await account({ role: "platform_admin" });
        const adminSession = await full(admin.id);
        const target = await account();
        const bare = adminHandlers(() => ({
          admin: new PostgresAdmin(store),
          origin,
        }));
        const response = await bare.resetMfa(
          post(target.id, note, { token: adminSession.token }),
          target.id,
        );
        assert.equal(response.status, 503);
        noStore(response);
        assert.equal((await response.json()).code, "unavailable");
        // Authority precedes configuration: the same deployment answers 401 to a
        // caller without a session instead of revealing that the keys are gone.
        const anonymous = await bare.resetMfa(post(target.id, note), target.id);
        assert.equal(anonymous.status, 401);
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_mfa_reset' AND target_user_id=$1",
            [target.id],
          ),
          0,
        );
        assert.equal(
          await count(
            "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1",
            [target.id],
          ),
          0,
        );
      },
    );

    await t.test(
      "infrastructure faults are sanitized and uncached",
      async () => {
        const deadPool = createPostgresPool({ ...config, searchPath: name });
        await deadPool.end();
        const dead = adminHandlers(() => ({
          admin: new PostgresAdmin(new PostgresIdentityStore(deadPool), () => ({
            keys: mailKeys,
            origin,
          })),
          origin,
        }));
        const response = await dead.resetMfa(
          post(randomUUID(), note, { token: "x".repeat(43) }),
          randomUUID(),
        );
        assert.equal(response.status, 503);
        noStore(response);
        assert.equal((await response.json()).code, "unavailable");
        const broken = adminHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        const closed = await broken.resetMfa(
          post(randomUUID(), note),
          randomUUID(),
        );
        assert.equal(closed.status, 503);
        const text = await closed.text();
        assert.ok(!text.includes("secret"));
        assert.ok(!text.includes("postgres://"));
      },
    );
  } finally {
    await pool?.end();
    await owner.query("ROLLBACK");
    if (created) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    owner.release();
    await root.end();
  }
});
