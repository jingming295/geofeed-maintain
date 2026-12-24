import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { hash } from "@node-rs/argon2";
import { createPostgresPool } from "../../src/infra/db/client";
import {
  PostgresConfigError,
  readPostgresConfig,
} from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  PostgresCredentials,
  RateLimitFailure,
  readIdentityRateLimits,
} from "../../src/infra/db/identity-credentials";
import {
  decryptMail,
  encryptMail,
  mailAAD,
  readMailKeys,
} from "../../src/infra/mail/crypto";
import { MailOutbox } from "../../src/infra/mail/outbox";
import {
  hashPlainPassword,
  normalizeEmail,
  passwordOptions,
  validatePassword,
  verifyPlainPassword,
} from "../../src/modules/identity/application/password";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import {
  passwordHandlers,
  readSourceConfig,
  requestSource,
} from "../../src/server/identity/password-http";
import { digestToken } from "../../src/modules/identity/application/service";
import { hashBucketPart } from "../../src/infra/db/rate-limit";

const config = readPostgresConfig(process.env, "test");
const password = " correct horse battery 🔐 ";
const keys = { active: "test", keys: { test: randomBytes(32) } };
const origin = "https://identity.example.test";
const denied = (p: Promise<unknown>, code = "invalid_request") =>
  assert.rejects(
    p,
    (e: unknown) => e instanceof IdentityFailure && e.code === code,
  );

test(
  "PostgreSQL password lifecycle and encrypted mail",
  { timeout: 120000 },
  async (t) => {
    const root = createPostgresPool(config),
      admin = await root.connect();
    const name = `password_run_${randomUUID().replaceAll("-", "")}`,
      schema = quoteSchema(name);
    let pool: Pool | undefined,
      created = false;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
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
      const store = new PostgresIdentityStore(pool);
      const credentials = new PostgresCredentials(pool, store, {
        keys,
        origin,
      });
      const email = () => `${randomUUID()}@example.test`;
      const user = async (mail: string) =>
        (await admin.query("SELECT * FROM users WHERE email=$1", [mail]))
          .rows[0];
      const mails = async (mail: string) =>
        (
          await admin.query(
            "SELECT m.* FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id JOIN users u ON u.id=t.user_id WHERE u.email=$1 ORDER BY m.created_at,m.id",
            [mail],
          )
        ).rows;
      const token = async (mail: string) => {
        const rows = await mails(mail),
          row = rows.at(-1)!;
        const payload = decryptMail(
          keys,
          row.key_id,
          mailAAD(row.id, row.token_id),
          row.ciphertext,
        ) as { text: string };
        return /#token=([A-Za-z0-9_-]{43})/.exec(payload.text)![1];
      };
      async function register(verified = false) {
        const mail = email();
        await credentials.register(mail, password, "fixture");
        const proof = await token(mail);
        if (verified) await credentials.verifyEmail(proof, "fixture");
        return { mail, proof, id: (await user(mail)).id };
      }
      const count = async (table: string) =>
        (await admin.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n;

      await t.test(
        "normalization, Unicode password bounds, explicit schemes and no trimming",
        async () => {
          assert.equal(normalizeEmail(" A@EXAMPLE.TEST "), "a@example.test");
          for (const p of [
            "short",
            "x".repeat(129),
            "\ud800".repeat(12),
            "x".repeat(1025),
          ])
            assert.throws(() => validatePassword(p));
          assert.equal(validatePassword("🔐".repeat(12)), "🔐".repeat(12));
          assert.equal(validatePassword("a", false), "a");
          const encoded = await hashPlainPassword(password);
          assert.match(encoded, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
          assert.equal(
            await verifyPlainPassword(password, {
              passwordHash: encoded,
              credentialScheme: "argon2id",
            }),
            true,
          );
          assert.equal(
            await verifyPlainPassword(password.trim(), {
              passwordHash: encoded,
              credentialScheme: "argon2id",
            }),
            false,
          );
          assert.equal(
            await verifyPlainPassword(password, {
              passwordHash: encoded,
              credentialScheme: "argon2id_sha256",
            }),
            false,
          );
          assert.throws(() => readMailKeys({}));
          const encrypted = encryptMail(keys, "bound-row", {
            secret: "fixture",
          });
          assert.throws(() =>
            decryptMail(
              keys,
              encrypted.keyId,
              "other-row",
              encrypted.ciphertext,
            ),
          );
          assert.throws(() =>
            decryptMail(
              { active: "test", keys: { test: randomBytes(32) } },
              "test",
              "bound-row",
              encrypted.ciphertext,
            ),
          );
        },
      );

      await t.test(
        "registration atomically queues encrypted bearer and duplicate never overwrites",
        async () => {
          const a = await register();
          const before = await user(a.mail),
            row = (await mails(a.mail))[0];
          assert.equal(before.status, "pending");
          assert.equal(before.role, "user");
          assert.equal(before.email_verified_at, null);
          assert.ok(!row.ciphertext.includes(a.proof));
          assert.equal(
            (
              await admin.query(
                "SELECT token_digest FROM identity_tokens WHERE id=$1",
                [row.token_id],
              )
            ).rows[0].token_digest,
            digestToken(a.proof),
          );
          assert.ok(
            Math.abs(
              row.expires_at.getTime() - row.created_at.getTime() - 86400000,
            ) < 1000,
          );
          await credentials.register(
            ` ${a.mail.toUpperCase()} `,
            "different password 123",
            "fixture",
          );
          assert.equal(
            (await user(a.mail)).password_hash,
            before.password_hash,
          );
          assert.equal((await mails(a.mail)).length, 1);
          const counts = [
            await count("users"),
            await count("identity_tokens"),
            await count("mail_outbox"),
          ];
          await admin.query(
            "ALTER TABLE mail_outbox ADD CONSTRAINT injected_mail_failure CHECK (false) NOT VALID",
          );
          try {
            await assert.rejects(
              credentials.register(email(), password, "fixture"),
            );
          } finally {
            await admin.query(
              "ALTER TABLE mail_outbox DROP CONSTRAINT injected_mail_failure",
            );
          }
          assert.deepEqual(
            [
              await count("users"),
              await count("identity_tokens"),
              await count("mail_outbox"),
            ],
            counts,
          );
        },
      );

      await t.test(
        "email proof consumes once, revokes pending sessions and requires fresh restricted login",
        async () => {
          const a = await register();
          const pending = await credentials.login(a.mail, password, "fixture");
          assert.equal(pending.session.purpose, "email_pending");
          await denied(
            store.requireCapability(pending.token, "private_read"),
            "forbidden",
          );
          const results = await Promise.allSettled([
            credentials.verifyEmail(a.proof, "fixture"),
            credentials.verifyEmail(a.proof, "fixture"),
          ]);
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            1,
          );
          assert.equal(await store.currentSession(pending.token), null);
          await denied(credentials.verifyEmail(a.proof, "fixture"));
          const session = await credentials.login(a.mail, password, "fixture");
          assert.equal(session.session.purpose, "password_verified");
          await denied(
            store.requireCapability(session.token, "private_read"),
            "forbidden",
          );
          assert.equal((await user(a.mail)).verification_source, "email");
          assert.ok((await mails(a.mail)).every((m) => m.ciphertext === null));
        },
      );

      await t.test(
        "expired, wrong-purpose, stale-version and invalid email tokens fail",
        async () => {
          for (const change of [
            "created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day'",
            "purpose='reset_password'",
            "auth_version=auth_version+1",
          ]) {
            const a = await register();
            await admin.query(
              `UPDATE identity_tokens SET ${change} WHERE user_id=$1`,
              [a.id],
            );
            await denied(credentials.verifyEmail(a.proof, "fixture"));
            assert.equal((await user(a.mail)).email_verified_at, null);
          }
          await denied(credentials.verifyEmail("malformed", "fixture"));
        },
      );

      await t.test(
        "native and both legacy credentials authenticate and upgrade safely",
        async () => {
          const sha = (v: string) =>
            createHash("sha256").update(v).digest("hex");
          for (const scheme of [
            "legacy_double_sha256",
            "argon2id_sha256",
          ] as const) {
            const a = await register(true),
              short = "oldpwd";
            const encoded =
              scheme === "legacy_double_sha256"
                ? sha(sha(short) + "m/tK+e3N:Pdn:SIwo4CN")
                : await hash(sha(short), passwordOptions);
            await admin.query(
              "UPDATE users SET credential_scheme=$2,password_hash=$3,verification_source='migration' WHERE id=$1",
              [a.id, scheme, encoded],
            );
            await denied(
              credentials.login(a.mail, "wrong", "fixture"),
              "unauthenticated",
            );
            const session = await credentials.login(a.mail, short, "fixture");
            assert.equal(session.session.purpose, "password_verified");
            const changed = await user(a.mail);
            assert.equal(changed.credential_scheme, "argon2id");
            assert.equal(
              await verifyPlainPassword(short, {
                passwordHash: changed.password_hash,
                credentialScheme: changed.credential_scheme,
              }),
              true,
            );
            assert.equal(changed.role, "user");
          }
          await denied(
            credentials.login(email(), password, "fixture"),
            "unauthenticated",
          );
          for (const change of [
            "status='disabled'",
            "deleted_at=clock_timestamp()",
          ]) {
            const a = await register(true);
            await admin.query(`UPDATE users SET ${change} WHERE id=$1`, [a.id]);
            await denied(
              credentials.login(a.mail, password, "fixture"),
              "unauthenticated",
            );
          }
        },
      );

      await t.test(
        "credential change between password proof and locked session issuance rejects stale proof",
        async () => {
          const a = await register(true);
          const original = store.passwordSession.bind(store);
          store.passwordSession = async (id, verifier) => {
            await admin.query(
              "UPDATE users SET auth_version=auth_version+1 WHERE id=$1",
              [id],
            );
            return original(id, verifier);
          };
          try {
            await denied(
              credentials.login(a.mail, password, "fixture"),
              "unauthenticated",
            );
          } finally {
            store.passwordSession = original;
          }
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM sessions WHERE user_id=$1",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
        },
      );

      await t.test(
        "reset exactly once revokes all sessions and tokens, keeps role/email, audits; new login still needs MFA",
        async () => {
          const a = await register(true),
            before = await user(a.mail);
          const s1 = await credentials.login(a.mail, password, "fixture"),
            s2 = await credentials.login(a.mail, password, "fixture");
          await credentials.requestMail(a.mail, "reset_password", "fixture");
          const reset = await token(a.mail);
          await credentials.requestMail(a.mail, "reset_password", "fixture");
          const other = await token(a.mail);
          const mail = (await mails(a.mail)).at(-1)!;
          assert.ok(
            Math.abs(
              mail.expires_at.getTime() - mail.created_at.getTime() - 1800000,
            ) < 1000,
          );
          const results = await Promise.allSettled([
            credentials.resetPassword(
              reset,
              "replacement password 🔑",
              "fixture",
            ),
            credentials.resetPassword(
              reset,
              "other replacement password",
              "fixture",
            ),
          ]);
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            1,
          );
          const winning =
            results[0].status === "fulfilled"
              ? "replacement password 🔑"
              : "other replacement password";
          const after = await user(a.mail);
          assert.equal(after.auth_version, before.auth_version + 1);
          assert.equal(after.role, before.role);
          assert.deepEqual(after.email_verified_at, before.email_verified_at);
          assert.equal(await store.currentSession(s1.token), null);
          assert.equal(await store.currentSession(s2.token), null);
          await denied(
            credentials.resetPassword(other, "replacement password", "fixture"),
          );
          await denied(
            credentials.login(a.mail, password, "fixture"),
            "unauthenticated",
          );
          assert.equal(
            (await credentials.login(a.mail, winning, "fixture")).session
              .purpose,
            "password_verified",
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1 AND action='reset_password'",
                [a.id],
              )
            ).rows[0].n,
            1,
          );
          assert.ok((await mails(a.mail)).every((m) => m.ciphertext === null));
        },
      );

      await t.test(
        "audit failure rolls reset password, consumed token, outbox and revocations back",
        async () => {
          const a = await register(true),
            before = await user(a.mail);
          const session = await credentials.login(a.mail, password, "fixture");
          await credentials.requestMail(a.mail, "reset_password", "fixture");
          const reset = await token(a.mail);
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_audit_failure CHECK (action <> 'reset_password') NOT VALID",
          );
          try {
            await assert.rejects(
              credentials.resetPassword(
                reset,
                "replacement password",
                "fixture",
              ),
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_audit_failure",
            );
          }
          assert.equal(
            (await user(a.mail)).password_hash,
            before.password_hash,
          );
          assert.equal((await user(a.mail)).auth_version, before.auth_version);
          assert.ok(await store.currentSession(session.token));
          assert.equal(
            (
              await admin.query(
                "SELECT consumed_at FROM identity_tokens WHERE token_digest=$1",
                [digestToken(reset)],
              )
            ).rows[0].consumed_at,
            null,
          );
          assert.ok((await mails(a.mail)).at(-1)!.ciphertext);
          await credentials.resetPassword(
            reset,
            "replacement password",
            "fixture",
          );
        },
      );

      const actions = async (id: string) =>
        (
          await admin.query(
            "SELECT action FROM identity_audit_events WHERE target_user_id=$1 ORDER BY action",
            [id],
          )
        ).rows.map((row) => row.action);
      /** An account and the reset link just mailed to it. */
      async function forgot(verified = false) {
        const a = await register(verified);
        await credentials.requestMail(a.mail, "reset_password", "fixture");
        return { ...a, reset: await token(a.mail) };
      }

      await t.test(
        "a reset proves the address; one that was proven keeps its time and source",
        async () => {
          // Never verified, signed up a moment ago.
          const young = await forgot();
          const pending = await credentials.login(
            young.mail,
            password,
            "fixture",
          );
          assert.equal(pending.session.purpose, "email_pending");
          await credentials.resetPassword(
            young.reset,
            "replacement password",
            "fixture",
          );
          const after = await user(young.mail);
          assert.equal(after.status, "active");
          assert.ok(after.email_verified_at);
          assert.equal(after.verification_source, "email");
          assert.deepEqual(await actions(young.id), [
            "reset_password",
            "verify_email",
          ]);
          assert.equal(await store.currentSession(pending.token), null);
          await denied(credentials.verifyEmail(young.proof, "fixture"));
          assert.equal(
            (
              await credentials.login(
                young.mail,
                "replacement password",
                "fixture",
              )
            ).session.purpose,
            "password_verified",
          );

          for (const source of ["email", "migration", "bootstrap"]) {
            const a = await forgot(true);
            await admin.query(
              "UPDATE users SET verification_source=$2,email_verified_at=clock_timestamp()-interval '1 year' WHERE id=$1",
              [a.id, source],
            );
            const before = await user(a.mail);
            await credentials.resetPassword(
              a.reset,
              "replacement password",
              "fixture",
            );
            const later = await user(a.mail);
            assert.deepEqual(
              later.email_verified_at,
              before.email_verified_at,
              source,
            );
            assert.equal(later.verification_source, source);
            // The one `verify_email` is the sign-up's own.
            assert.deepEqual(await actions(a.id), [
              "reset_password",
              "verify_email",
            ]);
          }
        },
      );

      await t.test("a reset that fails proves nothing", async () => {
        const audits = () => count("identity_audit_events");
        /** Everything a reset writes to, for one account. */
        const asIs = async (a: { mail: string; id: string }) => ({
          user: await user(a.mail),
          tokens: (
            await admin.query(
              "SELECT * FROM identity_tokens WHERE user_id=$1 ORDER BY id",
              [a.id],
            )
          ).rows,
          audits: await audits(),
        });
        async function refused(
          a: { mail: string; id: string; reset: string },
          attempt: () => Promise<void>,
        ) {
          const before = await asIs(a);
          assert.equal(before.user.email_verified_at, null);
          await attempt();
          assert.deepEqual(await asIs(a), before);
        }
        const reset = (link: string, to = "replacement password") =>
          credentials.resetPassword(link, to, "fixture");

        for (const spoil of [
          "expired",
          "used",
          "disabled",
          "deleted",
        ] as const) {
          const a = await forgot();
          await admin.query(
            {
              expired:
                "UPDATE identity_tokens SET created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE user_id=$1",
              used: "UPDATE identity_tokens SET consumed_at=clock_timestamp() WHERE user_id=$1",
              disabled: "UPDATE users SET status='disabled' WHERE id=$1",
              deleted:
                "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1",
            }[spoil],
            [a.id],
          );
          await refused(a, () => denied(reset(a.reset)));
        }

        const a = await forgot();
        for (const password of ["too short", "x".repeat(129)])
          await refused(a, () => denied(reset(a.reset, password)));
        // The verification is part of the reset, not something that follows it.
        await admin.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_verify_failure CHECK (action <> 'verify_email') NOT VALID",
        );
        try {
          await refused(a, () => assert.rejects(reset(a.reset)));
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_verify_failure",
          );
        }
        await reset(a.reset);
        assert.ok((await user(a.mail)).email_verified_at);
      });

      await t.test(
        "atomic fixed windows count concurrent failures; same source supports independent users",
        async () => {
          const account = email();
          const results = await Promise.allSettled(
            Array.from({ length: 20 }, () =>
              credentials.throttle("login", "parallel-source", account),
            ),
          );
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            10,
          );
          assert.ok(
            results
              .filter((r) => r.status === "rejected")
              .every((r) => r.reason instanceof RateLimitFailure),
          );
          await credentials.throttle("login", "parallel-source", email());
          await credentials.throttle("login", "parallel-source", email());
          const a = await register();
          for (let i = 0; i < 10; i++)
            await denied(
              credentials.login(a.mail, "wrong", "failure-source"),
              "unauthenticated",
            );
          await assert.rejects(
            credentials.login(a.mail, password, "failure-source"),
            RateLimitFailure,
          );
          const expiries = (
            await admin.query(
              "SELECT expires_at FROM identity_rate_counters WHERE bucket LIKE 'login:pair:%' ORDER BY bucket",
            )
          ).rows;
          await assert.rejects(
            credentials.login(a.mail, password, "failure-source"),
            RateLimitFailure,
          );
          assert.deepEqual(
            (
              await admin.query(
                "SELECT expires_at FROM identity_rate_counters WHERE bucket LIKE 'login:pair:%' ORDER BY bucket",
              )
            ).rows,
            expiries,
          );
          await admin.query(
            "UPDATE identity_rate_counters SET expires_at=clock_timestamp()-interval '1 second'",
          );
          await credentials.login(a.mail, password, "failure-source");
        },
      );

      await t.test(
        "HTTP generic responses, exact Origin, body bounds, ignored forwarding, secure cookie and sanitized faults",
        async () => {
          const handlers = passwordHandlers(() => ({
            credentials,
            origin,
            secure: true,
            source: { mode: "shared" },
          }));
          const request = (
            body: unknown,
            headers: Record<string, string> = {},
          ) =>
            new Request(`${origin}/api/identity/login`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                ...headers,
              },
              body: JSON.stringify(body),
            });
          const a = await register();
          const one = await handlers("request-reset")(
            request({ email: a.mail }),
          );
          const two = await handlers("request-reset")(
            request({ email: email() }),
          );
          assert.equal(one.status, 200);
          assert.deepEqual(await one.json(), await two.json());
          for (const bad of ["null", "https://identity.example.test.evil", ""])
            assert.equal(
              (
                await handlers("login")(
                  request({ email: a.mail, password }, { origin: bad }),
                )
              ).status,
              403,
            );
          assert.equal(
            (
              await handlers("login")(
                request({ email: a.mail, password: "x".repeat(9000) }),
              )
            ).status,
            413,
          );
          assert.equal(
            (
              await handlers("login")(
                request(
                  { email: a.mail, password },
                  { "content-type": "text/plain" },
                ),
              )
            ).status,
            400,
          );
          assert.equal(
            (
              await handlers("login")(
                request({ email: a.mail, password, userId: a.id }),
              )
            ).status,
            400,
          );
          const forwarded = request(
            {},
            {
              "x-forwarded-for": "8.8.8.8, 1.1.1.1",
              "cf-connecting-ip": "8.8.8.8",
            },
          );
          assert.equal(
            requestSource(forwarded, readSourceConfig({})),
            "shared-ingress",
          );
          const trusted = readSourceConfig({
            IDENTITY_SOURCE_MODE: "trusted-ingress",
            IDENTITY_TRUSTED_IP_HEADER: "x-real-ip",
          });
          assert.throws(() => requestSource(forwarded, trusted));
          assert.throws(() =>
            requestSource(
              request({}, { "x-real-ip": "1.1.1.1, 8.8.8.8" }),
              trusted,
            ),
          );
          assert.equal(
            requestSource(
              request({}, { "x-real-ip": "2001:0db8::1" }),
              trusted,
            ),
            "[2001:db8::1]",
          );
          assert.throws(() =>
            readSourceConfig({
              IDENTITY_SOURCE_MODE: "trusted-ingress",
              IDENTITY_TRUSTED_IP_HEADER: "x-forwarded-for",
            }),
          );
          const response = await handlers("login")(
            request({ email: a.mail, password }),
          );
          assert.equal(response.status, 200);
          assert.match(
            response.headers.get("set-cookie")!,
            /HttpOnly; SameSite=Lax; Secure$/,
          );
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.doesNotMatch(await response.text(), /token|password_hash/);
          const faulty = passwordHandlers(() => {
            throw new Error("secret credentials sentinel");
          });
          const failure = await faulty("register")(request({}));
          assert.equal(failure.status, 503);
          assert.doesNotMatch(await failure.text(), /secret|sentinel/);
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_http_failure CHECK (action <> 'reset_password') NOT VALID",
          );
          try {
            const reset = await token(a.mail);
            const failure = await handlers("reset-password")(
              request({ token: reset, password: "replacement password" }),
            );
            assert.equal(failure.status, 503);
            assert.doesNotMatch(
              await failure.text(),
              /constraint|SQL|password_hash/,
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_http_failure",
            );
          }
        },
      );

      await t.test(
        "HTTP parallel mail requests enforce 429 and resend responses stay generic",
        async () => {
          const handlers = passwordHandlers(() => ({
            credentials,
            origin,
            secure: true,
            source: { mode: "shared" },
          }));
          const request = (email: string) =>
            new Request(`${origin}/api/identity/resend-verification`, {
              method: "POST",
              headers: { origin, "content-type": "application/json" },
              body: JSON.stringify({ email }),
            });
          const a = await register();
          const known = await handlers("resend-verification")(request(a.mail));
          const absent = await handlers("resend-verification")(
            request(email()),
          );
          assert.deepEqual(await known.json(), await absent.json());
          const target = email();
          const responses = await Promise.all(
            Array.from({ length: 8 }, () =>
              handlers("request-reset")(request(target)),
            ),
          );
          assert.equal(responses.filter((r) => r.status === 200).length, 5);
          assert.equal(responses.filter((r) => r.status === 429).length, 3);
          assert.ok(
            responses
              .filter((r) => r.status === 429)
              .every((r) => {
                // The seconds left in the refusing window, never more.
                const seconds = Number(r.headers.get("retry-after"));
                return (
                  Number.isSafeInteger(seconds) &&
                  seconds >= 1 &&
                  seconds <= 900
                );
              }),
          );
          const bytes = new TextEncoder().encode("x".repeat(9000));
          const streamed = new Request(`${origin}/api/identity/register`, {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            duplex: "half",
          } as RequestInit);
          assert.equal((await handlers("register")(streamed)).status, 413);
        },
      );

      await t.test(
        "trusted-ingress counts per client IP: signup 5, mail 10, sign-in 100, the real Retry-After, and shared mode unchanged",
        async () => {
          // A fresh window for every bucket, before and after.
          const expireAll = () =>
            admin.query(
              "UPDATE identity_rate_counters SET expires_at=clock_timestamp()-interval '1 second'",
            );
          await expireAll();
          const trustedLogs: string[] = [];
          const trusted = passwordHandlers(() => ({
            credentials,
            origin,
            secure: true,
            source: readSourceConfig({
              IDENTITY_SOURCE_MODE: "trusted-ingress",
              IDENTITY_TRUSTED_IP_HEADER: "cf-connecting-ip",
            }),
            logRateLimit: (line) => trustedLogs.push(line),
          }));
          const shared = passwordHandlers(() => ({
            credentials,
            origin,
            secure: true,
            source: { mode: "shared" },
          }));
          const call = (
            handlers: typeof trusted,
            action:
              "register" | "login" | "resend-verification" | "request-reset",
            body: Record<string, string>,
            headers: Record<string, string> = {},
          ) =>
            handlers(action)(
              new Request(`${origin}/api/identity/${action}`, {
                method: "POST",
                headers: {
                  origin,
                  "content-type": "application/json",
                  ...headers,
                },
                body: JSON.stringify(body),
              }),
            );
          const from = (ip: string) => ({ "cf-connecting-ip": ip });
          const attempts = async (bucket: string) =>
            (
              await admin.query(
                "SELECT attempts FROM identity_rate_counters WHERE bucket=$1 AND expires_at>clock_timestamp()",
                [bucket],
              )
            ).rows[0]?.attempts ?? 0;
          const ipKey = (kind: string, ip: string) =>
            `${kind}:ip:${hashBucketPart(ip)}`;
          const wait = (response: Response) => {
            const seconds = Number(response.headers.get("retry-after"));
            assert.ok(
              Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 900,
              `Retry-After ${response.headers.get("retry-after")}`,
            );
            return seconds;
          };
          // Every counter row and its attempts, expired or not.
          const allCounters = async () =>
            (
              await admin.query(
                "SELECT count(*)::int n, coalesce(sum(attempts),0)::int s FROM identity_rate_counters",
              )
            ).rows[0];

          // Signup: five per IP in the window, distinct emails; the sixth is
          // a 429 with the seconds left, and it still counts.
          const signup = "198.51.100.11";
          for (let i = 0; i < 5; i++)
            assert.equal(
              (
                await call(
                  trusted,
                  "register",
                  { email: email(), password },
                  from(signup),
                )
              ).status,
              200,
              `signup ${i + 1}`,
            );
          const sixth = await call(
            trusted,
            "register",
            { email: email(), password },
            from(signup),
          );
          assert.equal(sixth.status, 429);
          assert.equal(sixth.headers.get("cache-control"), "no-store");
          wait(sixth);
          assert.deepEqual(await sixth.json(), {
            code: "rate_limited",
            message: "Too many attempts. Try again later.",
          });
          assert.equal(await attempts(ipKey("register", signup)), 6);
          assert.equal(await attempts(ipKey("mail", signup)), 6);
          assert.equal(await attempts(`source:${hashBucketPart(signup)}`), 6);
          // Another IP signs up as before.
          assert.equal(
            (
              await call(
                trusted,
                "register",
                { email: email(), password },
                from("198.51.100.12"),
              )
            ).status,
            200,
          );

          // IPv6 counts per /64: addresses inside one /64 share the signup
          // budget, and the next /64 has its own.
          for (const address of [
            "2001:db8:1:2::1",
            "2001:db8:1:2::2",
            "2001:db8:1:2:ffff::9",
            "2001:DB8:1:2:0:0:0:3",
            "2001:db8:1:2:abcd:1:2:3",
          ])
            assert.equal(
              (
                await call(
                  trusted,
                  "register",
                  { email: email(), password },
                  from(address),
                )
              ).status,
              200,
              address,
            );
          assert.equal(
            (
              await call(
                trusted,
                "register",
                { email: email(), password },
                from("2001:db8:1:2::77"),
              )
            ).status,
            429,
          );
          assert.equal(
            await attempts(
              `register:ip:${hashBucketPart("2001:db8:1:2::/64")}`,
            ),
            6,
          );
          assert.equal(
            (
              await call(
                trusted,
                "register",
                { email: email(), password },
                from("2001:db8:1:3::1"),
              )
            ).status,
            200,
          );

          // An IPv4-mapped IPv6 address spends its IPv4's budget: the mapped
          // form and the plain one share five signups.
          const mapped = "198.51.100.13";
          for (const address of [
            `::ffff:${mapped}`,
            mapped,
            `::FFFF:${mapped}`,
            "::ffff:c633:640d",
            mapped,
          ])
            assert.equal(
              (
                await call(
                  trusted,
                  "register",
                  { email: email(), password },
                  from(address),
                )
              ).status,
              200,
              address,
            );
          for (const address of [`::ffff:${mapped}`, mapped])
            assert.equal(
              (
                await call(
                  trusted,
                  "register",
                  { email: email(), password },
                  from(address),
                )
              ).status,
              429,
              address,
            );
          assert.equal(await attempts(ipKey("register", mapped)), 7);
          assert.equal(await attempts(ipKey("mail", mapped)), 7);

          // Invalid input is a 400 that leaves both per-IP budgets alone; the
          // source, account and pair buckets still count it.
          const typo = "198.51.100.14";
          const typed = email();
          for (const [action, body] of [
            ["register", { email: "not an email", password }],
            ["register", { email: typed, password: "short" }],
            ["resend-verification", { email: "not an email" }],
            ["request-reset", { email: "not an email" }],
          ] as const)
            assert.equal(
              (await call(trusted, action, body, from(typo))).status,
              400,
              action,
            );
          assert.equal(await attempts(ipKey("register", typo)), 0);
          assert.equal(await attempts(ipKey("mail", typo)), 0);
          assert.equal(await attempts(`source:${hashBucketPart(typo)}`), 4);
          assert.equal(
            await attempts(`register:account:${hashBucketPart(typed)}`),
            1,
          );
          assert.equal(
            await attempts(
              `register:pair:${hashBucketPart(JSON.stringify([typo, typed]))}`,
            ),
            1,
          );

          // Mail counts the same whether the account exists or mail is sent:
          // unknown, pending and already verified addresses, and a signup for
          // an address already taken.
          const prober = "198.51.100.15";
          const pending = await register();
          const verified = await register(true);
          let mailed = 0;
          for (const [action, address] of [
            ["request-reset", email()],
            ["request-reset", verified.mail],
            ["resend-verification", email()],
            ["resend-verification", pending.mail],
            ["resend-verification", verified.mail],
          ] as const) {
            assert.equal(
              (await call(trusted, action, { email: address }, from(prober)))
                .status,
              200,
            );
            assert.equal(await attempts(ipKey("mail", prober)), ++mailed);
          }
          assert.equal(
            (
              await call(
                trusted,
                "register",
                { email: verified.mail, password },
                from(prober),
              )
            ).status,
            200,
          );
          assert.equal(await attempts(ipKey("mail", prober)), mailed + 1);
          assert.equal(await attempts(ipKey("register", prober)), 1);

          // Refused by the IP's signup budget (60 s left), while the same
          // try filled the account-and-source bucket (600 s left): the wait
          // is the longer one.
          const waiting = "198.51.100.16";
          const waited = email();
          for (const [bucket, tries, left] of [
            [ipKey("register", waiting), 5, 60],
            [
              `register:pair:${hashBucketPart(JSON.stringify([waiting, waited]))}`,
              4,
              600,
            ],
          ] as const)
            await admin.query(
              "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,$2,clock_timestamp()+make_interval(secs=>$3))",
              [bucket, tries, left],
            );
          const held = await call(
            trusted,
            "register",
            { email: waited, password },
            from(waiting),
          );
          assert.equal(held.status, 429);
          const heldFor = wait(held);
          assert.ok(heldFor >= 595 && heldFor <= 600, `Retry-After ${heldFor}`);

          // Mail: register, resend-verification and request-reset share ten
          // per IP; the eleventh is a 429 and counts on every bucket.
          const mailer = "198.51.100.21";
          const sends: [
            "register" | "resend-verification" | "request-reset",
            Record<string, string>,
          ][] = [
            ["register", { email: email(), password }],
            ["register", { email: email(), password }],
            ["register", { email: email(), password }],
            ["register", { email: email(), password }],
            ["resend-verification", { email: email() }],
            ["resend-verification", { email: email() }],
            ["resend-verification", { email: email() }],
            ["request-reset", { email: email() }],
            ["request-reset", { email: email() }],
            ["request-reset", { email: email() }],
          ];
          for (const [action, body] of sends)
            assert.equal(
              (await call(trusted, action, body, from(mailer))).status,
              200,
              action,
            );
          for (const action of [
            "request-reset",
            "resend-verification",
          ] as const) {
            const refused = await call(
              trusted,
              action,
              { email: email() },
              from(mailer),
            );
            assert.equal(refused.status, 429, action);
            wait(refused);
          }
          assert.equal(await attempts(ipKey("mail", mailer)), 12);
          assert.equal(await attempts(ipKey("register", mailer)), 4);
          assert.equal(await attempts(`source:${hashBucketPart(mailer)}`), 12);
          assert.equal(
            (
              await call(
                trusted,
                "request-reset",
                { email: email() },
                from("198.51.100.22"),
              )
            ).status,
            200,
          );

          // Two IPs: one that has spent its whole source budget is refused,
          // another still signs in.
          const a = await register(true);
          const spent = "203.0.113.9";
          await admin.query(
            "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,1000,clock_timestamp()+interval '70 seconds')",
            [`source:${hashBucketPart(spent)}`],
          );
          const refused = await call(
            trusted,
            "login",
            { email: a.mail, password },
            from(spent),
          );
          assert.equal(refused.status, 429);
          // The real wait: the refusing bucket has about 70 seconds left.
          const seconds = wait(refused);
          assert.ok(seconds >= 69 && seconds <= 70, `Retry-After ${seconds}`);
          const other = await call(
            trusted,
            "login",
            { email: a.mail, password },
            from("203.0.113.10"),
          );
          assert.equal(other.status, 200);
          assert.ok(other.headers.get("set-cookie"));

          // Sign-in: a hundred per IP, whichever accounts they name.
          const busy = "203.0.113.20";
          await admin.query(
            "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,100,clock_timestamp()+interval '15 minutes')",
            [ipKey("login", busy)],
          );
          const hundredFirst = await call(
            trusted,
            "login",
            { email: a.mail, password },
            from(busy),
          );
          assert.equal(hundredFirst.status, 429);
          wait(hundredFirst);
          assert.equal(await attempts(ipKey("login", busy)), 101);

          // Without the trusted header, or with only forwarding headers, the
          // request is refused 403 before anything is counted.
          const counted = await allCounters();
          for (const headers of [
            {},
            { "x-forwarded-for": "198.51.100.99" },
            { forwarded: "for=198.51.100.99" },
            { "x-real-ip": "198.51.100.99" },
            { "cf-connecting-ip": "198.51.100.99, 198.51.100.98" },
            { "cf-connecting-ip": "not an ip" },
          ] as Record<string, string>[])
            for (const action of [
              "login",
              "register",
              "request-reset",
            ] as const)
              assert.equal(
                (
                  await call(
                    trusted,
                    action,
                    { email: email(), password },
                    headers,
                  )
                ).status,
                403,
                `${action} ${JSON.stringify(headers)}`,
              );
          assert.deepEqual(await allCounters(), counted);

          // Shared mode is unchanged: one source for every client and no
          // per-IP bucket, so six signups in a row all go through.
          for (let i = 0; i < 6; i++)
            assert.equal(
              (
                await call(
                  shared,
                  "register",
                  { email: email(), password },
                  from(signup),
                )
              ).status,
              200,
              `shared signup ${i + 1}`,
            );
          assert.equal(await attempts(ipKey("register", "shared-ingress")), 0);
          assert.equal(await attempts(ipKey("mail", "shared-ingress")), 0);
          await expireAll();
        },
      );

      await t.test(
        "single IP cannot lock out another IP, distributed login:account and limits are configurable with redacted 429 logs",
        async () => {
          const expireAll = () =>
            admin.query(
              "UPDATE identity_rate_counters SET expires_at=clock_timestamp()-interval '1 second'",
            );
          await expireAll();
          const trustedLogs: string[] = [];
          const trusted = passwordHandlers(() => ({
            credentials,
            origin,
            secure: true,
            source: readSourceConfig({
              IDENTITY_SOURCE_MODE: "trusted-ingress",
              IDENTITY_TRUSTED_IP_HEADER: "cf-connecting-ip",
            }),
            logRateLimit: (line) => trustedLogs.push(line),
          }));
          const call = (
            handlers: typeof trusted,
            action:
              "register" | "login" | "resend-verification" | "request-reset",
            body: Record<string, string>,
            ip: string,
          ) =>
            handlers(action)(
              new Request(`${origin}/api/identity/${action}`, {
                method: "POST",
                headers: {
                  origin,
                  "content-type": "application/json",
                  "cf-connecting-ip": ip,
                },
                body: JSON.stringify(body),
              }),
            );
          const attempts = async (bucket: string) =>
            (
              await admin.query(
                "SELECT attempts FROM identity_rate_counters WHERE bucket=$1 AND expires_at>clock_timestamp()",
                [bucket],
              )
            ).rows[0]?.attempts ?? 0;

          // 1. One abusive IP tries 25 wrong passwords on a victim account:
          // the first 10 return 401, the next 15 are refused at `login:pair`,
          // `login:account` stops at 10, and another IP signs right in.
          const victim = await register(true);
          for (let i = 0; i < 10; i++)
            assert.equal(
              (
                await call(
                  trusted,
                  "login",
                  { email: victim.mail, password: "wrong password" },
                  "198.51.100.40",
                )
              ).status,
              401,
            );
          for (let i = 0; i < 15; i++)
            assert.equal(
              (
                await call(
                  trusted,
                  "login",
                  { email: victim.mail, password: "wrong password" },
                  "198.51.100.40",
                )
              ).status,
              429,
            );
          assert.equal(
            await attempts(
              `login:pair:${hashBucketPart(JSON.stringify(["198.51.100.40", victim.mail]))}`,
            ),
            25,
          );
          assert.equal(
            await attempts(`login:account:${hashBucketPart(victim.mail)}`),
            10,
          );
          assert.equal(trustedLogs.length, 15);
          const legit = await call(
            trusted,
            "login",
            { email: victim.mail, password },
            "198.51.100.41",
          );
          assert.equal(legit.status, 200);
          assert.ok(legit.headers.get("set-cookie"));

          // 2. Distributed `login:account` cap (configurable) + redacted logs +
          // `Retry-After` carried across both login steps.
          await expireAll();
          const distLogs: string[] = [];
          const distCreds = new PostgresCredentials(
            pool!,
            store,
            { keys, origin },
            {
              perClient: { register: 2, login: 15, mail: 4 },
              loginAccount: 25,
            },
          );
          const distTrusted = passwordHandlers(() => ({
            credentials: distCreds,
            origin,
            secure: true,
            source: readSourceConfig({
              IDENTITY_SOURCE_MODE: "trusted-ingress",
              IDENTITY_TRUSTED_IP_HEADER: "cf-connecting-ip",
            }),
            logRateLimit: (line) => distLogs.push(line),
          }));
          const distTarget = await register(true);
          for (const [ip, count] of [
            ["198.51.100.51", 10],
            ["198.51.100.52", 10],
            ["198.51.100.53", 5],
          ] as const) {
            for (let i = 0; i < count; i++)
              assert.equal(
                (
                  await call(
                    distTrusted,
                    "login",
                    { email: distTarget.mail, password: "wrong password" },
                    ip,
                  )
                ).status,
                401,
              );
          }
          // Red-team E2-F5 (fix 2026-12-04): the account bucket no longer gates
          // the pre-check and a successful sign-in clears it. The owner's real
          // password gets in through a burned account budget, no 429 is logged
          // on the way, and the next failure starts from a fresh budget.
          const fourthIp = await call(
            distTrusted,
            "login",
            { email: distTarget.mail, password },
            "198.51.100.54",
          );
          assert.equal(fourthIp.status, 200);
          assert.equal(distLogs.length, 0);
          const fifthIp = await call(
            distTrusted,
            "login",
            { email: distTarget.mail, password: "wrong password" },
            "198.51.100.54",
          );
          assert.equal(fifthIp.status, 401);
          assert.equal(
            (
              await admin.query<{ attempts: number }>(
                "SELECT attempts FROM identity_rate_counters WHERE bucket=$1",
                [`login:account:${hashBucketPart(distTarget.mail)}`],
              )
            ).rows[0].attempts,
            1,
          );

          // 10th try fills `login:pair` (600 s left): the pair bucket is a
          // pre-check, so a full pair refuses even the real password with the
          // pair's own wait — `Retry-After` reflects 600 s. The account bucket
          // at its limit no longer plays a part in the answer (E2-F5 fix).
          await admin.query("DELETE FROM identity_rate_counters");
          await admin.query(
            "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,25,clock_timestamp()+interval '60 seconds'),($2,10,clock_timestamp()+interval '600 seconds')",
            [
              `login:account:${hashBucketPart(distTarget.mail)}`,
              `login:pair:${hashBucketPart(JSON.stringify(["198.51.100.55", distTarget.mail]))}`,
            ],
          );
          const spanned = await call(
            distTrusted,
            "login",
            { email: distTarget.mail, password },
            "198.51.100.55",
          );
          assert.equal(spanned.status, 429);
          const spannedWait = Number(spanned.headers.get("retry-after"));
          assert.ok(
            spannedWait >= 595 && spannedWait <= 600,
            `Retry-After ${spannedWait}`,
          );

          // 3. Per-IP env overrides + redacted logs across register/mail/login
          // (including IPv6 /64 normalization in `sourceHash`).
          await expireAll();
          const smallLogs: string[] = [];
          const smallLimits = readIdentityRateLimits({
            IDENTITY_REGISTER_IP_LIMIT: "2",
            IDENTITY_LOGIN_IP_LIMIT: "3",
            IDENTITY_MAIL_IP_LIMIT: "4",
            IDENTITY_LOGIN_ACCOUNT_LIMIT: "50",
          });
          const smallCreds = new PostgresCredentials(
            pool!,
            store,
            { keys, origin },
            smallLimits,
          );
          const smallTrusted = passwordHandlers(() => ({
            credentials: smallCreds,
            origin,
            secure: true,
            source: readSourceConfig({
              IDENTITY_SOURCE_MODE: "trusted-ingress",
              IDENTITY_TRUSTED_IP_HEADER: "cf-connecting-ip",
            }),
            logRateLimit: (line) => smallLogs.push(line),
          }));
          const customIp = "198.51.100.61";
          for (let i = 0; i < 2; i++)
            assert.equal(
              (
                await call(
                  smallTrusted,
                  "register",
                  { email: email(), password },
                  customIp,
                )
              ).status,
              200,
            );
          const thirdRegMail = email();
          assert.equal(
            (
              await call(
                smallTrusted,
                "register",
                { email: thirdRegMail, password },
                customIp,
              )
            ).status,
            429,
          );
          assert.equal(
            (
              await call(
                smallTrusted,
                "request-reset",
                { email: email() },
                customIp,
              )
            ).status,
            200,
          );
          assert.equal(
            (
              await call(
                smallTrusted,
                "request-reset",
                { email: email() },
                customIp,
              )
            ).status,
            429,
          );
          for (let i = 0; i < 3; i++)
            assert.equal(
              (
                await call(
                  smallTrusted,
                  "login",
                  { email: email(), password },
                  "198.51.100.62",
                )
              ).status,
              401,
            );
          assert.equal(
            (
              await call(
                smallTrusted,
                "login",
                { email: email(), password },
                "198.51.100.62",
              )
            ).status,
            429,
          );
          const ipv6Addr = "2001:db8:9:a::42";
          for (let i = 0; i < 3; i++)
            assert.equal(
              (
                await call(
                  smallTrusted,
                  "login",
                  { email: email(), password },
                  ipv6Addr,
                )
              ).status,
              401,
            );
          assert.equal(
            (
              await call(
                smallTrusted,
                "login",
                { email: email(), password },
                ipv6Addr,
              )
            ).status,
            429,
          );
          assert.equal(smallLogs.length, 4);
          const parsedSmall = smallLogs.map((l) => JSON.parse(l));
          assert.equal(parsedSmall[0].action, "register");
          assert.deepEqual(parsedSmall[0].buckets, ["register:ip"]);
          assert.equal(
            parsedSmall[0].sourceHash,
            hashBucketPart(customIp).slice(0, 8),
          );
          assert.ok(!smallLogs[0].includes(customIp));
          assert.ok(!smallLogs[0].includes(thirdRegMail));
          assert.equal(parsedSmall[1].action, "request-reset");
          assert.deepEqual(parsedSmall[1].buckets, ["mail:ip"]);
          assert.equal(parsedSmall[2].action, "login");
          assert.deepEqual(parsedSmall[2].buckets, ["login:ip"]);
          assert.equal(
            parsedSmall[2].sourceHash,
            hashBucketPart("198.51.100.62").slice(0, 8),
          );
          assert.equal(parsedSmall[3].action, "login");
          assert.deepEqual(parsedSmall[3].buckets, ["login:ip"]);
          assert.equal(
            parsedSmall[3].sourceHash,
            hashBucketPart("2001:db8:9:a::/64").slice(0, 8),
          );
          assert.ok(!smallLogs[3].includes("2001:db8"));

          // 4. Env limit parser validation.
          assert.deepEqual(readIdentityRateLimits({}), {
            perClient: { register: 5, login: 100, mail: 10 },
            loginAccount: 100,
          });
          assert.deepEqual(
            readIdentityRateLimits({
              IDENTITY_REGISTER_IP_LIMIT: " ",
              IDENTITY_LOGIN_IP_LIMIT: "",
              IDENTITY_MAIL_IP_LIMIT: " 42 ",
              IDENTITY_LOGIN_ACCOUNT_LIMIT: "10000",
            }),
            {
              perClient: { register: 5, login: 100, mail: 42 },
              loginAccount: 10_000,
            },
          );
          for (const key of [
            "IDENTITY_REGISTER_IP_LIMIT",
            "IDENTITY_LOGIN_IP_LIMIT",
            "IDENTITY_MAIL_IP_LIMIT",
            "IDENTITY_LOGIN_ACCOUNT_LIMIT",
          ]) {
            for (const bad of ["0", "-1", "1.5", "01", "10001", "abc", "10px"])
              assert.throws(
                () => readIdentityRateLimits({ [key]: bad }),
                PostgresConfigError,
                `${key}=${bad}`,
              );
          }
          await expireAll();
        },
      );

      await t.test(
        "mail retry keeps original bearer/deadline, success scrubs and never verifies",
        async () => {
          await admin.query(
            "UPDATE mail_outbox SET state='cancelled',ciphertext=NULL,finished_at=clock_timestamp(),lease_until=NULL WHERE state IN ('queued','running')",
          );
          const a = await register();
          const before = (await mails(a.mail))[0];
          const sent: {
            to: string;
            subject: string;
            text: string;
            messageId: string;
          }[] = [];
          let fail = true;
          const worker = new MailOutbox(pool!, keys, async (message) => {
            sent.push(message);
            if (fail) throw new Error("secret SMTP error");
          });
          assert.deepEqual(await worker.run(), { processed: 1, sent: 0 });
          const retry = (await mails(a.mail))[0];
          assert.equal(retry.state, "queued");
          assert.equal(retry.attempts, 1);
          assert.equal(retry.ciphertext, before.ciphertext);
          assert.deepEqual(retry.expires_at, before.expires_at);
          assert.equal(retry.failure_code, "delivery_failed");
          await admin.query(
            "UPDATE mail_outbox SET available_at=clock_timestamp() WHERE id=$1",
            [retry.id],
          );
          fail = false;
          assert.deepEqual(await worker.run(), { processed: 1, sent: 1 });
          assert.equal(sent[0].to, sent[1].to);
          assert.equal(sent[0].subject, sent[1].subject);
          assert.equal(sent[0].text, sent[1].text);
          assert.match(sent[0].messageId, /^<[0-9a-f-]{36}@geofeed-maintain>$/);
          assert.equal(sent[0].messageId, sent[1].messageId);
          assert.equal((await mails(a.mail))[0].ciphertext, null);
          assert.equal((await user(a.mail)).email_verified_at, null);
          await credentials.verifyEmail(a.proof, "fixture");
        },
      );

      await t.test(
        "SMTP completion after lease takeover cannot ACK another worker's claim",
        async () => {
          const a = await register();
          let entered!: () => void, release!: () => void;
          const started = new Promise<void>((resolve) => {
            entered = resolve;
          });
          const finish = new Promise<void>((resolve) => {
            release = resolve;
          });
          const staleWorker = new MailOutbox(pool!, keys, async () => {
            entered();
            await finish;
          });
          const nextWorker = new MailOutbox(pool!, keys, async () => {});
          const first = await staleWorker.claim();
          assert.ok(first);
          const sending = staleWorker.deliver(first);
          await started;
          await admin.query(
            "UPDATE mail_outbox SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
            [first.id],
          );
          const second = await nextWorker.claim();
          assert.ok(second);
          release();
          assert.equal(await sending, false);
          const row = (await mails(a.mail))[0];
          assert.equal(row.state, "running");
          assert.equal(row.fence, second.fence);
          assert.equal(await nextWorker.deliver(second), true);
        },
      );

      await t.test(
        "outbox races, expired leases, stale ACK, bounded terminal failures and stale-token scrubbing",
        async () => {
          const a = await register();
          let sends = 0;
          const worker = new MailOutbox(pool!, keys, async () => {
            sends++;
          });
          const claims = await Promise.all([worker.claim(), worker.claim()]);
          assert.equal(claims.filter(Boolean).length, 1);
          const stale = claims.find(Boolean)!;
          await admin.query(
            "UPDATE mail_outbox SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
            [stale.id],
          );
          const fresh = await worker.claim();
          assert.ok(fresh);
          assert.ok(fresh.fence > stale.fence);
          assert.equal(await worker.deliver(stale), false);
          assert.equal(sends, 0);
          assert.equal(await worker.deliver(fresh), true);
          assert.equal(sends, 1);
          assert.equal((await mails(a.mail))[0].state, "succeeded");
          const b = await register();
          const failing = new MailOutbox(pool!, keys, async () => {
            throw new Error("fixture");
          });
          for (let i = 0; i < 5; i++) {
            await admin.query(
              "UPDATE mail_outbox SET available_at=clock_timestamp() WHERE state='queued'",
            );
            await failing.run();
          }
          const failed = (await mails(b.mail))[0];
          assert.equal(failed.state, "failed");
          assert.equal(failed.attempts, 5);
          assert.equal(failed.ciphertext, null);
          for (const change of [
            "expires_at=clock_timestamp()-interval '1 second'",
            "auth_version=auth_version+1",
            "consumed_at=clock_timestamp()",
          ]) {
            const c = await register();
            await admin.query(
              `UPDATE identity_tokens SET created_at=clock_timestamp()-interval '1 day',${change} WHERE user_id=$1`,
              [c.id],
            );
            await worker.run();
            assert.equal((await mails(c.mail))[0].ciphertext, null);
            assert.equal(sends, 1);
          }
          const d = await register();
          await admin.query(
            "UPDATE mail_outbox SET expires_at=clock_timestamp()-interval '1 second' WHERE token_id IN (SELECT id FROM identity_tokens WHERE user_id=$1)",
            [d.id],
          );
          await worker.run();
          assert.equal((await mails(d.mail))[0].state, "expired");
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
