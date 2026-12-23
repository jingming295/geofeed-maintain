import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";
import { digestToken } from "../../src/modules/identity/application/service";
import {
  identityHandlers,
  sessionCookie,
} from "../../src/server/identity/http";

const config = readPostgresConfig(process.env, "test");
// Test-only verifier. Production has no cryptographic adapter yet and denies issuance.
const fixture: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now;
    assert.ok(context.userId && context.authVersion > 0);
    if (context.purpose === "full") assert.ok(context.sessionId);
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};
const denied = (promise: Promise<unknown>, code = "forbidden") =>
  assert.rejects(
    promise,
    (e: unknown) => e instanceof IdentityFailure && e.code === code,
  );
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("PostgreSQL identity sessions", { timeout: 90000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const name = `identity_run_${randomUUID().replaceAll("-", "")}`;
  const schema = quoteSchema(name);
  let pool: Pool | undefined;
  let created = false;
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
    await admin.query(`SET search_path TO ${schema}`);
    await t.test(
      "foundation-only migration upgrades twice without losing catalog data",
      async () => {
        const first = await readFile("drizzle/0000_skinny_warlock.sql", "utf8");
        for (const statement of first.split("--> statement-breakpoint"))
          await admin.query(statement.replaceAll('"public".', `${schema}.`));
        const journal = JSON.parse(
          await readFile("drizzle/meta/_journal.json", "utf8"),
        );
        await admin.query(
          "CREATE TABLE __drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE)",
        );
        await admin.query(
          "INSERT INTO __drizzle_migrations(hash,created_at) VALUES($1,$2)",
          [
            createHash("sha256").update(first).digest("hex"),
            journal.entries[0].when,
          ],
        );
        const owner = (
          await admin.query(
            "INSERT INTO users(email,password_hash,credential_scheme) VALUES('upgrade@example.test','fixture','argon2id') RETURNING id",
          )
        ).rows[0].id;
        await admin.query(
          "INSERT INTO user_asns(user_id,as_number) VALUES($1,64555)",
          [owner],
        );
        await migrateConnection(admin, name);
        await migrateConnection(admin, name);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM user_asns WHERE user_id=$1",
              [owner],
            )
          ).rows[0].n,
          1,
        );
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM __drizzle_migrations",
            )
          ).rows[0].n,
          journal.entries.length,
        );
      },
    );
    // Built through the production factory: pg-pool stores `password` as a
    // non-enumerable option, so spreading a pool's options would drop it.
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));
    const store = new PostgresIdentityStore(pool);
    async function user(role = "user", verified = true, source = "email") {
      return (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
        VALUES ($1,'test-only','argon2id',$2,$3,$4,$5) RETURNING id`,
          [
            `${randomUUID()}@example.test`,
            verified ? "active" : "pending",
            role,
            verified ? new Date() : null,
            verified ? source : null,
          ],
        )
      ).rows[0].id as string;
    }
    async function full(id: string) {
      const limited = await store.issueSession(
        id,
        "password_verified",
        fixture,
      );
      return store.rotateSession(limited.token, "full", fixture);
    }
    const a = await user(),
      b = await user(),
      boss = await user("platform_admin");
    const aa = await full(a),
      bb = await full(b),
      ba = await full(boss);
    const count = async () =>
      Number(
        (await admin.query("SELECT count(*) AS n FROM sessions")).rows[0].n,
      );

    await t.test(
      "opaque token digest, default deny and no direct full issuance",
      async () => {
        const n = await count();
        await denied(store.issueSession(a, "password_verified"), "unavailable");
        await denied(store.issueSession(a, "full", fixture));
        assert.equal(await count(), n);
        const row = (
          await admin.query("SELECT * FROM sessions WHERE id = $1", [
            aa.session.id,
          ])
        ).rows[0];
        assert.equal(row.token_digest, digestToken(aa.token));
        assert.ok(!JSON.stringify(row).includes(aa.token));
        assert.equal(aa.token.length, 43);
        for (const token of ["", "invalid", "x".repeat(43), aa.token + "="])
          assert.equal(await store.currentSession(token), null);
        assert.equal(
          (await store.currentSession(aa.token))?.session.id,
          aa.session.id,
        );
      },
    );
    await t.test(
      "purpose gates apply equally to normal, migrated and admin accounts",
      async () => {
        const pending = await user("user", false);
        const p = await store.issueSession(pending, "email_pending", fixture);
        await store.requireCapability(p.token, "email_verification");
        await denied(store.requireCapability(p.token, "mfa_challenge"));
        await denied(store.requireCapability(p.token, "private_read"));
        await denied(store.issueSession(pending, "password_verified", fixture));
        for (const id of [a, boss, await user("user", true, "migration")]) {
          const limited = await store.issueSession(
            id,
            "password_verified",
            fixture,
          );
          await store.requireCapability(limited.token, "mfa_challenge");
          for (const capability of [
            "private_read",
            "private_write",
            "admin",
          ] as const)
            await denied(store.requireCapability(limited.token, capability));
        }
      },
    );
    await t.test(
      "rotation consumes once, rolls back failed evidence, and rejects replay",
      async () => {
        const limited = await store.issueSession(
          a,
          "password_verified",
          fixture,
        );
        await denied(
          store.rotateSession(limited.token, "full", {
            async verify() {
              return {};
            },
          }),
        );
        assert.ok(await store.currentSession(limited.token));
        const results = await Promise.allSettled([
          store.rotateSession(limited.token, "full", fixture),
          store.rotateSession(limited.token, "full", fixture),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal(await store.currentSession(limited.token), null);
        await denied(
          store.rotateSession(limited.token, "full", fixture),
          "unauthenticated",
        );
      },
    );
    await t.test(
      "owner isolation and explicit current administrator authority",
      async () => {
        await denied(
          store.authorizedRead(
            aa.token,
            { targetUserId: b },
            async () => "secret",
          ),
        );
        await denied(
          store.authorizedWrite(
            aa.token,
            { targetUserId: b, administrative: true },
            async () => {},
          ),
        );
        await denied(
          store.authorizedRead(ba.token, { targetUserId: b }, async () => {}),
        );
        assert.equal(
          await store.authorizedRead(
            bb.token,
            {},
            async (_tx, actor) => actor.target.id,
          ),
          b,
        );
        await store.authorizedWrite(
          ba.token,
          { targetUserId: b, administrative: true },
          async (tx, actor) => {
            await tx.query(
              "INSERT INTO user_asns (user_id, as_number) VALUES ($1,64500)",
              [actor.target.id],
            );
          },
        );
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM identity_audit_events WHERE action='admin_write'",
            )
          ).rows[0].n,
          1,
        );
        await admin.query("UPDATE users SET role='user' WHERE id=$1", [boss]);
        await denied(
          store.authorizedRead(
            ba.token,
            { targetUserId: b, administrative: true },
            async () => {},
          ),
        );
        await admin.query(
          "UPDATE users SET role='platform_admin' WHERE id=$1",
          [boss],
        );
      },
    );
    await t.test(
      "live version/status/deletion/email checks reject stale identity",
      async () => {
        for (const statement of [
          "auth_version = auth_version + 1",
          "status = 'disabled'",
          "deleted_at = clock_timestamp()",
          "email_verified_at = NULL, verification_source = NULL",
        ]) {
          const id = await user();
          const token = await full(id);
          await admin.query(`UPDATE users SET ${statement} WHERE id=$1`, [id]);
          await assert.rejects(
            store.authorizedRead(token.token, {}, async () => "private"),
            IdentityFailure,
          );
          assert.equal(await store.currentSession(token.token), null);
        }
      },
    );
    await t.test(
      "logout revokes only current; account revocation bumps version, audits and never revives",
      async () => {
        const id = await user();
        const one = await full(id),
          two = await full(id);
        assert.equal(await store.revokeCurrentSession(one.token), true);
        assert.equal(await store.currentSession(one.token), null);
        assert.ok(await store.currentSession(two.token));
        await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
          id,
        ]);
        assert.equal(await store.revokeCurrentSession(two.token), true);
        assert.equal(await store.currentSession(two.token), null);
        await admin.query("UPDATE users SET status='active' WHERE id=$1", [id]);
        const replacement = await full(id);
        assert.ok(await store.currentSession(replacement.token));
        await store.changeAccountSecurity(ba.token, id, "disable");
        assert.equal(await store.currentSession(two.token), null);
        await admin.query("UPDATE users SET status='active' WHERE id=$1", [id]);
        assert.equal(await store.currentSession(two.token), null);
        assert.equal(
          (
            await admin.query("SELECT auth_version FROM users WHERE id=$1", [
              id,
            ])
          ).rows[0].auth_version,
          2,
        );
        const next = await full(id);
        await store.changeAccountSecurity(next.token, id, "revoke_all");
        assert.equal(await store.currentSession(next.token), null);
        const again = await full(id);
        await store.changeAccountSecurity(ba.token, id, "soft_delete");
        assert.equal(await store.currentSession(again.token), null);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1",
              [id],
            )
          ).rows[0].n,
          3,
        );
        await denied(store.changeAccountSecurity(aa.token, b, "disable"));
      },
    );
    await t.test(
      "security audit failure rolls back account and session changes",
      async () => {
        const id = await user(),
          session = await full(id);
        await admin.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT test_audit_failure CHECK (action <> 'revoke_all') NOT VALID",
        );
        try {
          await assert.rejects(
            store.changeAccountSecurity(session.token, id, "revoke_all"),
          );
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_audit_failure",
          );
        }
        assert.ok(await store.currentSession(session.token));
        assert.equal(
          (
            await admin.query("SELECT auth_version FROM users WHERE id=$1", [
              id,
            ])
          ).rows[0].auth_version,
          1,
        );
      },
    );
    await t.test(
      "expiry during callback rolls business write back using database clock",
      async () => {
        const id = await user();
        const session = await full(id);
        await admin.query(
          "UPDATE sessions SET expires_at=clock_timestamp()+interval '200 milliseconds' WHERE id=$1",
          [session.session.id],
        );
        await denied(
          store.authorizedWrite(session.token, {}, async (tx) => {
            await tx.query(
              "INSERT INTO user_asns (user_id,as_number) VALUES ($1,64501)",
              [id],
            );
            await tx.query("SELECT pg_sleep(0.3)");
          }),
          "unauthenticated",
        );
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM user_asns WHERE user_id=$1",
              [id],
            )
          ).rows[0].n,
          0,
        );
      },
    );
    await t.test(
      "write holding user lock serializes before revocation",
      async () => {
        const id = await user(),
          session = await full(id);
        const entered = barrier(),
          release = barrier();
        const write = store.authorizedWrite(session.token, {}, async (tx) => {
          entered.resolve();
          await release.promise;
          await tx.query(
            "INSERT INTO user_asns(user_id,as_number) VALUES($1,64502)",
            [id],
          );
        });
        await entered.promise;
        const revoke = store.changeAccountSecurity(ba.token, id, "disable");
        release.resolve();
        await Promise.all([write, revoke]);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM user_asns WHERE user_id=$1",
              [id],
            )
          ).rows[0].n,
          1,
        );
        await denied(
          store.authorizedWrite(session.token, {}, async () => {}),
          "unauthenticated",
        );
      },
    );
    await t.test(
      "revocation holding user lock prevents queued old-session write",
      async () => {
        const id = await user(),
          session = await full(id);
        // Same account security transition under an independently held PG lock.
        await admin.query("BEGIN");
        await admin.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [id]);
        const write = store.authorizedWrite(session.token, {}, async (tx) => {
          await tx.query(
            "INSERT INTO user_asns(user_id,as_number) VALUES($1,64503)",
            [id],
          );
        });
        const rejected = denied(write, "unauthenticated");
        await admin.query(
          "UPDATE users SET auth_version=auth_version+1,status='disabled' WHERE id=$1",
          [id],
        );
        await admin.query("COMMIT");
        await rejected;
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int n FROM user_asns WHERE user_id=$1",
              [id],
            )
          ).rows[0].n,
          0,
        );
      },
    );
    await t.test(
      "HTTP adapter uses opaque cookie, exact Origin and no-store; DB failure is sanitized",
      async () => {
        const id = await user(),
          session = await full(id);
        const handlers = identityHandlers(() => ({
          store,
          origin: "https://identity.example",
          secure: true,
        }));
        const request = (origin?: string, token = session.token) =>
          new Request("https://identity.example/api/identity/logout", {
            method: "POST",
            headers: {
              cookie: `geofeed_pg_session=${token}`,
              ...(origin ? { origin } : {}),
            },
            body: JSON.stringify({ userId: b, mfaVerified: true }),
          });
        const state = await handlers.session(request());
        assert.equal(state.status, 200);
        assert.equal(state.headers.get("cache-control"), "no-store");
        const payload = await state.text();
        assert.ok(!payload.includes(session.token));
        assert.ok(!payload.includes("password"));
        // What Delete reads to know whose session the browser holds
        // (two-step-proof.ts): the account, and that the sign-in is complete.
        const { data } = JSON.parse(payload);
        assert.equal(data.userId, id);
        assert.equal(data.purpose, "full");
        const limited = await store.issueSession(
          id,
          "password_verified",
          fixture,
        );
        const half = await handlers.session(request(undefined, limited.token));
        assert.equal((await half.json()).data.purpose, "password_verified");
        for (const origin of [
          undefined,
          "null",
          "https://identity.example.evil",
          "http://identity.example",
        ])
          assert.equal((await handlers.logout(request(origin))).status, 403);
        assert.ok(await store.currentSession(session.token));
        const response = await handlers.logout(
          request("https://identity.example"),
        );
        assert.equal(response.status, 200);
        assert.match(
          response.headers.get("set-cookie")!,
          /HttpOnly; SameSite=Lax; Secure/,
        );
        assert.equal((await handlers.session(request())).status, 401);
        assert.equal(
          (await handlers.session(request(undefined, "bad"))).status,
          401,
        );
        const unavailable = identityHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        const failure = await unavailable.session(request());
        assert.equal(failure.status, 503);
        assert.ok(!(await failure.text()).includes("secret"));
        assert.match(
          sessionCookie(aa.token, aa.session.expiresAt, true),
          /Secure$/,
        );
      },
    );
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    admin.release();
    await root.end();
  }
});
