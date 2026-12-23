import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresAccount } from "../../src/infra/db/account";
import {
  createRecoveryCodes,
  recoveryCodeCount,
} from "../../src/infra/security/recovery";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import {
  accountReadFailed,
  accountView,
  settleAccount,
} from "../../src/components/app/account-view";
import { fixture, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

/*
 * Story 9.1: the account page's one owner-scoped read, row by row against the
 * plan's I/O matrix. Each case seeds the MFA tables the way the MFA flows leave
 * them (SQL, as the administrator MFA reset suite does) and reads them back
 * through `PostgresAccount.summary` and the page's own words (`accountView`,
 * `settleAccount`), so what is asserted is what the page renders.
 */

test("PostgreSQL account summary", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "account_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const account = new PostgresAccount(store);

    // An active, verified account; the role and join instant are what the
    // Profile card shows.
    async function user(
      options: { role?: "user" | "platform_admin"; createdAt?: Date } = {},
    ) {
      const email = `${randomUUID()}@example.test`;
      const id = (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source,created_at)
           VALUES ($1,'test-only','argon2id','active',$2,$3,'email',$4) RETURNING id`,
          [
            email,
            options.role ?? "user",
            new Date(),
            options.createdAt ?? new Date(),
          ],
        )
      ).rows[0].id as string;
      return { id, email };
    }
    // The restricted step, then the step-up: a session that may read.
    async function full(id: string): Promise<string> {
      const limited = await store.issueSession(
        id,
        "password_verified",
        fixture,
      );
      return (await store.rotateSession(limited.token, "full", fixture)).token;
    }
    // The enabled MFA account that recovery codes and a passkey hang off.
    async function mfaAccount(userId: string, setVersion = 1) {
      return (
        await admin.query(
          "INSERT INTO mfa_accounts (user_id,enabled,recovery_set_version) VALUES ($1,true,$2) RETURNING id",
          [userId, setVersion],
        )
      ).rows[0].id as string;
    }
    async function passkey(userId: string, accountId: string) {
      await admin.query(
        `INSERT INTO passkey_credentials (id,user_id,account_id,public_key,counter,backup_eligible,backed_up)
         VALUES ($1,$2,$3,'account-test-public-key',0,true,false)`,
        [`account-passkey-${randomUUID()}`, userId, accountId],
      );
    }
    // An enabled authenticator: the TOTP setup completion leaves both rows on.
    async function authenticator(userId: string, accountId: string) {
      await admin.query(
        `INSERT INTO mfa_credentials (id,user_id,key_id,ciphertext,enabled,last_verified_time_step)
         VALUES ($1,$2,'k1','ciphertext-holder',true,7)`,
        [accountId, userId],
      );
    }
    // One whole recovery set of `setVersion`, `consumed` of it already used.
    async function codes(
      userId: string,
      accountId: string,
      setVersion: number,
      consumed: number,
    ) {
      const set = createRecoveryCodes(userId, accountId);
      assert.equal(set.digests.length, recoveryCodeCount);
      await admin.query(
        `INSERT INTO mfa_recovery_codes (user_id,credential_id,set_version,code_digest)
         SELECT $1,$2,$3,unnest($4::text[])`,
        [userId, accountId, setVersion, set.digests],
      );
      await admin.query(
        `UPDATE mfa_recovery_codes SET consumed_at = clock_timestamp()
          WHERE id IN (SELECT id FROM mfa_recovery_codes
                        WHERE user_id = $1 AND set_version = $2
                          AND consumed_at IS NULL
                        LIMIT $3)`,
        [userId, setVersion, consumed],
      );
    }
    const count = async (sql: string) =>
      (await admin.query<{ n: number }>(sql)).rows[0].n;

    await t.test(
      "passkey account: Passkey · On, 8 of 10 left, and its own profile",
      async () => {
        // 23:30 UTC is still the 4th in UTC (and the 5th east of it).
        const joined = new Date("2026-11-04T23:30:00Z");
        const owner = await user({ role: "platform_admin", createdAt: joined });
        const accountId = await mfaAccount(owner.id);
        await passkey(owner.id, accountId);
        await codes(owner.id, accountId, 1, 2);
        const token = await full(owner.id);
        const counters = await count(
          "SELECT count(*)::int n FROM identity_rate_counters",
        );
        const audits = await count(
          "SELECT count(*)::int n FROM identity_audit_events",
        );

        const summary = await account.summary(token);
        // The Sessions card's rows (story 9.3) have their own suite,
        // account-sessions.test.ts; here only the reader's own session is live.
        const { sessions, ...profile } = summary;
        assert.deepEqual(profile, {
          id: owner.id,
          email: owner.email,
          role: "platform_admin",
          emailVerified: true,
          createdAt: joined,
          factor: "passkey",
          recoveryLeft: 8,
          recoveryTotal: 10,
          waiting: 0,
        });
        assert.deepEqual(
          sessions.map((session) => [session.label, session.current]),
          [[null, true]],
        );
        const { sessions: rows, ...view } = accountView(summary);
        assert.deepEqual(
          rows.map((row) => [row.device, row.current]),
          [["Unknown device", true]],
        );
        assert.deepEqual(view, {
          id: owner.id,
          initials: owner.email.slice(0, 2).toUpperCase(),
          email: owner.email,
          role: "Platform admin",
          verified: "verified",
          since: "4 Nov 2026",
          sinceIso: "2026-11-04T23:30:00.000Z",
          factor: { label: "Passkey", state: "On" },
          passkey: true,
          recovery: { left: 8, total: 10 },
          reset: "Removes passkey and codes, signs out everywhere",
          waiting: 0,
          // A platform administrator cannot erase themselves (ticket 10).
          deletable: false,
        });
        // The page never goes through the MFA endpoints: no rate-limit budget
        // is spent and nothing is audited by reading it.
        assert.equal(
          await count("SELECT count(*)::int n FROM identity_rate_counters"),
          counters,
        );
        assert.equal(
          await count("SELECT count(*)::int n FROM identity_audit_events"),
          audits,
        );
      },
    );

    await t.test(
      "authenticator account: Authenticator app · On; anything else is Off",
      async () => {
        const owner = await user();
        const accountId = await mfaAccount(owner.id);
        await authenticator(owner.id, accountId);
        await codes(owner.id, accountId, 1, 0);
        const token = await full(owner.id);
        const summary = await account.summary(token);
        assert.equal(summary.factor, "totp");
        assert.equal(summary.recoveryLeft, 10);
        const view = accountView(summary);
        assert.deepEqual(view.factor, {
          label: "Authenticator app",
          state: "On",
        });
        // Replace is offered for a passkey only (story 9.2).
        assert.equal(view.passkey, false);
        assert.equal(view.role, "User");
        assert.equal(
          view.reset,
          "Removes authenticator and codes, signs out everywhere",
        );
        assert.equal(view.deletable, true);
        // A passkey row wins, exactly as on the MFA actions endpoint.
        await passkey(owner.id, accountId);
        const both = await account.summary(token);
        assert.equal(both.factor, "passkey");
        assert.equal(accountView(both).deletable, true);

        // No MFA rows at all, then an authenticator setup that was never
        // finished (both rows still disabled): Off either way.
        const bare = await user();
        const bareToken = await full(bare.id);
        const off = await account.summary(bareToken);
        assert.equal(off.factor, null);
        assert.equal(off.recoveryLeft, 0);
        assert.equal(off.recoveryTotal, 10);
        assert.deepEqual(accountView(off).factor, {
          label: "Second factor",
          state: "Off",
        });
        assert.equal(accountView(off).passkey, false);
        // Deleting takes a second factor, so without one it is not offered.
        assert.equal(accountView(off).deletable, false);
        const pending = (
          await admin.query(
            "INSERT INTO mfa_accounts (user_id) VALUES ($1) RETURNING id",
            [bare.id],
          )
        ).rows[0].id as string;
        await admin.query(
          `INSERT INTO mfa_credentials (id,user_id,key_id,ciphertext)
           VALUES ($1,$2,'k1','pending-holder')`,
          [pending, bare.id],
        );
        assert.equal((await account.summary(bareToken)).factor, null);
      },
    );

    await t.test("all codes used: 0 of 10 left", async () => {
      const owner = await user();
      const accountId = await mfaAccount(owner.id);
      await passkey(owner.id, accountId);
      await codes(owner.id, accountId, 1, recoveryCodeCount);
      const summary = await account.summary(await full(owner.id));
      assert.equal(summary.recoveryLeft, 0);
      assert.deepEqual(accountView(summary).recovery, { left: 0, total: 10 });
    });

    await t.test("codes of an older set are not counted", async () => {
      const owner = await user();
      const accountId = await mfaAccount(owner.id, 2);
      await passkey(owner.id, accountId);
      // Set 1 is whole and unused but no longer valid; set 2 has 3 used.
      await codes(owner.id, accountId, 1, 0);
      await codes(owner.id, accountId, 2, 3);
      const token = await full(owner.id);
      assert.equal((await account.summary(token)).recoveryLeft, 7);
      // A set bumped past every stored row has nothing left at all.
      await admin.query(
        "UPDATE mfa_accounts SET recovery_set_version = 3 WHERE id = $1",
        [accountId],
      );
      assert.equal((await account.summary(token)).recoveryLeft, 0);
    });

    await t.test("two users each read only their own account", async () => {
      const a = await user({ role: "platform_admin" });
      const b = await user();
      const aAccount = await mfaAccount(a.id);
      await passkey(a.id, aAccount);
      await codes(a.id, aAccount, 1, 1);
      const bAccount = await mfaAccount(b.id);
      await authenticator(b.id, bAccount);
      await codes(b.id, bAccount, 1, 4);
      const aToken = await full(a.id);
      const bToken = await full(b.id);
      const [aSummary, bSummary] = await Promise.all([
        account.summary(aToken),
        account.summary(bToken),
      ]);
      assert.equal(aSummary.email, a.email);
      assert.equal(aSummary.role, "platform_admin");
      assert.equal(aSummary.factor, "passkey");
      assert.equal(aSummary.recoveryLeft, 9);
      assert.equal(bSummary.email, b.email);
      assert.equal(bSummary.role, "user");
      assert.equal(bSummary.factor, "totp");
      assert.equal(bSummary.recoveryLeft, 6);
    });

    await t.test(
      "a missing, revoked or restricted session reads nothing",
      async () => {
        const owner = await user();
        const accountId = await mfaAccount(owner.id);
        await passkey(owner.id, accountId);
        await codes(owner.id, accountId, 1, 0);
        const revoked = await full(owner.id);
        assert.equal(await store.revokeCurrentSession(revoked), true);
        const restricted = (
          await store.issueSession(owner.id, "password_verified", fixture)
        ).token;
        for (const token of ["", "not-a-session", revoked, restricted]) {
          await assert.rejects(account.summary(token), IdentityFailure);
          // The page settles nothing for it either: the identity failure goes
          // on to the gates, which send the reader to sign in.
          await assert.rejects(
            settleAccount(account.summary(token)),
            IdentityFailure,
          );
        }
      },
    );

    await t.test(
      "a database error reads as the one failure line, with no values",
      async () => {
        const owner = await user();
        const token = await full(owner.id);
        assert.ok(await settleAccount(account.summary(token)));
        // The statement itself fails after the session check has passed.
        await admin.query(
          "ALTER TABLE mfa_recovery_codes RENAME TO mfa_recovery_codes_away",
        );
        try {
          await assert.rejects(
            account.summary(token),
            (error: unknown) => !(error instanceof IdentityFailure),
          );
          assert.equal(await settleAccount(account.summary(token)), null);
        } finally {
          await admin.query(
            "ALTER TABLE mfa_recovery_codes_away RENAME TO mfa_recovery_codes",
          );
        }
        assert.equal(
          accountReadFailed,
          "Couldn't load your account. Reload to try again.",
        );
        // Nothing was spent: the same session reads again once the table is back.
        assert.equal(
          (await settleAccount(account.summary(token)))?.email,
          owner.email,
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
