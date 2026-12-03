import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { generate } from "otplib";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  PostgresCredentials,
  RateLimitFailure,
} from "../../src/infra/db/identity-credentials";
import { PostgresMfa } from "../../src/infra/db/identity-mfa";
import {
  createTotp,
  decryptTotp,
  readMfaKeys,
  verifyTotp,
} from "../../src/infra/security/totp";
import {
  createRecoveryCodes,
  recoveryDigest,
} from "../../src/infra/security/recovery";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { digestToken } from "../../src/modules/identity/application/service";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { mfaHandlers } from "../../src/server/identity/mfa-http";
import { decryptMail, mailAAD } from "../../src/infra/mail/crypto";

/** A 429's `Retry-After`: the seconds left in the refusing window, 1–900. */
const retryWithinWindow = (response: Response) => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 900;
};

const config = readPostgresConfig(process.env, "test");
const keys = { active: "test", keys: { test: randomBytes(32) } };
const password = "correct password for MFA";
const origin = "https://identity.example.test";
const denied = (promise: Promise<unknown>) =>
  assert.rejects(promise, IdentityFailure);

test("TOTP deterministic clock boundaries, replay and AEAD binding", async () => {
  // RFC 6238 SHA1 secret, six-digit suffix of the published vector at t=59.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(await verifyTotp(secret, "287082", new Date(59_000), null), 1);
  assert.equal(await verifyTotp(secret, "287082", new Date(60_000), null), 1);
  await denied(verifyTotp(secret, "287082", new Date(90_000), null));
  await denied(verifyTotp(secret, "287082", new Date(29_999), null));
  await denied(verifyTotp(secret, "287082", new Date(59_000), 1));
  for (const value of [287082, "28708", "2870820", " 287082", "１２３４５６"])
    await denied(verifyTotp(secret, value, new Date(59_000), null));
  const material = createTotp(keys, "owner", "factor", "user@example.test");
  assert.match(material.uri, /^otpauth:\/\/totp\//);
  const seed = new URL(material.uri).searchParams.get("secret")!;
  assert.equal(
    decryptTotp(keys, "owner", "factor", material.keyId, material.ciphertext),
    seed,
  );
  assert.ok(!material.ciphertext.includes(seed));
  for (const [owner, factor] of [
    ["other", "factor"],
    ["owner", "other"],
  ])
    assert.throws(() =>
      decryptTotp(keys, owner, factor, material.keyId, material.ciphertext),
    );
  assert.throws(() =>
    decryptTotp(
      { active: "test", keys: { test: randomBytes(32) } },
      "owner",
      "factor",
      material.keyId,
      material.ciphertext,
    ),
  );
  const tampered = Buffer.from(material.ciphertext, "base64");
  tampered[30] ^= 1;
  assert.throws(() =>
    decryptTotp(
      keys,
      "owner",
      "factor",
      material.keyId,
      tampered.toString("base64"),
    ),
  );
  assert.throws(() => readMfaKeys({}));
  assert.throws(() =>
    readMfaKeys({ IDENTITY_MFA_KEY_ID: "x", IDENTITY_MFA_KEYS: '{"x":"bad"}' }),
  );
  const recovery = createRecoveryCodes("owner", "factor");
  assert.equal(new Set(recovery.codes).size, 10);
  assert.equal(
    recovery.digests[0],
    recoveryDigest("owner", "factor", recovery.codes[0]),
  );
  assert.notEqual(
    recovery.digests[0],
    recoveryDigest("other", "factor", recovery.codes[0]),
  );
});

test(
  "PostgreSQL enforced TOTP MFA and recovery",
  { timeout: 120000 },
  async (t) => {
    const root = createPostgresPool(config),
      admin = await root.connect();
    const name = `mfa_run_${randomUUID().replaceAll("-", "")}`,
      schema = quoteSchema(name);
    let pool: Pool | undefined,
      created = false;
    try {
      assert.match(
        (await admin.query("SELECT current_database() db")).rows[0].db,
        /^geofeed_test_/,
      );
      t.diagnostic(
        `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
      );
      await admin.query(`CREATE SCHEMA ${schema}`);
      created = true;
      await migrateConnection(admin, name);
      await admin.query(`SET search_path TO ${schema}`);
      // Built through the production factory: pg-pool stores `password` as a
      // non-enumerable option, so spreading a pool's options would drop it.
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      const store = new PostgresIdentityStore(pool),
        credentials = new PostgresCredentials(pool, store, { keys, origin });
      const mfa = new PostgresMfa(pool, store, keys, credentials);
      const hash = await hashPlainPassword(password);
      async function account(role = "user", source = "email") {
        const email = `${randomUUID()}@example.test`;
        const id = (
          await admin.query(
            "INSERT INTO users(email,password_hash,credential_scheme,status,role,email_verified_at,verification_source) VALUES($1,$2,'argon2id','active',$3,clock_timestamp(),$4) RETURNING id",
            [email, hash, role, source],
          )
        ).rows[0].id as string;
        const login = () => credentials.login(email, password, randomUUID());
        return { id, email, login, session: await login() };
      }
      const otp = async (secret: string, offset = 0) => {
        const clock = async () =>
          (
            await admin.query(
              "SELECT extract(epoch from clock_timestamp())::double precision epoch",
            )
          ).rows[0].epoch;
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
      async function bound(role = "user", source = "email") {
        const a = await account(role, source),
          setup = await mfa.begin(
            a.session.token,
            "authenticate",
            randomUUID(),
          );
        const secret = new URL(setup.uri!).searchParams.get("secret")!;
        const result = await mfa.complete(
          a.session.token,
          setup.challenge,
          "setup",
          { code: await otp(secret, -1) },
          randomUUID(),
        );
        return { ...a, setup, secret, full: result.issued! };
      }
      const factor = async (id: string) =>
        (
          await admin.query("SELECT * FROM mfa_credentials WHERE user_id=$1", [
            id,
          ])
        ).rows[0];
      const count = async (id: string) =>
        (
          await admin.query(
            "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND purpose='full'",
            [id],
          )
        ).rows[0].n;

      await t.test(
        "first setup is encrypted, pending and one-time; confirm rotates atomically",
        async () => {
          const a = await account(),
            setup = await mfa.begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            );
          assert.equal(setup.action, "setup");
          assert.equal(setup.recoveryCodes!.length, 10);
          assert.ok(
            new Date(setup.expiresAt).getTime() <= Date.now() + 300_000,
          );
          const secret = new URL(setup.uri!).searchParams.get("secret")!;
          assert.equal((await factor(a.id)).enabled, false);
          assert.ok(!(await factor(a.id)).ciphertext.includes(secret));
          assert.equal(await count(a.id), 0);
          await denied(
            store.requireCapability(a.session.token, "private_read"),
          );
          await denied(
            mfa.complete(
              a.session.token,
              setup.challenge,
              "setup",
              { code: "invalid" },
              randomUUID(),
            ),
          );
          assert.equal((await factor(a.id)).enabled, false);
          assert.equal(
            (
              await admin.query(
                "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
                [digestToken(setup.challenge)],
              )
            ).rows[0].consumed_at,
            null,
          );
          const success = await mfa.complete(
            a.session.token,
            setup.challenge,
            "setup",
            { code: await otp(secret) },
            randomUUID(),
          );
          assert.equal(success.issued!.session.purpose, "full");
          assert.equal(await count(a.id), 1);
          assert.equal(await store.currentSession(a.session.token), null);
          assert.ok(
            await store.requireCapability(
              success.issued!.token,
              "private_read",
            ),
          );
          assert.equal((await factor(a.id)).enabled, true);
          const summaries = (
            await admin.query(
              "SELECT code_digest FROM mfa_recovery_codes WHERE user_id=$1",
              [a.id],
            )
          ).rows;
          assert.ok(
            summaries.every(
              (row) =>
                /^[a-f0-9]{64}$/.test(row.code_digest) &&
                !setup.recoveryCodes!.includes(row.code_digest),
            ),
          );
          await denied(
            mfa.complete(
              a.session.token,
              setup.challenge,
              "setup",
              { code: await otp(secret) },
              randomUUID(),
            ),
          );
        },
      );
      await t.test(
        "restart replaces pending material and invalidates old setup; enabled factor cannot be replaced",
        async () => {
          const a = await account(),
            first = await mfa.begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            ),
            second = await mfa.begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            );
          assert.notEqual(first.uri, second.uri);
          await denied(
            mfa.complete(
              a.session.token,
              first.challenge,
              "setup",
              {
                code: await otp(
                  new URL(first.uri!).searchParams.get("secret")!,
                ),
              },
              randomUUID(),
            ),
          );
          const secret = new URL(second.uri!).searchParams.get("secret")!;
          await mfa.complete(
            a.session.token,
            second.challenge,
            "setup",
            { code: await otp(secret, -1) },
            randomUUID(),
          );
          const login = await a.login(),
            challenge = await mfa.begin(
              login.token,
              "authenticate",
              randomUUID(),
            );
          assert.equal(challenge.action, "login");
          assert.equal(challenge.uri, undefined);
          assert.equal(challenge.recoveryCodes, undefined);
          await denied(
            mfa.complete(
              login.token,
              challenge.challenge,
              "setup",
              { code: await otp(secret) },
              randomUUID(),
            ),
          );
        },
      );
      await t.test(
        "challenge and TOTP races yield exactly one full session across source sessions",
        async () => {
          const a = await bound(),
            one = await a.login(),
            two = await a.login();
          const c1 = await mfa.begin(one.token, "authenticate", randomUUID()),
            c2 = await mfa.begin(two.token, "authenticate", randomUUID());
          const code = await otp(a.secret);
          const results = await Promise.allSettled([
            mfa.complete(
              one.token,
              c1.challenge,
              "login",
              { code },
              randomUUID(),
            ),
            mfa.complete(
              one.token,
              c1.challenge,
              "login",
              { code },
              randomUUID(),
            ),
            mfa.complete(
              two.token,
              c2.challenge,
              "login",
              { code },
              randomUUID(),
            ),
          ]);
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            1,
          );
          assert.equal(await count(a.id), 2);
          for (const r of results)
            if (r.status === "rejected")
              assert.ok(r.reason instanceof IdentityFailure);
        },
      );
      await t.test(
        "foreign session/user, expired, wrong-purpose and revoked challenges fail",
        async () => {
          for (const kind of [
            "foreign-session",
            "foreign-user",
            "expired",
            "wrong-purpose",
            "revoked",
          ]) {
            const a = await bound(),
              login = await a.login(),
              challenge = await mfa.begin(
                login.token,
                "authenticate",
                randomUUID(),
              );
            let token = login.token;
            if (kind === "foreign-session") token = (await a.login()).token;
            if (kind === "foreign-user")
              token = (await account()).session.token;
            if (kind === "expired")
              await admin.query(
                "UPDATE mfa_challenges SET created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1",
                [digestToken(challenge.challenge)],
              );
            if (kind === "wrong-purpose")
              await admin.query(
                "UPDATE mfa_challenges SET purpose='reset' WHERE token_digest=$1",
                [digestToken(challenge.challenge)],
              );
            if (kind === "revoked") await store.revokeCurrentSession(token);
            await denied(
              mfa.complete(
                token,
                challenge.challenge,
                "login",
                { code: await otp(a.secret) },
                randomUUID(),
              ),
            );
            assert.equal(await count(a.id), 1);
          }
        },
      );
      await t.test(
        "account state, expiry and auth version gate setup and completion for all roles",
        async () => {
          for (const change of [
            "status='pending'",
            "status='disabled'",
            "deleted_at=clock_timestamp()",
            "email_verified_at=NULL,verification_source=NULL",
            "auth_version=auth_version+1",
          ]) {
            const a = await account(),
              setup = await mfa.begin(
                a.session.token,
                "authenticate",
                randomUUID(),
              );
            await admin.query(`UPDATE users SET ${change} WHERE id=$1`, [a.id]);
            await denied(
              mfa.begin(a.session.token, "authenticate", randomUUID()),
            );
            await denied(
              mfa.complete(
                a.session.token,
                setup.challenge,
                "setup",
                {
                  code: await otp(
                    new URL(setup.uri!).searchParams.get("secret")!,
                  ),
                },
                randomUUID(),
              ),
            );
            assert.equal(await count(a.id), 0);
          }
          const a = await account();
          await admin.query(
            "UPDATE sessions SET created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
            [a.session.session.id],
          );
          await denied(
            mfa.begin(a.session.token, "authenticate", randomUUID()),
          );
          const pending = await account();
          await admin.query(
            "UPDATE sessions SET purpose='email_pending',password_verified_at=NULL WHERE id=$1",
            [pending.session.session.id],
          );
          await denied(
            mfa.begin(pending.session.token, "authenticate", randomUUID()),
          );
          for (const role of ["user", "platform_admin"]) {
            const migrated = await bound(role, "migration");
            assert.equal(migrated.full.session.purpose, "full");
            assert.equal(
              await store.currentSession(migrated.session.token),
              null,
            );
            const login = await migrated.login();
            await denied(store.requireCapability(login.token, "private_read"));
            assert.equal(
              (await mfa.begin(login.token, "authenticate", randomUUID()))
                .action,
              "login",
            );
          }
        },
      );
      await t.test(
        "future or stale password evidence cannot bypass the restricted gate",
        async () => {
          for (const value of [
            "clock_timestamp()+interval '1 day'",
            "clock_timestamp()-interval '20 minutes'",
          ]) {
            const a = await account(),
              setup = await mfa.begin(
                a.session.token,
                "authenticate",
                randomUUID(),
              );
            await admin.query(
              `UPDATE sessions SET password_verified_at=${value} WHERE id=$1`,
              [a.session.session.id],
            );
            await denied(
              mfa.complete(
                a.session.token,
                setup.challenge,
                "setup",
                {
                  code: await otp(
                    new URL(setup.uri!).searchParams.get("secret")!,
                  ),
                },
                randomUUID(),
              ),
            );
            assert.equal((await factor(a.id)).enabled, false);
            assert.equal(await count(a.id), 0);
          }
        },
      );
      await t.test(
        "recovery consumption races across sessions and is audited once; foreign code and replay fail",
        async () => {
          const a = await bound(),
            foreign = await bound(),
            one = await a.login(),
            two = await a.login();
          const c1 = await mfa.begin(one.token, "recovery", randomUUID()),
            c2 = await mfa.begin(two.token, "recovery", randomUUID());
          await denied(
            mfa.complete(
              one.token,
              c1.challenge,
              "recovery",
              { recoveryCode: foreign.setup.recoveryCodes![0] },
              randomUUID(),
            ),
          );
          const evidence = { recoveryCode: a.setup.recoveryCodes![0] };
          const results = await Promise.allSettled([
            mfa.complete(
              one.token,
              c1.challenge,
              "recovery",
              evidence,
              randomUUID(),
            ),
            mfa.complete(
              two.token,
              c2.challenge,
              "recovery",
              evidence,
              randomUUID(),
            ),
          ]);
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            1,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NOT NULL",
                [a.id],
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1 AND action='mfa_recovery_consumed'",
                [a.id],
              )
            ).rows[0].n,
            1,
          );
          const third = await a.login(),
            c3 = await mfa.begin(third.token, "recovery", randomUUID());
          await denied(
            mfa.complete(
              third.token,
              c3.challenge,
              "recovery",
              evidence,
              randomUUID(),
            ),
          );
          assert.equal(await count(a.id), 2);
        },
      );
      await t.test(
        "regenerate requires current password plus fresh factor and invalidates the whole previous set",
        async () => {
          const a = await bound(),
            c = await mfa.begin(a.full.token, "regenerate", randomUUID());
          await denied(
            mfa.complete(
              a.full.token,
              c.challenge,
              "regenerate",
              { password: "wrong", code: await otp(a.secret) },
              randomUUID(),
            ),
          );
          await denied(
            mfa.complete(
              a.full.token,
              c.challenge,
              "regenerate",
              { password },
              randomUUID(),
            ),
          );
          const result = await mfa.complete(
            a.full.token,
            c.challenge,
            "regenerate",
            { password, code: await otp(a.secret) },
            randomUUID(),
          );
          assert.equal(result.recoveryCodes!.length, 10);
          assert.equal((await factor(a.id)).recovery_set_version, 2);
          const login = await a.login(),
            recovery = await mfa.begin(login.token, "recovery", randomUUID());
          await denied(
            mfa.complete(
              login.token,
              recovery.challenge,
              "recovery",
              { recoveryCode: a.setup.recoveryCodes![1] },
              randomUUID(),
            ),
          );
          assert.equal(
            (
              await mfa.complete(
                login.token,
                recovery.challenge,
                "recovery",
                { recoveryCode: result.recoveryCodes![0] },
                randomUUID(),
              )
            ).issued!.session.purpose,
            "full",
          );
        },
      );
      await t.test(
        "reset audit failure rolls everything back; success revokes every identity state and forces binding",
        async () => {
          const a = await bound(),
            spare = await a.login(),
            c = await mfa.begin(a.full.token, "reset", randomUUID());
          await credentials.requestMail(
            a.email,
            "reset_password",
            randomUUID(),
          );
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_mfa_reset CHECK(action<>'mfa_reset') NOT VALID",
          );
          const evidence = {
            password,
            recoveryCode: a.setup.recoveryCodes![0],
          };
          try {
            await assert.rejects(
              mfa.complete(
                a.full.token,
                c.challenge,
                "reset",
                evidence,
                randomUUID(),
              ),
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_mfa_reset",
            );
          }
          assert.ok(await store.currentSession(a.full.token));
          assert.ok(await store.currentSession(spare.token));
          assert.ok((await factor(a.id)).enabled);
          assert.equal(
            (
              await admin.query(
                "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
                [digestToken(c.challenge)],
              )
            ).rows[0].consumed_at,
            null,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NOT NULL",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          await denied(
            mfa.complete(
              a.full.token,
              c.challenge,
              "reset",
              { ...evidence, password: "wrong" },
              randomUUID(),
            ),
          );
          const result = await mfa.complete(
            a.full.token,
            c.challenge,
            "reset",
            evidence,
            randomUUID(),
          );
          assert.equal(result.reset, true);
          assert.equal(await factor(a.id), undefined);
          assert.equal(await store.currentSession(a.full.token), null);
          assert.equal(await store.currentSession(spare.token), null);
          assert.equal(
            (
              await admin.query("SELECT auth_version FROM users WHERE id=$1", [
                a.id,
              ])
            ).rows[0].auth_version,
            2,
          );
          for (const table of ["mfa_challenges", "mfa_recovery_codes"])
            assert.equal(
              (
                await admin.query(
                  `SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM identity_tokens WHERE user_id=$1 AND consumed_at IS NULL",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mail_outbox WHERE ciphertext IS NOT NULL AND token_id IN(SELECT id FROM identity_tokens WHERE user_id=$1)",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          // One equivalence assertion for the shared clearing function: the
          // administrator reset must leave exactly this same set terminal.
          assert.deepEqual(
            (
              await admin.query(
                `SELECT
                   (SELECT count(*)::int FROM mfa_credentials WHERE user_id=$1) AS credentials,
                   (SELECT count(*)::int FROM mfa_accounts WHERE user_id=$1) AS accounts,
                   (SELECT count(*)::int FROM sessions WHERE user_id=$1 AND revoked_at IS NULL) AS sessions,
                   (SELECT count(*)::int FROM identity_tokens WHERE user_id=$1 AND consumed_at IS NULL) AS tokens,
                   (SELECT count(*)::int FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
                      WHERE t.user_id=$1 AND m.state IN ('queued','running')) AS queued
                `,
                [a.id],
              )
            ).rows[0],
            { credentials: 0, accounts: 0, sessions: 0, tokens: 0, queued: 0 },
          );
          const login = await a.login(),
            fresh = await mfa.begin(login.token, "authenticate", randomUUID());
          assert.equal(fresh.action, "setup");
          await denied(mfa.begin(login.token, "recovery", randomUUID()));
          await denied(
            mfa.complete(
              login.token,
              fresh.challenge,
              "setup",
              { code: await otp(a.secret) },
              randomUUID(),
            ),
          );
        },
      );
      await t.test(
        "setup and recovery roll back on audit failure without spending code or source session",
        async () => {
          const a = await account(),
            setup = await mfa.begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            ),
            secret = new URL(setup.uri!).searchParams.get("secret")!;
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_mfa_setup CHECK(action<>'mfa_setup') NOT VALID",
          );
          try {
            await assert.rejects(
              mfa.complete(
                a.session.token,
                setup.challenge,
                "setup",
                { code: await otp(secret, -1) },
                randomUUID(),
              ),
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_mfa_setup",
            );
          }
          assert.equal((await factor(a.id)).enabled, false);
          assert.equal((await factor(a.id)).last_verified_time_step, null);
          assert.equal(await count(a.id), 0);
          assert.ok(await store.currentSession(a.session.token));
          await mfa.complete(
            a.session.token,
            setup.challenge,
            "setup",
            { code: await otp(secret, -1) },
            randomUUID(),
          );
          const login = await a.login(),
            challenge = await mfa.begin(login.token, "recovery", randomUUID());
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_mfa_recovery CHECK(action<>'mfa_recovery') NOT VALID",
          );
          try {
            await assert.rejects(
              mfa.complete(
                login.token,
                challenge.challenge,
                "recovery",
                { recoveryCode: setup.recoveryCodes![0] },
                randomUUID(),
              ),
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_mfa_recovery",
            );
          }
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NOT NULL",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          assert.ok(
            (
              await mfa.complete(
                login.token,
                challenge.challenge,
                "recovery",
                { recoveryCode: setup.recoveryCodes![0] },
                randomUUID(),
              )
            ).issued,
          );
        },
      );
      await t.test(
        "management accepts either current factor, but expired recovery challenges fail",
        async () => {
          const a = await bound();
          const regenerate = await mfa.begin(
            a.full.token,
            "regenerate",
            randomUUID(),
          );
          const renewed = await mfa.complete(
            a.full.token,
            regenerate.challenge,
            "regenerate",
            { password, recoveryCode: a.setup.recoveryCodes![0] },
            randomUUID(),
          );
          assert.equal(renewed.recoveryCodes!.length, 10);
          const login = await a.login();
          const challenge = await mfa.begin(
            login.token,
            "recovery",
            randomUUID(),
          );
          await admin.query(
            "UPDATE mfa_challenges SET created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1",
            [digestToken(challenge.challenge)],
          );
          await denied(
            mfa.complete(
              login.token,
              challenge.challenge,
              "recovery",
              { recoveryCode: renewed.recoveryCodes![0] },
              randomUUID(),
            ),
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NOT NULL",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          const reset = await mfa.begin(a.full.token, "reset", randomUUID());
          await mfa.complete(
            a.full.token,
            reset.challenge,
            "reset",
            { password, code: await otp(a.secret) },
            randomUUID(),
          );
          assert.equal(await factor(a.id), undefined);
          assert.equal(await store.currentSession(login.token), null);
        },
      );

      await t.test(
        "last recovery code login grants one short-lived management evidence window",
        async () => {
          const a = await bound();
          await admin.query(
            "UPDATE mfa_recovery_codes SET consumed_at=clock_timestamp() WHERE user_id=$1 AND code_digest<>$2",
            [
              a.id,
              recoveryDigest(
                a.id,
                (await factor(a.id)).id,
                a.setup.recoveryCodes![0],
              ),
            ],
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NULL",
                [a.id],
              )
            ).rows[0].n,
            1,
          );
          const login = await a.login();
          const recovery = await mfa.begin(
            login.token,
            "recovery",
            randomUUID(),
          );
          const recovered = await mfa.complete(
            login.token,
            recovery.challenge,
            "recovery",
            { recoveryCode: a.setup.recoveryCodes![0] },
            randomUUID(),
          );
          assert.ok(recovered.issued);
          const reset = await mfa.begin(
            recovered.issued!.token,
            "reset",
            randomUUID(),
          );
          const result = await mfa.complete(
            recovered.issued!.token,
            reset.challenge,
            "reset",
            { password },
            randomUUID(),
          );
          assert.equal(result.reset, true);
          assert.equal(await factor(a.id), undefined);
        },
      );

      await t.test(
        "authority changed inside evidence transaction is rechecked before full issuance",
        async () => {
          const a = await account();
          const setup = await mfa.begin(
            a.session.token,
            "authenticate",
            randomUUID(),
          );
          const secret = new URL(setup.uri!).searchParams.get("secret")!;
          await admin.query(
            `CREATE FUNCTION injected_mfa_authority() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE users SET auth_version=auth_version+1 WHERE id=NEW.target_user_id; RETURN NEW; END $$`,
          );
          await admin.query(
            "CREATE TRIGGER injected_mfa_authority AFTER INSERT ON identity_audit_events FOR EACH ROW EXECUTE FUNCTION injected_mfa_authority()",
          );
          try {
            await denied(
              mfa.complete(
                a.session.token,
                setup.challenge,
                "setup",
                { code: await otp(secret) },
                randomUUID(),
              ),
            );
          } finally {
            await admin.query(
              "DROP TRIGGER injected_mfa_authority ON identity_audit_events",
            );
            await admin.query("DROP FUNCTION injected_mfa_authority()");
          }
          assert.equal(await count(a.id), 0);
          assert.equal((await factor(a.id)).enabled, false);
          assert.ok(await store.currentSession(a.session.token));
        },
      );

      await t.test(
        "password reset preserves enabled factor and prevents new setup",
        async () => {
          const a = await bound(),
            before = await factor(a.id);
          await credentials.requestMail(
            a.email,
            "reset_password",
            randomUUID(),
          );
          const mail = (
            await admin.query(
              "SELECT m.* FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id WHERE t.user_id=$1",
              [a.id],
            )
          ).rows[0];
          const payload = decryptMail(
            keys,
            mail.key_id,
            mailAAD(mail.id, mail.token_id),
            mail.ciphertext,
          ) as { text: string };
          const reset = /#token=([A-Za-z0-9_-]{43})/.exec(payload.text)![1];
          await credentials.resetPassword(reset, password, randomUUID());
          assert.deepEqual(await factor(a.id), before);
          const login = await a.login();
          assert.equal(
            (await mfa.begin(login.token, "authenticate", randomUUID())).action,
            "login",
          );
          assert.equal(await store.currentSession(a.full.token), null);
        },
      );
      await t.test(
        "HTTP exact Origin, strict body, no-store, sanitized failures and full cookie only after evidence",
        async () => {
          const handler = mfaHandlers(() => ({
            mfa,
            origin,
            secure: true,
            source: { mode: "shared" },
          }));
          const a = await account();
          const request = (
            body: unknown,
            token = a.session.token,
            extra: Record<string, string> = {},
          ) =>
            new Request(`${origin}/api/identity/mfa/begin`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${token}`,
                ...extra,
              },
              body: JSON.stringify(body),
            });
          for (const bad of ["null", "", `${origin}.evil`])
            assert.equal(
              (
                await handler("begin")(
                  request({ purpose: "authenticate" }, a.session.token, {
                    origin: bad,
                  }),
                )
              ).status,
              403,
            );
          assert.equal(
            (await handler("begin")(request({ purpose: ["authenticate"] })))
              .status,
            400,
          );
          for (const key of ["userId", "role", "mfaVerified"])
            assert.equal(
              (
                await handler("begin")(
                  request({ purpose: "authenticate", [key]: true }),
                )
              ).status,
              400,
            );
          assert.equal(
            (
              await handler("begin")(
                request({ purpose: "authenticate", pad: "x".repeat(9000) }),
              )
            ).status,
            413,
          );
          assert.equal(
            (
              await handler("begin")(
                request({ purpose: "authenticate" }, "invalid"),
              )
            ).status,
            401,
          );
          const response = await handler("begin")(
            request({ purpose: "authenticate" }),
          );
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal(response.headers.get("set-cookie"), null);
          const setup = (await response.json()).data,
            secret = new URL(setup.uri).searchParams.get("secret")!;
          const failed = await handler("setup")(
            request({ challenge: setup.challenge, code: "bad" }),
          );
          assert.equal(failed.status, 401);
          assert.equal(failed.headers.get("set-cookie"), null);
          assert.doesNotMatch(await failed.text(), /secret|ciphertext|enabled/);
          const complete = await handler("setup")(
            request({ challenge: setup.challenge, code: await otp(secret) }),
          );
          assert.equal(complete.status, 200);
          assert.match(
            complete.headers.get("set-cookie")!,
            /HttpOnly; SameSite=Lax; Secure$/,
          );
          assert.doesNotMatch(
            await complete.text(),
            /otpauth|recoveryCodes|ciphertext/,
          );
          const broken = mfaHandlers(() => {
            readMfaKeys({});
            throw new Error("secret-sentinel");
          });
          const closed = await broken("begin")(
            request({ purpose: "authenticate" }),
          );
          assert.equal(closed.status, 503);
          assert.doesNotMatch(await closed.text(), /sentinel|KEY|secret/);
        },
      );
      await t.test(
        "discovery has a bounded budget independent of MFA guessing",
        async () => {
          const a = await bound();
          const before = (
            await admin.query(
              "SELECT bucket,attempts FROM identity_rate_counters WHERE bucket LIKE 'mfa:%' ORDER BY bucket",
            )
          ).rows;
          for (let i = 0; i < 60; i++)
            await mfa.actions(a.full.token, "discovery-source");
          await assert.rejects(
            mfa.actions(a.full.token, "discovery-source"),
            RateLimitFailure,
          );
          assert.deepEqual(
            (
              await admin.query(
                "SELECT bucket,attempts FROM identity_rate_counters WHERE bucket LIKE 'mfa:%' ORDER BY bucket",
              )
            ).rows,
            before,
          );
          // Discovery exhaustion cannot block three valid login ceremonies.
          for (let i = 0; i < 3; i++) {
            const login = await a.login(),
              c = await mfa.begin(login.token, "recovery", "discovery-source");
            assert.ok(
              (
                await mfa.complete(
                  login.token,
                  c.challenge,
                  "recovery",
                  { recoveryCode: a.setup.recoveryCodes![i] },
                  "discovery-source",
                )
              ).issued,
            );
          }
          const login = await a.login(),
            c = await mfa.begin(login.token, "recovery", "discovery-source");
          // Only completions spend the guessing budget (10 per account and
          // source): three valid ones above, seven failures here.
          for (let i = 0; i < 7; i++)
            await denied(
              mfa.complete(
                login.token,
                c.challenge,
                "recovery",
                { recoveryCode: "bad" },
                "discovery-source",
              ),
            );
          await assert.rejects(
            mfa.complete(
              login.token,
              c.challenge,
              "recovery",
              { recoveryCode: a.setup.recoveryCodes![3] },
              "discovery-source",
            ),
            RateLimitFailure,
          );
        },
      );
      await t.test(
        "a dead cookie never spends its owner's MFA budgets; a live restricted sign-in still finishes",
        async () => {
          const a = await bound();
          const sha = (value: string) =>
            createHash("sha256").update(value).digest("hex");
          const owned = async () =>
            (
              await admin.query(
                "SELECT bucket,attempts FROM identity_rate_counters WHERE bucket = ANY($1::text[]) ORDER BY bucket",
                [
                  ["mfa", "mfa_begin", "mfa_discovery"].map(
                    (action) => `${action}:account:${sha(a.id)}`,
                  ),
                ],
              )
            ).rows;
          // A live restricted sign-in's challenge, which the dead cookies try.
          const live = await a.login(),
            challenge = await mfa.begin(live.token, "recovery", randomUUID());
          const before = await owned();
          const tryAll = async (token: string) => {
            await denied(mfa.actions(token, randomUUID()));
            await denied(mfa.begin(token, "recovery", randomUUID()));
            await denied(
              mfa.complete(
                token,
                challenge.challenge,
                "recovery",
                { recoveryCode: a.setup.recoveryCodes![0] },
                randomUUID(),
              ),
            );
          };
          // Signed out (the Sessions card's sign-out), and a full one too.
          const revoked = await a.login();
          assert.equal(await store.revokeCurrentSession(revoked.token), true);
          await tryAll(revoked.token);
          assert.equal(await store.revokeCurrentSession(a.full.token), true);
          await tryAll(a.full.token);
          // Expired.
          const expired = await a.login();
          await admin.query(
            "UPDATE sessions SET created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
            [expired.session.id],
          );
          await tryAll(expired.token);
          // Not on the account's current auth_version (the column's check
          // keeps it positive, so it is moved the other way).
          const stale = await a.login();
          await admin.query(
            "UPDATE sessions SET auth_version=auth_version+1 WHERE id=$1",
            [stale.session.id],
          );
          await tryAll(stale.token);
          assert.deepEqual(await owned(), before);
          // Only the full session setup issued; none of the tries made one.
          assert.equal(await count(a.id), 1);

          // The sign-in's second step comes from a restricted session: it is
          // charged to its own account and finishes as before.
          const done = await mfa.complete(
            live.token,
            challenge.challenge,
            "recovery",
            { recoveryCode: a.setup.recoveryCodes![0] },
            randomUUID(),
          );
          assert.ok(done.issued);
          const after = await owned();
          const attempts = (rows: { bucket: string; attempts: number }[]) =>
            Object.fromEntries(rows.map((row) => [row.bucket, row.attempts]));
          assert.equal(
            attempts(after)[`mfa:account:${sha(a.id)}`],
            (attempts(before)[`mfa:account:${sha(a.id)}`] ?? 0) + 1,
          );
        },
      );
      await t.test(
        "final SQL delay cannot extend password proof with a longer restricted lifetime",
        async () => {
          const longStore = new PostgresIdentityStore(pool!, {
            restrictedSeconds: 1200,
            fullSeconds: 172800,
          });
          const longCredentials = new PostgresCredentials(pool!, longStore, {
            keys,
            origin,
          });
          const longMfa = new PostgresMfa(
            pool!,
            longStore,
            keys,
            longCredentials,
          );
          const a = await bound();
          for (const future of [false, true]) {
            const login = await longCredentials.login(
              a.email,
              password,
              randomUUID(),
            );
            const c = await longMfa.begin(
              login.token,
              "recovery",
              randomUUID(),
            );
            await admin.query(
              `UPDATE sessions SET password_verified_at=clock_timestamp()+${future ? "interval '1 minute'" : "interval '-598 seconds'"} WHERE id=$1`,
              [login.session.id],
            );
            await admin.query(
              "CREATE FUNCTION delayed_final_proof() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL THEN PERFORM pg_sleep(2.2); END IF; RETURN NEW; END $$",
            );
            await admin.query(
              "CREATE TRIGGER delayed_final_proof AFTER UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION delayed_final_proof()",
            );
            try {
              await denied(
                longMfa.complete(
                  login.token,
                  c.challenge,
                  "recovery",
                  { recoveryCode: a.setup.recoveryCodes![0] },
                  randomUUID(),
                ),
              );
            } finally {
              await admin.query("DROP TRIGGER delayed_final_proof ON sessions");
              await admin.query("DROP FUNCTION delayed_final_proof()");
            }
            assert.equal(await count(a.id), 1);
            assert.equal(
              (
                await admin.query(
                  "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
                  [digestToken(c.challenge)],
                )
              ).rows[0].consumed_at,
              null,
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NOT NULL",
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
            assert.ok(await longStore.currentSession(login.token));
          }
        },
      );
      await t.test(
        "MFA guessing budgets survive concurrent failures and new sessions",
        async () => {
          const a = await bound(),
            login = await a.login(),
            challenge = await mfa.begin(
              login.token,
              "authenticate",
              randomUUID(),
            );
          const results = await Promise.allSettled(
            Array.from({ length: 14 }, () =>
              mfa.complete(
                login.token,
                challenge.challenge,
                "login",
                { code: "bad" },
                "same-source",
              ),
            ),
          );
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            0,
          );
          assert.equal(
            results.filter(
              (r) =>
                r.status === "rejected" && r.reason instanceof RateLimitFailure,
            ).length,
            4,
          );
          const mfaLogs: string[] = [];
          const handler = mfaHandlers(() => ({
            mfa,
            origin,
            secure: true,
            source: { mode: "shared" },
            logRateLimit: (line) => mfaLogs.push(line),
          }));
          await admin.query(
            "UPDATE identity_rate_counters SET expires_at=clock_timestamp()-interval '1 second'",
          );
          const request = () =>
            new Request(`${origin}/api/identity/mfa/login`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${login.token}`,
              },
              body: JSON.stringify({
                challenge: challenge.challenge,
                code: "bad",
              }),
            });
          const responses = await Promise.all(
            Array.from({ length: 12 }, () => handler("login")(request())),
          );
          assert.equal(responses.filter((r) => r.status === 429).length, 2);
          assert.ok(
            responses.filter((r) => r.status === 429).every(retryWithinWindow),
          );
          // The real wait: a spent bucket with 70 seconds left, and no other
          // bucket full.
          await admin.query("DELETE FROM identity_rate_counters");
          await admin.query(
            "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,20,clock_timestamp()+interval '70 seconds')",
            [`mfa:account:${createHash("sha256").update(a.id).digest("hex")}`],
          );
          const refused = await handler("login")(request());
          assert.equal(refused.status, 429);
          const seconds = Number(refused.headers.get("retry-after"));
          assert.ok(seconds >= 69 && seconds <= 70, `Retry-After ${seconds}`);
          assert.equal(mfaLogs.length, 3);
          const lastLog = JSON.parse(mfaLogs[2]);
          assert.equal(lastLog.scope, "identity");
          assert.equal(lastLog.event, "rate_limited");
          assert.equal(lastLog.action, "mfa:login");
          assert.deepEqual(lastLog.buckets, ["mfa:account"]);
          assert.ok(!mfaLogs[2].includes(a.id) && !mfaLogs[2].includes(login.token));
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
