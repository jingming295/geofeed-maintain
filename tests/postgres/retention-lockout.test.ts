// Red-team follow-through regression suite: the E2-F5 lockout semantics
// (only failed tries spend an account's login budget, a successful sign-in
// clears it), the E6-F1 site-wide signup budget, and the E6-F3/F6 retention
// sweep in the mail worker.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  hashBucketPart,
  RateLimitFailure,
} from "../../src/infra/db/rate-limit";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { MailOutbox } from "../../src/infra/mail/outbox";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";

const config = readPostgresConfig(process.env, "test");
const password = " correct horse battery 🔐 ";
const wrongPassword = "not the password at all 123 ";
const keys = { active: "test", keys: { test: randomBytes(32) } };
const origin = "https://identity.example.test";

test(
  "login lockout semantics, signup budget and retention sweep",
  { timeout: 120_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const name = `retention_run_${randomUUID().replaceAll("-", "")}`;
    const schema = quoteSchema(name);
    let pool: Pool | undefined;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await migrateConnection(admin, name);
      await admin.query(`SET search_path TO ${schema}`);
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
      const hex64 = () =>
        createHash("sha256").update(randomUUID()).digest("hex");
      const accountBucket = (mail: string) =>
        `login:account:${hashBucketPart(mail)}`;
      const attempts = async (bucket: string) =>
        Number(
          (
            await admin.query(
              "SELECT attempts FROM identity_rate_counters WHERE bucket=$1",
              [bucket],
            )
          ).rows[0]?.attempts ?? 0,
        );

      async function verifiedAccount() {
        const mail = email();
        await credentials.register(mail, password, "fixture");
        const rows = await admin.query<{
          key_id: string;
          id: string;
          token_id: string;
          ciphertext: string;
        }>(
          `SELECT m.key_id, m.id, m.token_id, m.ciphertext
             FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id
             JOIN users u ON u.id=t.user_id WHERE u.email=$1`,
          [mail],
        );
        // The token digest lives in identity_tokens; verify through the flow:
        const { decryptMail, mailAAD } =
          await import("../../src/infra/mail/crypto");
        const text = (
          decryptMail(
            keys,
            rows.rows[0].key_id,
            mailAAD(rows.rows[0].id, rows.rows[0].token_id),
            rows.rows[0].ciphertext,
          ) as { text: string }
        ).text;
        const token = /#token=([A-Za-z0-9_-]{43})/.exec(text)![1];
        await credentials.verifyEmail(token, "fixture");
        return mail;
      }

      await t.test(
        "a failed try spends the account budget, a successful one clears it",
        async () => {
          const mail = await verifiedAccount();
          // Three wrong passwords from one source: the pair bucket allows ten,
          // so only the account bucket's own story is on show here.
          for (let i = 0; i < 3; i++) {
            await assert.rejects(
              credentials.login(mail, wrongPassword, "fixture"),
              (e: unknown) =>
                e instanceof IdentityFailure && e.code === "unauthenticated",
            );
          }
          assert.equal(await attempts(accountBucket(mail)), 3);
          // The owner still has the password: a successful sign-in both works
          // and clears the failed budget.
          const issued = await credentials.login(mail, password, "fixture");
          assert.ok(issued.session);
          assert.equal(await attempts(accountBucket(mail)), 0);
          // The budget came back full: the next failure starts from one.
          await assert.rejects(
            credentials.login(mail, wrongPassword, "fixture"),
          );
          assert.equal(await attempts(accountBucket(mail)), 1);
        },
      );

      await t.test(
        "a burned account budget never blocks the real password",
        async () => {
          const mail = await verifiedAccount();
          // The attacker's 100 free failures, injected as the counter the
          // attack would have left behind.
          await admin.query(
            `INSERT INTO identity_rate_counters(bucket,attempts,expires_at)
             VALUES ($1,100,clock_timestamp()+interval '15 minutes')
             ON CONFLICT(bucket) DO UPDATE SET attempts=100`,
            [accountBucket(mail)],
          );
          // The pre-check no longer counts or consults the account bucket:
          // the real password goes through and clears the lockout in one try.
          const issued = await credentials.login(mail, password, "fixture");
          assert.ok(issued.session);
          assert.equal(await attempts(accountBucket(mail)), 0);
          // The abusive source stays throttled by its own pair bucket only.
        },
      );

      await t.test(
        "a site-wide signup budget no header can rotate",
        async () => {
          await admin.query(
            `INSERT INTO identity_rate_counters(bucket,attempts,expires_at)
           VALUES ('register:total',200,clock_timestamp()+interval '15 minutes')
           ON CONFLICT(bucket) DO UPDATE SET attempts=200`,
          );
          await assert.rejects(
            credentials.register(email(), password, "some-source"),
            (e: unknown) => e instanceof RateLimitFailure,
          );
          await admin.query(
            "DELETE FROM identity_rate_counters WHERE bucket='register:total'",
          );
        },
      );

      await t.test(
        "the retention sweep drains only terminal, expired rows",
        async () => {
          const outbox = new MailOutbox(pool!, keys, {
            send: async () => true,
          } as unknown as import("../../src/infra/mail/smtp").MailSender);
          const user = await verifiedAccount();
          const userId = (
            await admin.query<{ id: string }>(
              "SELECT id FROM users WHERE email=$1",
              [user],
            )
          ).rows[0].id;
          // A long-expired session with its challenge, a live one, a terminal
          // outbox row past its stamp, and a finished feed job past ninety days.
          const deadSession = randomUUID(),
            liveSession = randomUUID(),
            deadToken = randomUUID();
          await admin.query(
            `INSERT INTO sessions(id,user_id,token_digest,auth_version,purpose,password_verified_at,mfa_verified_at,created_at,expires_at)
           VALUES ($1,$2,$3,1,'full',clock_timestamp()-interval '32 days',clock_timestamp()-interval '32 days',clock_timestamp()-interval '33 days',clock_timestamp()-interval '31 days'),
                  ($4,$2,$5,1,'full',clock_timestamp(),clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 day')`,
            [deadSession, userId, randomUUID(), liveSession, randomUUID()],
          );
          // No challenge row is inserted: mfa_challenges carries a composite
          // foreign key into real credentials; its retention order (challenges
          // before sessions) is enforced by that same key in production.
          await admin.query(
            `INSERT INTO identity_tokens(id,user_id,token_digest,purpose,auth_version,created_at,expires_at,consumed_at)
           VALUES ($1,$2,$3,'verify_email',1,clock_timestamp()-interval '32 days',clock_timestamp()-interval '31 days',clock_timestamp()-interval '31 days')`,
            [deadToken, userId, hex64()],
          );
          const asnRow = (
            await admin.query<{ id: string }>(
              `INSERT INTO user_asns(id,user_id,as_number) VALUES ($1,$2,64500) RETURNING id`,
              [randomUUID(), userId],
            )
          ).rows[0].id;
          await admin.query(
            `INSERT INTO feed_jobs(id,user_asn_id,requested_by,owner_auth_version,requester_auth_version,record_revision,idempotency_key,received_at,deadline_at,state,failure_code,finished_at)
           VALUES ($1,$2,$3,1,1,1,$4,clock_timestamp()-interval '92 days',clock_timestamp()-interval '91 days','failed','generation_failed',clock_timestamp()-interval '91 days')`,
            [randomUUID(), asnRow, userId, "retention-test-key-0001"],
          );
          // Before the sweep the terminal rows are present.
          {
            const r = await admin.query<{ n: number }>(
              "SELECT count(*)::int n FROM sessions WHERE id=$1",
              [deadSession],
            );
            assert.equal(r.rows[0].n, 1);
          }
          {
            const r = await admin.query<{ n: number }>(
              "SELECT count(*)::int n FROM identity_tokens WHERE id=$1",
              [deadToken],
            );
            assert.equal(r.rows[0].n, 1);
          }
          await outbox.sweep();
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT count(*)::int n FROM sessions WHERE id=$1",
                [deadSession],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT count(*)::int n FROM identity_tokens WHERE id=$1",
                [deadToken],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT count(*)::int n FROM feed_jobs WHERE finished_at <= clock_timestamp()-interval '90 days'",
              )
            ).rows[0].n,
            0,
          );
          // The live session survives.
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT count(*)::int n FROM sessions WHERE id=$1",
                [liveSession],
              )
            ).rows[0].n,
            1,
          );
        },
      );

      await t.test(
        "a mail that outlived its link does not stop the mail run",
        async () => {
          // Nobody picked this one up in time: the worker was down when the
          // link expired and marked the mail three days later, so the link's
          // thirty days end three days before the mail's.
          const late = email();
          await credentials.register(late, password, "fixture");
          const { token_id: lateToken } = (
            await admin.query<{ token_id: string }>(
              `UPDATE identity_tokens t
                  SET created_at = clock_timestamp() - interval '32 days',
                      expires_at = clock_timestamp() - interval '31 days'
                 FROM users u
                WHERE u.id = t.user_id AND u.email = $1
               RETURNING t.id AS token_id`,
              [late],
            )
          ).rows[0];
          await admin.query(
            `UPDATE mail_outbox
                SET state = 'expired', ciphertext = NULL,
                    expires_at = clock_timestamp() - interval '31 days',
                    finished_at = clock_timestamp() - interval '28 days'
              WHERE token_id = $1`,
            [lateToken],
          );
          const left = async () =>
            (
              await admin.query<{ tokens: number; mails: number }>(
                `SELECT (SELECT count(*)::int FROM identity_tokens WHERE id = $1) AS tokens,
                        (SELECT count(*)::int FROM mail_outbox WHERE token_id = $1) AS mails`,
                [lateToken],
              )
            ).rows[0];

          // Somebody else's mail still goes out.
          const next = email();
          await credentials.register(next, password, "fixture");
          const sentTo: string[] = [];
          const outbox = new MailOutbox(pool!, keys, async ({ to }) => {
            sentTo.push(to);
          });
          await outbox.run(20);
          assert.ok(sentTo.includes(next));
          assert.deepEqual(await left(), { tokens: 1, mails: 1 });

          // Once the mail's own thirty days are over, one sweep takes both.
          await admin.query(
            `UPDATE mail_outbox
                SET finished_at = clock_timestamp() - interval '30 days'
              WHERE token_id = $1`,
            [lateToken],
          );
          await outbox.sweep();
          assert.deepEqual(await left(), { tokens: 0, mails: 0 });
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
