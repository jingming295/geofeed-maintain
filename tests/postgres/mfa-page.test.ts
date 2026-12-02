import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { mfaPageTarget } from "../../src/server/identity/mfa-page";
import { fixture, testSchema } from "./catalog-fixture";

/*
 * Epic 9 retrospective (F13): where `/identity/mfa` sends its visitor. Only a
 * full session goes to the account page; a sign-in at its two-step step must
 * get the screen, or an account with a second factor could never finish
 * signing in. Anything unreadable gets the screen too.
 */

const config = readPostgresConfig(process.env, "test");

test("/identity/mfa redirect decision", { timeout: 60_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "mfa_page_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));
    const store = new PostgresIdentityStore(pool);

    const userId = (
      await admin.query(
        `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
         VALUES ($1,'x','argon2id','active',clock_timestamp(),'email') RETURNING id`,
        [`${randomUUID()}@example.test`],
      )
    ).rows[0].id as string;
    const restricted = async () =>
      (await store.issueSession(userId, "password_verified", fixture)).token;
    const full = async () =>
      (await store.rotateSession(await restricted(), "full", fixture)).token;

    await t.test("a full session goes to the account page", async () => {
      assert.equal(await mfaPageTarget(store, await full()), "/account");
    });

    await t.test(
      "a restricted, revoked, unknown or empty token gets the screen",
      async () => {
        assert.equal(await mfaPageTarget(store, await restricted()), null);
        const revoked = await full();
        assert.equal(await store.revokeCurrentSession(revoked), true);
        assert.equal(await mfaPageTarget(store, revoked), null);
        assert.equal(
          await mfaPageTarget(store, randomBytes(32).toString("base64url")),
          null,
        );
        assert.equal(await mfaPageTarget(store, "not-a-session-token"), null);
        assert.equal(await mfaPageTarget(store, ""), null);
      },
    );

    await t.test("a store that throws gets the screen", async () => {
      const token = await full();
      const broken = {
        currentSession: async () => {
          throw new Error("postgres://secret@private-host");
        },
      };
      assert.equal(await mfaPageTarget(broken, token), null);
      // An empty token never reaches the store.
      let called = false;
      assert.equal(
        await mfaPageTarget(
          {
            currentSession: async () => {
              called = true;
              return null;
            },
          },
          "",
        ),
        null,
      );
      assert.equal(called, false);
    });
  } finally {
    await pool?.end();
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
