import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool, type PoolClient } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";
import { catalogHandlers, prefixHandlers } from "../../src/server/catalog/http";

const config = readPostgresConfig(process.env, "test");
const origin = "https://revocation.example";
const asnPath = "https://revocation.example/api/manage/asns";
const prefixPath = (asnId: string) =>
  `https://revocation.example/api/manage/asns/${asnId}/prefixes`;
// Test-only verifier, identical to the sibling suites: no production adapter is
// involved and no cryptographic material is created here.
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

// The catalog adapters hard-code their callbacks, so the two serialization
// orderings are coordinated through PostgreSQL's own lock table instead of
// in-transaction barriers: wait until some backend queues as an ungranted
// ShareLock waiter on the given transaction id, then report its pid. Pool
// guardrails (lock_timeout 10s) mean holders must be released promptly.
// txid_current() is an epoch-extended xid8 while pg_locks.transactionid holds
// the raw 32-bit xid, so every call site must mask the epoch off before
// comparing (txid_current() & 4294967295).
async function queuedWriter(client: PoolClient, xid: string): Promise<number> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const found = await client.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
       WHERE locktype = 'transactionid' AND mode = 'ShareLock'
         AND NOT granted AND transactionid::text = $1`,
      [xid],
    );
    if (found.rows.length > 0) return found.rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`No database writer queued on transaction ${xid}.`);
}

// A transaction owning row locks reports them as a granted ExclusiveLock on its
// own transaction id, so the queued writer's transaction id is readable from
// pg_locks without touching production code.
async function transactionIdOf(
  client: PoolClient,
  pid: number,
): Promise<string> {
  const held = await client.query<{ xid: string }>(
    `SELECT transactionid::text AS xid FROM pg_locks
     WHERE pid = $1 AND locktype = 'transactionid'
       AND mode = 'ExclusiveLock' AND granted`,
    [pid],
  );
  assert.equal(held.rows.length, 1);
  return held.rows[0].xid;
}

test(
  "PostgreSQL revocation enforcement at the business-write level",
  { timeout: 90_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const name = `revocation_run_${randomUUID().replaceAll("-", "")}`;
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
      await migrateConnection(admin, name);
      // Built through the production factory: pg-pool stores `password` as a
      // non-enumerable option, so spreading a pool's options would silently
      // drop it and fall back to PGPASSWORD/.pgpass.
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const asns = new PostgresUserAsns(store);
      const prefixes = new PostgresPrefixes(store);
      const asnHandlers = catalogHandlers(() => ({ asns, origin }));
      const prefixApi = prefixHandlers(() => ({ prefixes, origin }));

      async function user(role = "user"): Promise<string> {
        return (
          await admin.query(
            `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
           VALUES ($1,'test-only','argon2id','active',$2,$3,'email') RETURNING id`,
            [`${randomUUID()}@example.test`, role, new Date()],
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
      async function asn(userId: string, asNumber: number): Promise<string> {
        return (
          await admin.query(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id",
            [userId, asNumber],
          )
        ).rows[0].id as string;
      }
      const asnCount = async (userId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM user_asns WHERE user_id=$1",
              [userId],
            )
          ).rows[0].n,
        );
      // Prefixes only come from the registry, so the rows are seeded directly.
      // Annotating one is the write the prefix surface has left, and the country
      // it holds afterwards shows whether a write landed.
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States'), ('CA','Canada') ON CONFLICT (code) DO NOTHING",
      );
      const seedPrefix = async (userId: string, asnId: string) =>
        (
          await admin.query(
            "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1,$2,'192.0.2.0/24') RETURNING id",
            [userId, asnId],
          )
        ).rows[0].id as string;
      const countryOf = async (prefixId: string) =>
        (
          await admin.query("SELECT country_code FROM prefixes WHERE id=$1", [
            prefixId,
          ])
        ).rows[0].country_code as string | null;
      const authVersion = async (id: string) =>
        (
          await admin.query("SELECT auth_version AS v FROM users WHERE id=$1", [
            id,
          ])
        ).rows[0].v;
      const auditsFor = async (id: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM identity_audit_events WHERE target_user_id=$1",
              [id],
            )
          ).rows[0].n,
        );

      const get = (token: string, url: string) =>
        new Request(url, {
          headers: { cookie: `geofeed_pg_session=${token}` },
        });
      const post = (url: string, body: string, token: string) =>
        new Request(url, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: `geofeed_pg_session=${token}`,
          },
          body,
        });
      const addAsn = (token: string, asNumber: number) =>
        asnHandlers.add(post(asnPath, JSON.stringify({ asNumber }), token));
      const annotate = (
        token: string,
        asnId: string,
        prefixId: string,
        countryCode = "US",
      ) =>
        prefixApi.setLocation(
          new Request(`${prefixPath(asnId)}/${prefixId}/location`, {
            method: "PUT",
            headers: {
              origin,
              "content-type": "application/json",
              cookie: `geofeed_pg_session=${token}`,
            },
            body: JSON.stringify({ countryCode }),
          }),
          asnId,
          prefixId,
        );
      const listAsns = (token: string) => asnHandlers.list(get(token, asnPath));
      const listPrefixes = (token: string, asnId: string) =>
        prefixApi.list(get(token, prefixPath(asnId)), asnId);
      // Every denial is asserted at the handler level: 401, no-store and no
      // leaked detail, so a business row can never have been created.
      const unauthenticated = async (response: Response) => {
        assert.equal(response.status, 401);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal((await response.json()).code, "unauthenticated");
      };

      const boss = await user("platform_admin");
      const bossSession = await full(boss);

      await t.test(
        "admin disable stops both catalog surfaces at the next private access",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64540);
          const seeded = await seedPrefix(id, target);
          // The same sessions could read and write before the action landed.
          assert.equal((await addAsn(session.token, 64541)).status, 201);
          assert.equal(
            (await annotate(session.token, target, seeded)).status,
            200,
          );

          await store.changeAccountSecurity(bossSession.token, id, "disable");
          assert.equal(await authVersion(id), 2);

          await unauthenticated(await listAsns(session.token));
          await unauthenticated(await listPrefixes(session.token, target));
          await unauthenticated(await addAsn(session.token, 64542));
          await unauthenticated(
            await annotate(session.token, target, seeded, "CA"),
          );
          assert.equal(await asnCount(id), 2);
          assert.equal(await countryOf(seeded), "US");
        },
      );

      await t.test(
        "admin soft_delete stops both catalog surfaces the same way",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64543);
          const seeded = await seedPrefix(id, target);
          assert.equal((await listAsns(session.token)).status, 200);
          assert.equal((await listPrefixes(session.token, target)).status, 200);

          await store.changeAccountSecurity(
            bossSession.token,
            id,
            "soft_delete",
          );
          assert.equal(await authVersion(id), 2);
          assert.ok(
            (
              await admin.query("SELECT deleted_at FROM users WHERE id=$1", [
                id,
              ])
            ).rows[0].deleted_at,
          );

          await unauthenticated(await listAsns(session.token));
          await unauthenticated(await listPrefixes(session.token, target));
          await unauthenticated(await addAsn(session.token, 64544));
          await unauthenticated(await annotate(session.token, target, seeded));
          assert.equal(await asnCount(id), 1);
          assert.equal(await countryOf(seeded), null);
        },
      );

      await t.test(
        "owner revoke_all kills every concurrent session of the account",
        async () => {
          const id = await user();
          const first = await full(id);
          const second = await full(id);
          const target = await asn(id, 64546);
          const seeded = await seedPrefix(id, target);

          await store.changeAccountSecurity(first.token, id, "revoke_all");
          assert.equal(await authVersion(id), 2);
          assert.equal(await store.currentSession(first.token), null);
          assert.equal(await store.currentSession(second.token), null);

          for (const token of [first.token, second.token]) {
            await unauthenticated(await listAsns(token));
            await unauthenticated(await listPrefixes(token, target));
            await unauthenticated(await addAsn(token, 64547));
            await unauthenticated(await annotate(token, target, seeded));
          }
          assert.equal(await asnCount(id), 1);
          assert.equal(await countryOf(seeded), null);
        },
      );

      await t.test(
        "a catalog write queued behind a committing revocation fails revalidation and rolls back",
        async () => {
          // ASN insert queued at locked() on the users row lock; the committing
          // revocation state is the pre-established direct-SQL pattern.
          const asnOwner = await user();
          const asnSession = await full(asnOwner);
          await admin.query("BEGIN");
          await admin.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
            asnOwner,
          ]);
          const holder = (
            await admin.query<{ xid: string }>(
              "SELECT (txid_current() & 4294967295)::text AS xid",
            )
          ).rows[0].xid;
          const queuedAsnWrite = addAsn(asnSession.token, 64550);
          await queuedWriter(admin, holder);
          await admin.query(
            "UPDATE users SET auth_version=auth_version+1,status='disabled' WHERE id=$1",
            [asnOwner],
          );
          await admin.query("COMMIT");
          await unauthenticated(await queuedAsnWrite);
          assert.equal(await asnCount(asnOwner), 0);

          // Prefix annotation queued the same way under a second account.
          const prefixOwner = await user();
          const prefixSession = await full(prefixOwner);
          const target = await asn(prefixOwner, 64551);
          const seeded = await seedPrefix(prefixOwner, target);
          await admin.query("BEGIN");
          await admin.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
            prefixOwner,
          ]);
          const second = (
            await admin.query<{ xid: string }>(
              "SELECT (txid_current() & 4294967295)::text AS xid",
            )
          ).rows[0].xid;
          const queuedPrefixWrite = annotate(
            prefixSession.token,
            target,
            seeded,
          );
          await queuedWriter(admin, second);
          await admin.query(
            "UPDATE users SET auth_version=auth_version+1,status='disabled' WHERE id=$1",
            [prefixOwner],
          );
          await admin.query("COMMIT");
          await unauthenticated(await queuedPrefixWrite);
          assert.equal(await countryOf(seeded), null);
        },
      );

      await t.test(
        "a write holding the users lock commits first; the queued revocation still lands",
        async () => {
          // Prefix write blocked inside its callback: the blocker holds the
          // target user_asns row FOR UPDATE against lockOwnAsn's FOR UPDATE.
          const prefixOwner = await user();
          const prefixSession = await full(prefixOwner);
          const prefixTarget = await asn(prefixOwner, 64552);
          const prefixRow = await seedPrefix(prefixOwner, prefixTarget);
          const blocker = await root.connect();
          try {
            await blocker.query(`SET search_path TO ${schema}`);
            await blocker.query("BEGIN");
            await blocker.query(
              "SELECT id FROM user_asns WHERE id=$1 FOR UPDATE",
              [prefixTarget],
            );
            const asnBlocker = (
              await blocker.query<{ xid: string }>(
                "SELECT (txid_current() & 4294967295)::text AS xid",
              )
            ).rows[0].xid;
            const prefixWrite = annotate(
              prefixSession.token,
              prefixTarget,
              prefixRow,
            );
            const writer = await transactionIdOf(
              admin,
              await queuedWriter(blocker, asnBlocker),
            );
            const prefixRevoke = store.changeAccountSecurity(
              bossSession.token,
              prefixOwner,
              "disable",
            );
            await queuedWriter(admin, writer);
            await blocker.query("ROLLBACK");

            assert.equal((await prefixWrite).status, 200);
            assert.equal(await countryOf(prefixRow), "US");
            await prefixRevoke;
            assert.equal(await authVersion(prefixOwner), 2);

            await unauthenticated(await listAsns(prefixSession.token));
            await unauthenticated(
              await listPrefixes(prefixSession.token, prefixTarget),
            );
            await unauthenticated(await addAsn(prefixSession.token, 64553));
            await unauthenticated(
              await annotate(
                prefixSession.token,
                prefixTarget,
                prefixRow,
                "CA",
              ),
            );
            assert.equal(await asnCount(prefixOwner), 1);
            assert.equal(await countryOf(prefixRow), "US");
          } finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            blocker.release();
          }

          // ASN write blocked inside its callback on the uncommitted unique
          // entry of a conflicting insert; the blocker rolls back, so the
          // write commits before the queued revocation.
          const asnOwner = await user();
          const asnSession = await full(asnOwner);
          const seeded = await asn(asnOwner, 64554);
          const seededRow = await seedPrefix(asnOwner, seeded);
          const uniqueBlocker = await root.connect();
          try {
            await uniqueBlocker.query(`SET search_path TO ${schema}`);
            await uniqueBlocker.query("BEGIN");
            await uniqueBlocker.query(
              "UPDATE user_asns SET as_number=64555 WHERE id=$1",
              [seeded],
            );
            const conflictHolder = (
              await uniqueBlocker.query<{ xid: string }>(
                "SELECT (txid_current() & 4294967295)::text AS xid",
              )
            ).rows[0].xid;
            const asnWrite = addAsn(asnSession.token, 64555);
            const asnWriter = await transactionIdOf(
              admin,
              await queuedWriter(uniqueBlocker, conflictHolder),
            );
            const asnRevoke = store.changeAccountSecurity(
              bossSession.token,
              asnOwner,
              "soft_delete",
            );
            await queuedWriter(admin, asnWriter);
            await uniqueBlocker.query("ROLLBACK");

            assert.equal((await asnWrite).status, 201);
            assert.equal(await asnCount(asnOwner), 2);
            await asnRevoke;

            await unauthenticated(await listAsns(asnSession.token));
            await unauthenticated(await addAsn(asnSession.token, 64556));
            await unauthenticated(await listPrefixes(asnSession.token, seeded));
            await unauthenticated(
              await annotate(asnSession.token, seeded, seededRow),
            );
            assert.equal(await asnCount(asnOwner), 2);
            assert.equal(await countryOf(seededRow), null);
          } finally {
            await uniqueBlocker.query("ROLLBACK").catch(() => undefined);
            uniqueBlocker.release();
          }
        },
      );

      await t.test(
        "an auth_version bump kills the cookie; a fresh password+MFA session writes again",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64557);
          const seeded = await seedPrefix(id, target);
          await admin.query(
            "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
            [id],
          );

          await unauthenticated(await listAsns(session.token));
          await unauthenticated(await listPrefixes(session.token, target));
          await unauthenticated(await addAsn(session.token, 64558));
          await unauthenticated(await annotate(session.token, target, seeded));
          assert.equal(await asnCount(id), 1);
          assert.equal(await countryOf(seeded), null);

          // Re-authentication goes through the same fixture path as every other
          // suite: a fresh password-verified session rotated to full.
          const fresh = await full(id);
          const added = await addAsn(fresh.token, 64559);
          assert.equal(added.status, 201);
          const newAsn = (await added.json()).data.asn.id;
          const newRow = await seedPrefix(id, newAsn);
          assert.equal(
            (await annotate(fresh.token, newAsn, newRow)).status,
            200,
          );
          assert.equal(await asnCount(id), 2);
          assert.equal(await countryOf(newRow), "US");

          // The fresh session also reads normally on both catalog surfaces.
          assert.equal((await listAsns(fresh.token)).status, 200);
          assert.equal((await listPrefixes(fresh.token, newAsn)).status, 200);

          // The old cookie stays dead after the successful re-login.
          await unauthenticated(await listAsns(session.token));
        },
      );

      await t.test(
        "non-admin sessions cannot trigger disable or soft_delete",
        async () => {
          const id = await user();
          const session = await full(id);
          await denied(
            store.changeAccountSecurity(session.token, id, "disable"),
          );
          await denied(
            store.changeAccountSecurity(session.token, id, "soft_delete"),
          );
          // Targeting another account does not help either.
          await denied(
            store.changeAccountSecurity(session.token, boss, "disable"),
          );

          assert.equal(await authVersion(id), 1);
          assert.equal(await authVersion(boss), 1);
          assert.ok(await store.currentSession(session.token));
          assert.equal((await listAsns(session.token)).status, 200);
          assert.equal(await auditsFor(id), 0);
          assert.equal(await auditsFor(boss), 0);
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
