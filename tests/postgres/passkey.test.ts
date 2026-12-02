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
import { readPasskeyConfig } from "../../src/infra/security/passkey";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { digestToken } from "../../src/modules/identity/application/service";
import { authenticator } from "./passkey-fixture";

const origin = "https://identity.example.test",
  config = { origin, rpId: "identity.example.test" };
const password = "Passkey test password";
const denied = (p: Promise<unknown>) => assert.rejects(p, IdentityFailure);
test("Passkey deployment configuration fails closed", () => {
  assert.deepEqual(
    readPasskeyConfig({
      IDENTITY_ORIGIN: origin,
      IDENTITY_PASSKEY_RP_ID: config.rpId,
    }),
    config,
  );
  for (const [o, r] of [
    [origin + "/", config.rpId],
    [origin, "evil.test"],
    ["http://identity.example.test", config.rpId],
    [origin, "test"],
    [origin, "https://identity.example.test"],
  ])
    assert.throws(() =>
      readPasskeyConfig({
        IDENTITY_ORIGIN: o,
        IDENTITY_PASSKEY_RP_ID: r,
        NODE_ENV: "production",
      }),
    );
});
test(
  "PostgreSQL Passkey cryptographic ceremonies",
  { timeout: 120000 },
  async (t) => {
    const root = createPostgresPool(readPostgresConfig(process.env, "test")),
      admin = await root.connect();
    const name = `passkey_${randomUUID().replaceAll("-", "")}`;
    let pool: Pool | undefined;
    try {
      await admin.query(`CREATE SCHEMA ${quoteSchema(name)}`);
      await migrateConnection(admin, name);
      await admin.query(`SET search_path TO ${quoteSchema(name)}`);
      // Built through the production factory: pg-pool stores `password` as a
      // non-enumerable option, so spreading a pool's options would drop it.
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      const store = new PostgresIdentityStore(pool),
        keys = { active: "test", keys: { test: randomBytes(32) } };
      const credentials = new PostgresCredentials(pool, store, {
        keys,
        origin,
      });
      const pk = new PostgresPasskey(pool, store, keys, credentials, config),
        mfa = new PostgresMfa(pool, store, keys, credentials);
      const hash = await hashPlainPassword(password);
      async function account() {
        const email = `${randomUUID()}@example.test`;
        const id = (
          await admin.query(
            "INSERT INTO users(email,password_hash,credential_scheme,status,email_verified_at,verification_source) VALUES($1,$2,'argon2id','active',clock_timestamp(),'email') RETURNING id",
            [email, hash],
          )
        ).rows[0].id;
        const login = () => credentials.login(email, password, randomUUID());
        return { id, login, session: await login(), device: authenticator() };
      }
      async function bound() {
        const a = await account();
        const c = await pk.begin(a.session.token, "authenticate", randomUUID());
        const result = await pk.complete(
          a.session.token,
          c.challenge,
          "setup",
          { response: a.device(c, a.id) },
          randomUUID(),
        );
        return { ...a, full: result.issued!, codes: result.recoveryCodes! };
      }
      const count = async (id: string) =>
        (
          await admin.query(
            "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND purpose='full'",
            [id],
          )
        ).rows[0].n;
      await t.test(
        "registration rejects wrong RP, Origin and missing UV before activation",
        async () => {
          for (const bad of [
            { origin: "https://evil.test" },
            { rp: "evil.test" },
            { uv: false },
          ]) {
            const a = await account(),
              c = await pk.begin(a.session.token, "authenticate", randomUUID());
            await denied(
              pk.complete(
                a.session.token,
                c.challenge,
                "setup",
                { response: a.device(c, a.id, bad) },
                randomUUID(),
              ),
            );
            assert.equal(await count(a.id), 0);
            assert.equal(
              (
                await admin.query(
                  "SELECT enabled FROM mfa_accounts WHERE user_id=$1",
                  [a.id],
                )
              ).rows[0].enabled,
              false,
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int n FROM passkey_credentials WHERE user_id=$1",
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
          }
        },
      );
      await t.test(
        "signed registration binds outer ID to attested credential ID",
        async () => {
          const a = await account(),
            c = await pk.begin(a.session.token, "authenticate", randomUUID());
          const response = a.device(c, a.id, { signedAttestation: true });
          const foreignId = randomBytes(32).toString("base64url");
          await denied(
            pk.complete(
              a.session.token,
              c.challenge,
              "setup",
              { response: { ...response, id: foreignId, rawId: foreignId } },
              randomUUID(),
            ),
          );
          assert.equal(await count(a.id), 0);
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM passkey_credentials WHERE user_id=$1",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
                [digestToken(c.challenge)],
              )
            ).rows[0].consumed_at,
            null,
          );
          assert.ok(
            (
              await pk.complete(
                a.session.token,
                c.challenge,
                "setup",
                { response },
                randomUUID(),
              )
            ).issued,
          );
        },
      );
      await t.test(
        "verified registration, password then owned signed UV assertion, zero counters and replay race",
        async () => {
          const a = await bound();
          assert.equal(a.codes.length, 10);
          assert.equal(await count(a.id), 1);
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_credentials WHERE user_id=$1",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          const login = await a.login(),
            c = await pk.begin(login.token, "authenticate", randomUUID());
          const results = await Promise.allSettled(
            [0, 1].map(() =>
              pk.complete(
                login.token,
                c.challenge,
                "login",
                { response: a.device(c, a.id, { counter: 0 }) },
                randomUUID(),
              ),
            ),
          );
          assert.equal(
            results.filter((r) => r.status === "fulfilled").length,
            1,
          );
          assert.equal(await count(a.id), 2);
          await denied(
            mfa.begin((await a.login()).token, "authenticate", randomUUID()),
          );
          await denied(
            pk.complete(
              login.token,
              c.challenge,
              "login",
              { response: a.device(c, a.id) },
              randomUUID(),
            ),
          );
        },
      );
      await t.test(
        "wrong RP, Origin, UV, signature, userHandle, foreign and malformed credential rejected without consumption",
        async () => {
          for (const bad of [
            { origin: "https://evil.test" },
            { rp: "evil.test" },
            { uv: false },
            { signature: false },
            { handle: Buffer.from(randomUUID()).toString("base64url") },
          ]) {
            const a = await bound(),
              login = await a.login(),
              c = await pk.begin(login.token, "authenticate", randomUUID());
            await denied(
              pk.complete(
                login.token,
                c.challenge,
                "login",
                { response: a.device(c, a.id, bad) },
                randomUUID(),
              ),
            );
            assert.equal(await count(a.id), 1);
            assert.equal(
              (
                await admin.query(
                  "SELECT counter FROM passkey_credentials WHERE user_id=$1",
                  [a.id],
                )
              ).rows[0].counter,
              "0",
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
                  [digestToken(c.challenge)],
                )
              ).rows[0].consumed_at,
              null,
            );
          }
          const a = await bound(),
            login = await a.login(),
            c = await pk.begin(login.token, "authenticate", randomUUID());
          for (const response of [
            {},
            null,
            authenticator()(c, a.id),
            { ...a.device(c, a.id), rawId: "bad" },
          ])
            await denied(
              pk.complete(
                login.token,
                c.challenge,
                "login",
                { response },
                randomUUID(),
              ),
            );
          await pk.complete(
            login.token,
            c.challenge,
            "login",
            { response: a.device(c, a.id, { counter: 4 }) },
            randomUUID(),
          );
          const again = await a.login(),
            d = await pk.begin(again.token, "authenticate", randomUUID());
          await denied(
            pk.complete(
              again.token,
              d.challenge,
              "login",
              { response: a.device(d, a.id, { counter: 3 }) },
              randomUUID(),
            ),
          );
        },
      );
      await t.test(
        "backup flags and password reset preserve verified Passkey state",
        async () => {
          const a = await account(),
            setup = await pk.begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            );
          await pk.complete(
            a.session.token,
            setup.challenge,
            "setup",
            { response: a.device(setup, a.id, { flags: 77 }) },
            randomUUID(),
          );
          const login = await a.login(),
            c = await pk.begin(login.token, "authenticate", randomUUID());
          await pk.complete(
            login.token,
            c.challenge,
            "login",
            { response: a.device(c, a.id, { flags: 29 }) },
            randomUUID(),
          );
          const before = (
            await admin.query(
              "SELECT * FROM passkey_credentials WHERE user_id=$1",
              [a.id],
            )
          ).rows[0];
          assert.equal(before.backup_eligible, true);
          assert.equal(before.backed_up, true);
          await credentials.requestMail(
            (await admin.query("SELECT email FROM users WHERE id=$1", [a.id]))
              .rows[0].email,
            "reset_password",
            randomUUID(),
          );
          const mail = (
            await admin.query(
              "SELECT m.* FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id WHERE t.user_id=$1",
              [a.id],
            )
          ).rows[0];
          const { decryptMail, mailAAD } =
            await import("../../src/infra/mail/crypto");
          const payload = decryptMail(
            keys,
            mail.key_id,
            mailAAD(mail.id, mail.token_id),
            mail.ciphertext,
          ) as { text: string };
          await credentials.resetPassword(
            /#token=([A-Za-z0-9_-]{43})/.exec(payload.text)![1],
            password,
            randomUUID(),
          );
          assert.deepEqual(
            (
              await admin.query(
                "SELECT * FROM passkey_credentials WHERE user_id=$1",
                [a.id],
              )
            ).rows[0],
            before,
          );
          const next = await a.login();
          await denied(mfa.begin(next.token, "authenticate", randomUUID()));
          assert.equal(
            (await pk.begin(next.token, "authenticate", randomUUID())).action,
            "login",
          );
        },
      );
      await t.test(
        "challenge session/user/purpose/version/expiry and configuration binding",
        async () => {
          for (const kind of [
            "session",
            "user",
            "purpose",
            "version",
            "expiry",
            "config",
          ]) {
            const a = await bound(),
              login = await a.login(),
              c = await pk.begin(login.token, "authenticate", randomUUID());
            let token = login.token;
            if (kind === "session") token = (await a.login()).token;
            if (kind === "user") token = (await account()).session.token;
            if (kind === "purpose")
              await admin.query(
                "UPDATE mfa_challenges SET purpose='reset' WHERE token_digest=$1",
                [digestToken(c.challenge)],
              );
            if (kind === "version")
              await admin.query(
                "UPDATE users SET auth_version=auth_version+1 WHERE id=$1",
                [a.id],
              );
            if (kind === "expiry")
              await admin.query(
                "UPDATE mfa_challenges SET created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1",
                [digestToken(c.challenge)],
              );
            const service =
              kind === "config"
                ? new PostgresPasskey(pool!, store, keys, credentials, {
                    ...config,
                    rpId: "example.test",
                  })
                : pk;
            await denied(
              service.complete(
                token,
                c.challenge,
                "login",
                { response: a.device(c, a.id) },
                randomUUID(),
              ),
            );
            assert.equal(await count(a.id), 1);
          }
        },
      );
      await t.test(
        "competing TOTP/Passkey first enrollments cannot both commit",
        async () => {
          for (const winner of ["totp", "passkey"]) {
            const a = await account(),
              other = await a.login();
            const first = await (winner === "totp" ? pk : mfa).begin(
              a.session.token,
              "authenticate",
              randomUUID(),
            );
            const second = await (winner === "totp" ? mfa : pk).begin(
              other.token,
              "authenticate",
              randomUUID(),
            );
            const totp = winner === "totp" ? second : first,
              passkey = winner === "totp" ? first : second;
            const code = await generate({
              secret: new URL(totp.uri!).searchParams.get("secret")!,
              algorithm: "sha1",
              digits: 6,
              period: 30,
            });
            const results = await Promise.allSettled([
              mfa.complete(
                winner === "totp" ? other.token : a.session.token,
                totp.challenge,
                "setup",
                { code },
                randomUUID(),
              ),
              pk.complete(
                winner === "totp" ? a.session.token : other.token,
                passkey.challenge,
                "setup",
                { response: a.device(passkey, a.id) },
                randomUUID(),
              ),
            ]);
            assert.equal(
              results.filter((r) => r.status === "fulfilled").length,
              1,
            );
            assert.equal(await count(a.id), 1);
            const next = await a.login();
            await denied(
              (winner === "totp" ? pk : mfa).begin(
                next.token,
                "authenticate",
                randomUUID(),
              ),
            );
          }
        },
      );
      await t.test(
        "Passkey-only last code recovery, expired and one-use management evidence, reset",
        async () => {
          const a = await bound();
          await admin.query(
            "UPDATE mfa_recovery_codes SET consumed_at=clock_timestamp() WHERE user_id=$1 AND code_digest<>$2",
            [
              a.id,
              (
                await admin.query(
                  "SELECT code_digest FROM mfa_recovery_codes WHERE user_id=$1 ORDER BY created_at,id",
                  [a.id],
                )
              ).rows[0].code_digest,
            ],
          );
          // Choose the retained digest by hashing the known codes, without assuming insertion order.
          const { recoveryDigest } =
            await import("../../src/infra/security/recovery");
          const accountId = (
            await admin.query("SELECT id FROM mfa_accounts WHERE user_id=$1", [
              a.id,
            ])
          ).rows[0].id;
          const last = (
            await admin.query(
              "SELECT code_digest FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NULL",
              [a.id],
            )
          ).rows[0].code_digest;
          const code = a.codes.find(
            (c) => recoveryDigest(a.id, accountId, c) === last,
          )!;
          const login = await a.login(),
            c = await mfa.begin(login.token, "recovery", randomUUID());
          const recovered = await mfa.complete(
            login.token,
            c.challenge,
            "recovery",
            { recoveryCode: code },
            randomUUID(),
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NULL",
                [a.id],
              )
            ).rows[0].n,
            0,
          );
          const regen = await mfa.begin(
            recovered.issued!.token,
            "regenerate",
            randomUUID(),
          );
          const fresh = await mfa.complete(
            recovered.issued!.token,
            regen.challenge,
            "regenerate",
            { password },
            randomUUID(),
          );
          assert.equal(fresh.recoveryCodes!.length, 10);
          const used = await mfa.begin(
            recovered.issued!.token,
            "reset",
            randomUUID(),
          );
          await denied(
            mfa.complete(
              recovered.issued!.token,
              used.challenge,
              "reset",
              { password },
              randomUUID(),
            ),
          );
          await admin.query(
            "UPDATE sessions SET recovery_verified_at=clock_timestamp()-interval '11 minutes' WHERE id=$1",
            [recovered.issued!.session.id],
          );
          await denied(
            mfa.complete(
              recovered.issued!.token,
              used.challenge,
              "reset",
              { password },
              randomUUID(),
            ),
          );
          await mfa.complete(
            recovered.issued!.token,
            used.challenge,
            "reset",
            { password, recoveryCode: fresh.recoveryCodes![0] },
            randomUUID(),
          );
          for (const table of [
            "mfa_accounts",
            "passkey_credentials",
            "mfa_challenges",
            "mfa_recovery_codes",
          ])
            assert.equal(
              (
                await admin.query(
                  `SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
          assert.equal(await store.currentSession(a.full.token), null);
        },
      );
      await t.test(
        "password plus Passkey management regenerates codes and resets, audit failure rolls back",
        async () => {
          const a = await bound(),
            c = await pk.begin(a.full.token, "regenerate", randomUUID());
          await denied(
            pk.complete(
              a.full.token,
              c.challenge,
              "regenerate",
              { password: "wrong", response: a.device(c, a.id) },
              randomUUID(),
            ),
          );
          const result = await pk.complete(
            a.full.token,
            c.challenge,
            "regenerate",
            { password, response: a.device(c, a.id) },
            randomUUID(),
          );
          assert.equal(result.recoveryCodes!.length, 10);
          const reset = await pk.begin(a.full.token, "reset", randomUUID());
          await admin.query(
            "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_pk CHECK(action<>'mfa_reset') NOT VALID",
          );
          try {
            await assert.rejects(
              pk.complete(
                a.full.token,
                reset.challenge,
                "reset",
                { password, response: a.device(reset, a.id, { counter: 2 }) },
                randomUUID(),
              ),
            );
          } finally {
            await admin.query(
              "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_pk",
            );
          }
          assert.equal(
            (
              await admin.query(
                "SELECT counter FROM passkey_credentials WHERE user_id=$1",
                [a.id],
              )
            ).rows[0].counter,
            "1",
          );
          assert.ok(await store.currentSession(a.full.token));
          await pk.complete(
            a.full.token,
            reset.challenge,
            "reset",
            { password, response: a.device(reset, a.id, { counter: 2 }) },
            randomUUID(),
          );
          assert.equal(await store.currentSession(a.full.token), null);
        },
      );
      await t.test(
        "final session-write deadline and authority faults roll back registration and recovery codes",
        async () => {
          for (const fault of ["deadline", "authority"]) {
            const a = await account(),
              c = await pk.begin(a.session.token, "authenticate", randomUUID());
            await admin.query(
              `CREATE FUNCTION injected_pk_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.purpose='full' THEN ${fault === "deadline" ? "UPDATE mfa_challenges SET created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE user_id=NEW.user_id;" : "UPDATE users SET auth_version=auth_version+1 WHERE id=NEW.user_id;"} END IF; RETURN NEW; END $$`,
            );
            await admin.query(
              "CREATE TRIGGER injected_pk_final AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION injected_pk_final()",
            );
            try {
              await denied(
                pk.complete(
                  a.session.token,
                  c.challenge,
                  "setup",
                  { response: a.device(c, a.id) },
                  randomUUID(),
                ),
              );
            } finally {
              await admin.query("DROP TRIGGER injected_pk_final ON sessions");
              await admin.query("DROP FUNCTION injected_pk_final()");
            }
            assert.equal(await count(a.id), 0);
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int n FROM passkey_credentials WHERE user_id=$1",
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1",
                  [a.id],
                )
              ).rows[0].n,
              0,
            );
          }
        },
      );
    } finally {
      await pool?.end();
      await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
