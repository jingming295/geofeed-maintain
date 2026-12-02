import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { Pool } from "pg";
import { generate } from "otplib";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  migrateConnection,
  migrationsFolder,
  quoteSchema,
} from "../../src/infra/db/migrate";
import { createTotp } from "../../src/infra/security/totp";
import { createRecoveryCodes } from "../../src/infra/security/recovery";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresMfa } from "../../src/infra/db/identity-mfa";
import { hashPlainPassword } from "../../src/modules/identity/application/password";

test("upgrade preserves enabled/pending TOTP ciphertext, original recovery digests and set versions", async () => {
  const root = createPostgresPool(readPostgresConfig(process.env, "test")),
    admin = await root.connect();
  const name = `upgrade_${randomUUID().replaceAll("-", "")}`,
    schema = quoteSchema(name);
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema}`);
    await admin.query(
      "CREATE TABLE __drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint NOT NULL UNIQUE)",
    );
    const migrations = readMigrationFiles({ migrationsFolder });
    for (const migration of migrations.slice(0, 5)) {
      for (const statement of migration.sql)
        await admin.query(statement.replaceAll('"public".', `${schema}.`));
      await admin.query(
        "INSERT INTO __drizzle_migrations(hash,created_at) VALUES($1,$2)",
        [migration.hash, migration.folderMillis],
      );
    }
    const keys = { active: "test", keys: { test: randomBytes(32) } },
      password = "migration test password",
      hash = await hashPlainPassword(password);
    const fixtures = [];
    for (const enabled of [true, false]) {
      const id = randomUUID(),
        factor = randomUUID(),
        email = `${id}@example.test`,
        material = createTotp(keys, id, factor, email),
        codes = createRecoveryCodes(id, factor);
      await admin.query(
        "INSERT INTO users(id,email,password_hash,credential_scheme,status,email_verified_at,verification_source) VALUES($1,$2,$3,'argon2id','active',clock_timestamp(),'email')",
        [id, email, hash],
      );
      await admin.query(
        "INSERT INTO mfa_credentials(id,user_id,key_id,ciphertext,enabled,last_verified_time_step,recovery_set_version) VALUES($1,$2,$3,$4,$5,$6,7)",
        [
          factor,
          id,
          material.keyId,
          material.ciphertext,
          enabled,
          enabled ? 0 : null,
        ],
      );
      await admin.query(
        "INSERT INTO mfa_recovery_codes(user_id,credential_id,set_version,code_digest) SELECT $1,$2,7,unnest($3::text[])",
        [id, factor, codes.digests],
      );
      fixtures.push({ id, factor, email, material, codes, enabled });
    }
    await migrateConnection(admin, name);
    // Built through the production factory: pg-pool stores `password` as a
    // non-enumerable option, so spreading a pool's options would drop it.
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    const store = new PostgresIdentityStore(pool),
      credentials = new PostgresCredentials(pool, store, {
        keys,
        origin: "https://identity.example.test",
      }),
      mfa = new PostgresMfa(pool, store, keys, credentials);
    for (const a of fixtures) {
      const row = (
        await admin.query("SELECT * FROM mfa_accounts WHERE user_id=$1", [a.id])
      ).rows[0];
      assert.equal(row.id, a.factor);
      assert.equal(row.recovery_set_version, 7);
      assert.equal(row.enabled, a.enabled);
      assert.equal(
        (
          await admin.query(
            "SELECT ciphertext FROM mfa_credentials WHERE user_id=$1",
            [a.id],
          )
        ).rows[0].ciphertext,
        a.material.ciphertext,
      );
      assert.deepEqual(
        (
          await admin.query(
            "SELECT code_digest FROM mfa_recovery_codes WHERE user_id=$1 ORDER BY code_digest",
            [a.id],
          )
        ).rows.map((r) => r.code_digest),
        a.codes.digests.toSorted(),
      );
      const login = await credentials.login(a.email, password, randomUUID());
      const c = await mfa.begin(login.token, "authenticate", randomUUID());
      if (a.enabled) {
        assert.equal(c.action, "login");
        await mfa.complete(
          login.token,
          c.challenge,
          "login",
          {
            code: await generate({
              secret: new URL(a.material.uri).searchParams.get("secret")!,
              algorithm: "sha1",
              digits: 6,
              period: 30,
            }),
          },
          randomUUID(),
        );
        const second = await credentials.login(a.email, password, randomUUID()),
          r = await mfa.begin(second.token, "recovery", randomUUID());
        assert.ok(
          (
            await mfa.complete(
              second.token,
              r.challenge,
              "recovery",
              { recoveryCode: a.codes.codes[0] },
              randomUUID(),
            )
          ).issued,
        );
      } else {
        assert.equal(c.action, "setup");
        assert.notEqual(c.uri, a.material.uri);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM mfa_accounts WHERE id=$1",
              [a.factor],
            )
          ).rows[0].n,
          0,
        );
      }
    }
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    admin.release();
    await root.end();
  }
});
