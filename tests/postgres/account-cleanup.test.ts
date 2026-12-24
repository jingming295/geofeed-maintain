import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client, Pool, type PoolClient, type QueryResult } from "pg";
import {
  loopAccountCleanup,
  runAccountCleanup,
} from "../../src/infra/db/account-cleanup";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresFeedJobs } from "../../src/infra/db/feed-jobs";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { faultCode } from "../../src/infra/logging/redact";
import { MailOutbox } from "../../src/infra/mail/outbox";
import { catalogRows } from "./catalog-fixture";
import {
  added,
  bystander,
  keys,
  network,
  openWorld,
  origin,
  password,
  sha256,
  wait,
  watched,
  type Rows,
} from "./erase-fixture";

/*
 * Ticket 11: an account nobody verified, and one an administrator deleted, are
 * erased 30 days later. One row of the plan's I/O matrix per subtest: who goes
 * and who stays, to the microsecond; what changes just before an account's turn,
 * through real locks; two runs at once; an error at every statement; no database;
 * a stop; a day with thousands; and the real worker, publishing beside a clean-up
 * that is stuck, failing or stopped. What is left of an erased account is read
 * table by table in `erase-account.test.ts`, for this erase too.
 */

/** One run, without the time it took. */
async function clean(pool: Pool, signal = new AbortController().signal) {
  const { durationMs, ...run } = await runAccountCleanup(pool, signal);
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0, `${durationMs}`);
  return run;
}
/** What a run says when nobody was due and nothing went wrong, but for `more`. */
const says = (more: object = {}) => ({
  event: "finished",
  erased: 0,
  failed: 0,
  overdue: 0,
  errors: {},
  ...more,
});

/** An account as it stands now. Every time is that long ago. */
type Seed = {
  signedUp?: string;
  status?: "pending" | "active" | "disabled";
  verified?: boolean;
  role?: "user" | "platform_admin";
  deleted?: string;
  /** How much longer its link works. Without it, a day from the sign-up. */
  link?: string;
};
async function seed(
  db: Pick<Pool, "query">,
  {
    signedUp = "31 days",
    status = "pending",
    verified = status === "active",
    role = "user",
    deleted,
    link,
  }: Seed = {},
): Promise<{ id: string; email: string }> {
  const email = `${randomUUID()}@example.test`;
  const { id } = (
    await db.query(
      `INSERT INTO users (email, password_hash, credential_scheme, status, role,
                          created_at, email_verified_at, verification_source, deleted_at)
       SELECT $1, 'test-only', 'argon2id', $2, $3, at, CASE WHEN $4 THEN at END,
              CASE WHEN $4 THEN 'email' END, clock_timestamp() - $6::interval
         FROM (SELECT clock_timestamp() - $5::interval AS at) AS signed_up
       RETURNING id`,
      [email, status, role, verified, signedUp, deleted ?? null],
    )
  ).rows[0];
  await db.query(
    `INSERT INTO identity_tokens
       (user_id, purpose, token_digest, auth_version, created_at, expires_at)
     SELECT id, 'verify_email', $2, auth_version, created_at,
            coalesce(clock_timestamp() + $3::interval, created_at + interval '24 hours')
       FROM users WHERE id = $1`,
    [id, sha256(randomUUID()), link ?? null],
  );
  return { id, email };
}

/** Nothing differs between the two instants but `erased` more audit rows. */
function assertSame(before: Rows, after: Rows, erased = 0) {
  const fresh = added(before, after).get("identity_audit_events")!;
  assert.deepEqual(
    fresh.map((row) => JSON.parse(row).action),
    Array(erased).fill("delete_account"),
  );
  for (const [table, list] of after)
    assert.deepEqual(
      list.filter((row) => !fresh.includes(row)),
      before.get(table),
      table,
    );
}

test(
  "stale accounts are erased after 30 days, and nobody else",
  { timeout: 300_000 },
  async (t) => {
    const w = await openWorld("cleanup_run");
    try {
      t.diagnostic(
        `Actual PostgreSQL: ${(await w.admin.query("SHOW server_version")).rows[0].server_version}`,
      );
      const boss = await w.account("passkey", "platform_admin");
      let asNumber = 4200002000;
      /** A record with a network, so the account has something to lose. */
      const fill = async ({ id }: { id: string }) => {
        const record = await w.seeds.record(id, (asNumber += 1));
        await w.seeds.prefix(id, record.id, network.shared);
      };
      /** Lets this much time go by for one account and its links. */
      const age = async ({ id }: { id: string }, by: string) => {
        await w.admin.query(
          `UPDATE users SET created_at = created_at - $2::interval,
                            deleted_at = deleted_at - $2::interval
            WHERE id = $1`,
          [id, by],
        );
        await w.admin.query(
          `UPDATE identity_tokens SET created_at = created_at - $2::interval,
                                      expires_at = expires_at - $2::interval
            WHERE user_id = $1`,
          [id, by],
        );
      };
      /** Sends what is queued: the link each address got. */
      const post = async () => {
        const links = new Map<string, string>();
        await new MailOutbox(w.pool, keys, async ({ to, text }) => {
          links.set(to, /#token=([A-Za-z0-9_-]{43})/.exec(text)![1]);
        }).run();
        return links;
      };
      /** How many accounts were erased so far. Not one row says whose it was. */
      const erasures = async () => {
        const rows = await w.rows(
          `SELECT actor_user_id, target_user_id, metadata
             FROM identity_audit_events WHERE action = 'delete_account'`,
        );
        for (const row of rows)
          assert.deepEqual(row, {
            actor_user_id: null,
            target_user_id: null,
            metadata: { by: "cleanup" },
          });
        return rows.length;
      };
      const signUp = async (email = `${randomUUID()}@example.test`) => {
        await w.credentials.register(email, password, randomUUID());
        const [user] = await w.rows<{ id: string; status: string }>(
          "SELECT id, status FROM users WHERE email = $1",
          email,
        );
        return { ...user, email };
      };

      await t.test(
        "never verified: gone after 30 days, and the address starts afresh",
        async () => {
          const user = await signUp();
          await age(user, "720 hours");
          const already = await erasures();
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
          assert.equal(await erasures(), already + 1);
          for (const value of [user.id, user.email])
            assert.deepEqual(await w.traces(value), []);

          const again = await signUp(user.email);
          assert.notEqual(again.id, user.id);
          assert.equal(again.status, "pending");
          assert.ok((await post()).has(user.email), "it gets its email");
          assert.deepEqual(await clean(w.pool), says());
        },
      );

      await t.test(
        "deleted by an administrator: 30 days from then, whatever it was",
        async () => {
          const accounts = [];
          for (const seeds of [
            { signedUp: "400 days", status: "active" },
            { signedUp: "400 days", status: "disabled", verified: true },
            { signedUp: "400 days" },
            { signedUp: "0 days", status: "active" },
            { signedUp: "0 days" },
          ] satisfies Seed[]) {
            const account = await seed(w.admin, seeds);
            await fill(account);
            await w.moderation.deleteAccount(boss.token, account.id, {});
            accounts.push(account);
          }
          // Not even the one that never verified in 400 days goes sooner.
          const before = await w.everything();
          assert.deepEqual(await clean(w.pool), says());
          assertSame(before, await w.everything());

          for (const account of accounts) await age(account, "720 hours");
          // A link that would still verify the address does not save a deleted
          // account.
          await w.admin.query(
            `INSERT INTO identity_tokens
               (user_id, purpose, token_digest, auth_version, expires_at)
             SELECT id, 'verify_email', encode(sha256(id::text::bytea), 'hex'),
                    auth_version, clock_timestamp() + interval '1 day'
               FROM users WHERE id = ANY ($1)`,
            [accounts.slice(2).map(({ id }) => id)],
          );
          assert.deepEqual(await clean(w.pool), says({ erased: 5 }));
          for (const { id, email } of accounts)
            for (const value of [id, email])
              assert.deepEqual(await w.traces(value), []);
        },
      );

      await t.test("not due: not one row changes", async () => {
        const never = { signedUp: "1 year" };
        for (const seeds of [
          { signedUp: "29 days" },
          { ...never, link: "1 hour" },
          { ...never, status: "active", deleted: "29 days" },
          { ...never, deleted: "29 days" },
          { ...never, status: "disabled", verified: true },
          { ...never, status: "disabled" },
          // Verified, and not seen since.
          { ...never, status: "active" },
          // An old install's first administrator; nobody can make another.
          { ...never, role: "platform_admin" },
          { ...never, role: "platform_admin", deleted: "1 year" },
        ] satisfies Seed[])
          await fill(await seed(w.admin, seeds));
        const before = await w.everything();
        assert.deepEqual(await clean(w.pool), says());
        assertSame(before, await w.everything());
      });

      await t.test("exactly 720 hours, not a microsecond less", async () => {
        const [{ now }] = await w.rows<{ now: string }>(
          "SELECT clock_timestamp()::text AS now",
        );
        /** A run that starts `later` than `now` by the database clock. */
        const at = async (later: string) => {
          const [{ start }] = await w.rows<{ start: string }>(
            "SELECT ($1::timestamptz + $2::interval)::text AS start",
            now,
            later,
          );
          return clean(
            watched(w.pool, {
              query: (sql, run) =>
                sql.startsWith("SELECT clock_timestamp()::text")
                  ? Promise.resolve({
                      rows: [{ now: start }],
                    } as unknown as QueryResult)
                  : run(),
            }),
          );
        };
        const late = "1 microsecond";
        const accounts: Record<"due" | "later", string[]> = {
          due: [],
          later: [],
        };
        for (const [when, off] of [
          ["due", "0"],
          ["later", late],
        ] as const) {
          // The sign-up, the delete, and the end of the last link.
          const [signedUp, deleted, waited] = [
            await seed(w.admin),
            await seed(w.admin, { status: "active", deleted: "31 days" }),
            await seed(w.admin, { signedUp: "1 year" }),
          ];
          await w.admin.query(
            `UPDATE users
                SET created_at = CASE WHEN id = $1 THEN $3::timestamptz - interval '720 hours' + $4::interval
                                      ELSE created_at END,
                    deleted_at = CASE WHEN id = $2 THEN $3::timestamptz - interval '720 hours' + $4::interval END
              WHERE id IN ($1, $2)`,
            [signedUp.id, deleted.id, now, off],
          );
          await w.admin.query(
            `UPDATE identity_tokens SET expires_at = $2::timestamptz + $3::interval
              WHERE user_id = $1`,
            [waited.id, now, off],
          );
          accounts[when].push(signedUp.id, deleted.id, waited.id);
        }
        const left = () =>
          w.count(
            "SELECT count(*)::int AS n FROM users WHERE id = ANY ($1)",
            Object.values(accounts).flat(),
          );
        assert.deepEqual(await at("0"), says({ erased: 3 }));
        assert.equal(await left(), 3);
        for (const id of accounts.due) assert.deepEqual(await w.traces(id), []);
        assert.deepEqual(await at(late), says({ erased: 3 }));
        assert.equal(await left(), 0);
      });

      await t.test(
        "a link that still works: used in time it verifies, unused it only delays",
        async () => {
          const [used, unused] = [await signUp(), await signUp()];
          for (const user of [used, unused]) {
            await age(user, "720 hours");
            await w.credentials.requestMail(
              user.email,
              "verify_email",
              randomUUID(),
            );
          }
          const links = await post();
          // The run is at work, on an account somebody else has locked, when
          // the owner clicks.
          const { id } = await seed(w.admin, { signedUp: "2 years" });
          const holder = await w.root.connect();
          let running: ReturnType<typeof clean>;
          try {
            await holder.query("BEGIN");
            await holder.query(`SET LOCAL search_path TO "${w.name}"`);
            const [{ pid }] = (
              await holder.query(
                "SELECT pg_backend_pid() AS pid FROM users WHERE id = $1 FOR UPDATE",
                [id],
              )
            ).rows;
            running = clean(w.pool);
            await w.behind(pid, 1);
            await w.credentials.verifyEmail(links.get(used.email), "test");
          } finally {
            await holder.query("ROLLBACK");
            holder.release();
          }
          assert.deepEqual(await running, says({ erased: 1 }));
          assert.deepEqual(await w.traces(id), []);
          assert.deepEqual(
            await w.rows(
              `SELECT id, status, email_verified_at IS NOT NULL AS verified
                 FROM users WHERE id = ANY ($1) ORDER BY id = $2 DESC`,
              [used.id, unused.id],
              used.id,
            ),
            [
              { id: used.id, status: "active", verified: true },
              { id: unused.id, status: "pending", verified: false },
            ],
          );

          // Its day is over, and nobody clicked.
          await age(used, "24 hours");
          await age(unused, "24 hours");
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
          assert.deepEqual(await w.traces(unused.id), []);
          assert.notDeepEqual(await w.traces(used.id), []);
        },
      );

      await t.test(
        "a password reset in time: the address is proven, and the account stays",
        async () => {
          const user = await signUp();
          await age(user, "720 hours");
          // Only the link asked for again keeps it.
          await w.credentials.requestMail(
            user.email,
            "verify_email",
            randomUUID(),
          );
          await post();
          assert.deepEqual(await clean(w.pool), says());
          await w.credentials.requestMail(
            user.email,
            "reset_password",
            randomUUID(),
          );
          const renewed = "a new password for this account";
          await w.credentials.resetPassword(
            (await post()).get(user.email),
            renewed,
            "test",
          );

          // The reset ended every link, and that costs nothing now.
          assert.deepEqual(await clean(w.pool), says());
          assert.deepEqual(
            await w.rows(
              `SELECT status, email_verified_at IS NOT NULL AS verified,
                      verification_source AS source
                 FROM users WHERE id = $1`,
              user.id,
            ),
            [{ status: "active", verified: true, source: "email" }],
          );
          assert.deepEqual(
            await w.rows(
              `SELECT action FROM identity_audit_events
                WHERE target_user_id = $1 ORDER BY action`,
              user.id,
            ),
            [{ action: "reset_password" }, { action: "verify_email" }],
          );
          // And signing in goes on to setting up two-step verification.
          const signedIn = await w.credentials.login(
            user.email,
            renewed,
            randomUUID(),
          );
          assert.equal(signedIn.session.purpose, "password_verified");
          const begun = await w.http.call("passkey", "begin", signedIn.token, {
            purpose: "authenticate",
          });
          assert.equal((await begun.json()).data.action, "setup");
        },
      );

      await t.test(
        "a link that would not verify any more delays nothing",
        async () => {
          for (const spent of [
            "consumed_at = clock_timestamp()",
            // What disabling and enabling the account does to it.
            "auth_version = auth_version + 1",
            "purpose = 'reset_password'",
          ]) {
            const { id } = await seed(w.admin, { link: "1 day" });
            assert.deepEqual(await clean(w.pool), says());
            await w.admin.query(
              `UPDATE identity_tokens SET ${spent} WHERE user_id = $1`,
              [id],
            );
            assert.deepEqual(await clean(w.pool), says({ erased: 1 }), spent);
          }
        },
      );

      await t.test(
        "changed before its turn: kept whole, and the next run decides afresh",
        async () => {
          // Everybody is due when the run starts, and is found in this order.
          const [asked, disabled, deleted, rescued, saved] = [
            await seed(w.admin, { signedUp: "50 days" }),
            await seed(w.admin, { signedUp: "49 days" }),
            await seed(w.admin, { signedUp: "48 days" }),
            await seed(w.admin, { signedUp: "1 year", deleted: "47 days" }),
            await seed(w.admin, {
              signedUp: "1 year",
              status: "active",
              deleted: "46 days",
            }),
          ];
          const byHand = (id: string) => async (pool: Pool) => {
            const tx = await pool.connect();
            try {
              await tx.query("BEGIN");
              await tx.query(
                "UPDATE users SET deleted_at = NULL WHERE id = $1",
                [id],
              );
              await tx.query("COMMIT");
            } finally {
              tx.release();
            }
          };
          const changes: Array<(pool: Pool) => Promise<unknown>> = [
            (pool) =>
              new PostgresCredentials(pool, w.store, {
                keys,
                origin,
              }).requestMail(asked.email, "verify_email", randomUUID()),
            (pool) =>
              new PostgresIdentityStore(pool).disableAccount(
                boss.token,
                disabled.id,
              ),
            (pool) =>
              new PostgresIdentityStore(pool).deleteAccount(
                boss.token,
                deleted.id,
              ),
            byHand(rescued.id),
            byHand(saved.id),
          ];
          for (const account of [asked, disabled, deleted, rescued, saved])
            await fill(account);

          /** Does all of `change` but its COMMIT, which waits for the run. */
          async function overtake(change: (typeof changes)[number]) {
            let locked!: () => void;
            const there = new Promise<void>((resolve) => (locked = resolve));
            const done = change(
              watched(w.pool, {
                query: async (sql, run, client) => {
                  if (sql !== "COMMIT") return run();
                  const { pid } = (
                    await client.query("SELECT pg_backend_pid() AS pid")
                  ).rows[0];
                  locked();
                  await w.behind(pid, 1);
                  return run();
                },
              }),
            );
            await Promise.race([there, done]);
            return { done };
          }
          let turn = 0;
          let change: Promise<unknown> | undefined;
          let before: Rows | undefined;
          const result = await clean(
            watched(w.pool, {
              query: async (sql, run) => {
                // The run has found it, and somebody else gets its row first.
                if (sql === "BEGIN") {
                  ({ done: change } = await overtake(changes[turn]));
                  turn += 1;
                }
                // The run waited, the change is in, and now it is decided.
                if (sql.includes("u.id = $2")) {
                  await change;
                  before = await w.everything();
                }
                const answer = await run();
                if (sql === "COMMIT") assertSame(before!, await w.everything());
                return answer;
              },
            }),
          );
          assert.equal(turn, changes.length);
          // The one that never verified is due again by its sign-up, but not in
          // the run that found it deleted.
          assert.deepEqual(result, says({ overdue: 1 }));
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
          assert.deepEqual(await w.traces(rescued.id), []);
          // The link somebody asked for just in time still verifies them.
          await w.credentials.verifyEmail(
            (await post()).get(asked.email),
            "test",
          );
          // Enabled again, one that never verified has no days left.
          await w.moderation.enable(boss.token, disabled.id, {});
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
          assert.deepEqual(await w.traces(disabled.id), []);
        },
      );

      await t.test("two runs at once: each account goes once", async () => {
        const accounts = [];
        for (let index = 0; index < 12; index += 1)
          accounts.push(await seed(w.admin, { signedUp: "60 days" }));
        const already = await erasures();
        const holder = await w.root.connect();
        let running: Array<ReturnType<typeof clean>>;
        try {
          await holder.query("BEGIN");
          await holder.query(`SET LOCAL search_path TO "${w.name}"`);
          const [{ pid }] = (
            await holder.query(
              "SELECT pg_backend_pid() AS pid FROM users WHERE id = $1 FOR UPDATE",
              [accounts[0].id],
            )
          ).rows;
          running = [clean(w.pool), clean(w.pool)];
          await w.behind(pid, 2);
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
        const [one, two] = await Promise.all(running);
        assert.deepEqual(
          [one, two],
          [says({ erased: one.erased }), says({ erased: two.erased })],
        );
        assert.equal(one.erased + two.erased, accounts.length);
        assert.equal(await erasures(), already + accounts.length);
      });

      /**
       * A run over three, with a hand on every statement of the second one's
       * turn, and whether that one stayed: then byte for byte.
       */
      async function three(
        hand: (
          sql: string,
          run: () => Promise<QueryResult>,
          client: PoolClient,
        ) => Promise<QueryResult>,
        middle?: { id: string },
      ) {
        const second =
          middle ??
          (await seed(w.admin, {
            signedUp: "1 year",
            status: "active",
            deleted: "50 days",
          }));
        if (!middle) await fill(second);
        const before = await w.everything();
        const others = [
          await seed(w.admin, { signedUp: "60 days" }),
          await seed(w.admin, { signedUp: "40 days" }),
        ];
        let turn = 0;
        const result = await clean(
          watched(w.pool, {
            query: (sql, run, client) => {
              if (sql === "BEGIN") turn += 1;
              return turn === 2 ? hand(sql, run, client as PoolClient) : run();
            },
          }),
        );
        const [{ left }] = await w.rows<{ left: string[] }>(
          "SELECT array_agg(id) AS left FROM users WHERE id = ANY ($1)",
          [second, ...others].map(({ id }) => id),
        );
        // With the second still there, the world is the one before the others
        // came, plus their two audit rows.
        const kept = left !== null;
        if (kept) {
          assert.deepEqual(left, [second.id]);
          assertSame(before, await w.everything(), 2);
        }
        return { result, kept, second };
      }
      const hurt = (code: string) =>
        says({ erased: 2, failed: 1, overdue: 1, errors: { [code]: 1 } });

      await t.test(
        "an error at any statement of the second of three costs only that one",
        async () => {
          let middle: { id: string } | undefined;
          let failing = 1;
          for (; ; failing += 1) {
            let statement = 0;
            const { result, kept, second } = await three(
              (_sql, run, client) =>
                (statement += 1) === failing
                  ? (client.query("SELECT 1/0") as Promise<QueryResult>)
                  : run(),
              middle,
            );
            if (statement < failing) {
              // Past the last statement nothing failed, and the account that
              // stayed every time is gone like the others.
              assert.deepEqual(result, says({ erased: 3 }));
              assert.ok(!kept);
              break;
            }
            assert.deepEqual(result, hurt("22012"), `statement ${failing}`);
            assert.ok(kept, `statement ${failing}`);
            middle = second;
          }
          t.diagnostic(`Failed at each of ${failing - 1} statements.`);
          assert.ok(failing > 20, `only ${failing - 1} statements`);
        },
      );

      await t.test(
        "a commit that is refused, ruined or cut off costs only that one",
        async () => {
          // PostgreSQL checks something at COMMIT and says no.
          await w.admin.query(
            `CREATE FUNCTION refuse_at_commit() RETURNS trigger LANGUAGE plpgsql AS
               $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '23P01'; END $$`,
          );
          await w.admin.query(
            `CREATE CONSTRAINT TRIGGER refuse_erase AFTER DELETE ON users
               DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
               WHEN (OLD.deleted_at IS NOT NULL) EXECUTE FUNCTION refuse_at_commit()`,
          );
          const refused = await three((_sql, run) => run());
          assert.deepEqual(refused.result, hurt("23P01"));
          assert.ok(refused.kept);
          await w.admin.query("DROP TRIGGER refuse_erase ON users");
          // The next run tries it again.
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));

          // An earlier failure nobody noticed: the COMMIT answers ROLLBACK.
          const ruined = await three(async (sql, run, client) => {
            if (sql === "COMMIT")
              await client.query("SELECT 1/0").catch(() => undefined);
            return run();
          });
          assert.deepEqual(ruined.result, hurt("commit_rolled_back"));
          assert.ok(ruined.kept);

          // The connection dies on the way: the third has a new one. The words
          // for it are the driver's own, from the driver.
          const dead = (client: PoolClient) =>
            (
              client as unknown as {
                connection: { stream: { destroy(): void } };
              }
            ).connection.stream.destroy();
          const cut = await three((sql, run, client) => {
            if (sql === "COMMIT") dead(client);
            return run();
          }, ruined.second);
          assert.deepEqual(cut.result, hurt("connection_lost"));
          assert.ok(cut.kept);

          // It dies between two statements, and the driver knows by the next.
          const idle = await three(async (sql, run, client) => {
            if (sql.startsWith("DELETE FROM prefixes")) {
              const gone = new Promise((resolve) =>
                client.once("end", resolve),
              );
              dead(client);
              await gone;
            }
            return run();
          }, ruined.second);
          assert.deepEqual(idle.result, hurt("connection_lost"));
          assert.ok(idle.kept);

          // It dies with the answer: the account is gone, and nobody calls it
          // overdue.
          const lost = await three(async (sql, run, client) => {
            const answer = await run();
            if (sql !== "COMMIT") return answer;
            dead(client);
            throw new Error("Connection terminated unexpectedly");
          }, ruined.second);
          assert.deepEqual(lost.result, {
            ...hurt("connection_lost"),
            overdue: 0,
          });
          assert.ok(!lost.kept);
        },
      );

      await t.test(
        "a row that will not go costs only that one, and is said so",
        async () => {
          await w.admin.query(
            `CREATE FUNCTION skip_the_row() RETURNS trigger LANGUAGE plpgsql AS
               $$ BEGIN RETURN NULL; END $$`,
          );
          await w.admin.query(
            `CREATE TRIGGER skip_erase BEFORE DELETE ON users FOR EACH ROW
               WHEN (OLD.deleted_at IS NOT NULL) EXECUTE FUNCTION skip_the_row()`,
          );
          const skipped = await three((_sql, run) => run());
          assert.deepEqual(skipped.result, hurt("account_gone"));
          assert.ok(skipped.kept);
          await w.admin.query("DROP TRIGGER skip_erase ON users");
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
        },
      );

      await t.test(
        "a former administrator goes once the pages name a current one",
        async () => {
          // Somebody whose role was taken back by hand, and was then deleted:
          // the Dictionary and the Settings page still name them.
          const former = await seed(w.admin, {
            signedUp: "1 year",
            status: "active",
            deleted: "31 days",
          });
          await w.admin.query(
            `INSERT INTO location_dictionary_syncs
               (version, synced_by, countries_added, countries_renamed, subdivisions_added)
             VALUES ('4.20.1', $1, 0, 0, 1)`,
            [former.id],
          );
          await w.admin.query(
            `INSERT INTO email_settings
               (key, host, port, mode, username, password_key_id,
                password_ciphertext, from_address, changed_by)
             VALUES ('global', 'smtp.example.test', 465, 'tls', 'sender', 'test',
                     'sealed', 'sender@example.test', $1)`,
            [former.id],
          );
          assert.deepEqual(
            await clean(w.pool),
            says({ failed: 1, overdue: 1, errors: { "23503": 1 } }),
          );

          // The statements of the clean-up doc, as they are written there.
          const doc = await readFile("docs/account-cleanup.md", "utf8");
          const statements =
            /```sql\n(UPDATE location_dictionary_syncs[\s\S]*?)```/.exec(
              doc,
            )![1];
          await w.admin.query(
            statements
              .replaceAll("former@example.com", former.email)
              .replaceAll("admin@example.com", boss.email),
          );
          assert.deepEqual(await clean(w.pool), says({ erased: 1 }));
          assert.deepEqual(await w.traces(former.id), []);
          assert.deepEqual(
            await w.rows(
              `SELECT (SELECT synced_by FROM location_dictionary_syncs
                        ORDER BY synced_at DESC LIMIT 1) AS dictionary,
                      (SELECT changed_by FROM email_settings) AS settings`,
            ),
            [{ dictionary: boss.id, settings: boss.id }],
          );
        },
      );

      await t.test(
        "a stop: the account it is at is finished, the rest wait",
        async () => {
          for (const signedUp of ["60 days", "50 days", "40 days"])
            await seed(w.admin, { signedUp });
          const stopAt = (last: number) => {
            const stop = new AbortController();
            let turn = 0;
            return clean(
              watched(w.pool, {
                query: (sql, run) => {
                  if (sql === "BEGIN" && (turn += 1) === last) stop.abort();
                  return run();
                },
              }),
              stop.signal,
            );
          };
          assert.deepEqual(
            await stopAt(2),
            says({ event: "stopped", erased: 2, overdue: 1 }),
          );
          // With nobody left there is nothing to stop.
          assert.deepEqual(await stopAt(1), says({ erased: 1 }));
        },
      );
    } finally {
      await w.close();
    }
  },
);

test("no database: the run ends, and the next is an hour later", async (t) => {
  const refused = () =>
    Promise.reject(
      Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    );
  const failure = {
    event: "failed",
    erased: 0,
    failed: 0,
    overdue: null,
    errors: { ECONNREFUSED: 1 },
  };
  const nobody = createPostgresPool(
    { ...readPostgresConfig(process.env, "test"), host: "127.0.0.1", port: 1 },
    { max: 1 },
  );
  try {
    assert.deepEqual(await clean(nobody), failure);
  } finally {
    await nobody.end();
  }
  // It goes away once the run knows who is due: that is no account's failure.
  assert.deepEqual(
    await clean({
      query: async (sql: string) => ({
        rows: sql.includes("clock_timestamp()::text")
          ? [{ now: "2026-12-23 00:00:00+00" }]
          : [{ id: randomUUID(), deleted: false }],
      }),
      connect: refused,
    } as unknown as Pool),
    failure,
  );

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };
  const lines: string[] = [];
  const stop = new AbortController();
  const looping = loopAccountCleanup({ query: refused } as unknown as Pool, {
    signal: stop.signal,
    log: (line) => void lines.push(line),
  });
  await settle();
  assert.equal(lines.length, 1);
  t.mock.timers.tick(3_600_000 - 1_000);
  await settle();
  assert.equal(lines.length, 1);
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const { at, durationMs, ...rest } = JSON.parse(line);
    assert.ok(Date.parse(at));
    assert.equal(typeof durationMs, "number");
    assert.deepEqual(rest, { scope: "account-cleanup", ...failure });
  }
  // A stop does not wait for the hour.
  stop.abort();
  await looping;
  assert.equal(lines.length, 2);
});

test("a connect that times out has a word of its own", async () => {
  // It takes the connection and never says a thing.
  const sockets: Socket[] = [];
  const server = createServer((socket) => void sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = readPostgresConfig(process.env, "test");
  const silent = {
    ...config,
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    ssl: false as const,
  };
  const pool = createPostgresPool(silent, { max: 1 });
  const full = new Pool({
    connectionString: config.connectionString,
    max: 1,
    connectionTimeoutMillis: 1_000,
  });
  const timedOut = (error: unknown) => faultCode(error) === "connect_timeout";
  try {
    // The clean-up as the worker runs it, with its 5 seconds of patience.
    assert.deepEqual(await clean(pool), {
      event: "failed",
      erased: 0,
      failed: 0,
      overdue: null,
      errors: { connect_timeout: 1 },
    });
    // The driver's two other ways of giving up: a client on its own, and a
    // pool whose every connection is taken.
    const { host, port, user, database } = silent;
    await assert.rejects(
      new Client({
        host,
        port,
        user,
        database,
        connectionTimeoutMillis: 100,
      }).connect(),
      timedOut,
    );
    const held = await full.connect();
    try {
      await assert.rejects(full.connect(), timedOut);
    } finally {
      held.release();
    }
  } finally {
    await full.end();
    await pool.end();
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

test("a big day", { timeout: 300_000 }, async (t) => {
  const w = await openWorld("cleanup_big");
  const pool = createPostgresPool(w.config, { max: 1 });
  try {
    const [people, records, networks] = [1_000, 20, 5_000];
    await w.admin.query("SET statement_timeout = 0");
    await w.admin.query(
      `INSERT INTO users (email, password_hash, credential_scheme, created_at)
       SELECT 'due' || g || '@example.test', 'test-only', 'argon2id',
              clock_timestamp() - interval '720 hours' - g * interval '1 second'
         FROM generate_series(1, $1::int) g`,
      [people],
    );
    await w.admin.query(
      `INSERT INTO identity_tokens
         (user_id, purpose, token_digest, auth_version, created_at, expires_at)
       SELECT id, 'verify_email', encode(sha256(id::text::bytea), 'hex'), 1,
              created_at, created_at + interval '24 hours' FROM users`,
    );
    await w.admin.query(
      `INSERT INTO mail_outbox (token_id, key_id, state, expires_at, finished_at)
       SELECT id, 'test', 'succeeded', expires_at, created_at FROM identity_tokens`,
    );
    const big = await seed(w.admin, {
      signedUp: "1 year",
      status: "active",
      deleted: "720 hours",
    });
    for (let index = 0; index < records; index += 1) {
      const record = await w.seeds.record(big.id, 4200003000 + index);
      await w.admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
         SELECT $1, $2, set_masklen(('10.0.0.0'::inet + n * 256)::cidr, 24), 'HK'
           FROM generate_series(0, $3::int - 1) n`,
        [big.id, record.id, networks],
      );
    }

    const other = await bystander(w, 4200003000);
    const { durationMs, ...result } = await runAccountCleanup(
      pool,
      new AbortController().signal,
    );
    await other.rounds(1);
    t.diagnostic(
      `Erased ${people} accounts and one with ${records * networks} networks in ${durationMs} ms; ${await other.stop()}`,
    );
    assert.deepEqual(result, says({ erased: people + 1 }));
    assert.deepEqual(await w.rows("SELECT id FROM users"), [{ id: other.id }]);
    assert.equal(await w.count("SELECT count(*)::int AS n FROM prefixes"), 1);
    await other.assertServed();
  } finally {
    await pool.end();
    await w.close();
  }
});

test(
  "the real worker: a run at every start, and publishing beside whatever it does",
  { timeout: 120_000 },
  async () => {
    const config = readPostgresConfig(process.env, "test");
    const root = createPostgresPool(config);
    const name = `geofeed_test_cleanup_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(config.connectionString);
    url.pathname = `/${name}`;
    const storage = await mkdtemp(join(tmpdir(), "geofeed-cleanup-"));
    await root.query(`CREATE DATABASE "${name}"`);
    const pool = createPostgresPool({ ...config, database: name });
    const running = new Set<ReturnType<typeof spawn>>();
    try {
      const client = await pool.connect();
      await migrateConnection(client).finally(() => client.release());
      const store = new PostgresIdentityStore(pool);
      const seeds = catalogRows(pool, store);
      const env = {
        ...process.env,
        PG_DATABASE_URL: url.href,
        FEED_STORAGE_DIR: storage,
        FEED_WORKER_TICK_MS: "100",
      };
      const command = ["--import", "tsx", "scripts/feed-worker.ts"];
      const until = async (what: string, done: () => Promise<boolean>) => {
        for (let attempt = 0; !(await done()); attempt += 1) {
          assert.ok(attempt < 1_000, `never happened: ${what}`);
          await wait(20);
        }
      };
      const users = async () =>
        Number((await pool.query("SELECT count(*) FROM users")).rows[0].count);

      // Somebody with a feed. An IPv6 network is published as it is: nobody
      // asks the registry about it.
      const owner = await seeds.user();
      const record = await seeds.record(owner, 4200004000);
      const token = await seeds.full(owner);
      await pool.query(
        "INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'),('US','United States')",
      );
      await pool.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
         VALUES ($1,$2,'2001:db8::/32','HK')`,
        [owner, record.id],
      );
      /** A click on Publish. Answers how its job stands, whenever asked. */
      const click = async (country: string) => {
        await pool.query("UPDATE prefixes SET country_code = $1", [country]);
        const { job } = await new PostgresFeedJobs(store).enqueue(
          token,
          record.id,
          randomUUID().replaceAll("-", ""),
        );
        return async () =>
          (
            await pool.query("SELECT state FROM feed_jobs WHERE id = $1", [
              job.id,
            ])
          ).rows[0].state as string;
      };
      /** The same, until the worker has done it. */
      const publish = async (country: string) => {
        const state = await click(country);
        await until("a publish", async () =>
          ["succeeded", "failed"].includes(await state()),
        );
        assert.equal(await state(), "succeeded");
      };

      // The oldest one is locked, the next cannot be erased, the rest can.
      const stuck = await seed(pool, { signedUp: "3 years" });
      const refused = await seed(pool, { signedUp: "2 years" });
      for (let index = 0; index < 50; index += 1) await seed(pool);
      await pool.query(
        `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'cannot erase %', OLD.id USING ERRCODE = '23P01'; END $$`,
      );
      await pool.query(
        `CREATE TRIGGER refuse BEFORE DELETE ON users FOR EACH ROW
           WHEN (OLD.id = '${refused.id}') EXECUTE FUNCTION refuse()`,
      );
      const everybody = await users();

      // One job and out: that run cleans nothing.
      const once = await promisify(execFile)(process.execPath, command, {
        env,
        timeout: 60_000,
      });
      assert.equal(JSON.parse(once.stdout).event, "idle");
      assert.equal(once.stderr, "");
      assert.equal(await users(), everybody);

      /** The worker as both sites run it, until SIGTERM. */
      const start = () => {
        const child = spawn(process.execPath, [...command, "--loop"], { env });
        running.add(child);
        let output = "";
        for (const stream of [child.stdout, child.stderr])
          stream.on("data", (chunk) => (output += String(chunk)));
        const ended = new Promise<number | null>((resolve) =>
          child.once("exit", (code) => {
            running.delete(child);
            resolve(code);
          }),
        );
        return {
          /** The clean-up's lines so far, without their times. */
          lines: () =>
            output
              .split("\n")
              .filter((line) => line.includes('"account-cleanup"'))
              .map((line) => {
                const { at, scope, durationMs, ...rest } = JSON.parse(line);
                assert.ok(Date.parse(at) && scope && durationMs >= 0);
                return rest;
              }),
          async stop(meanwhile = async () => {}) {
            child.kill("SIGTERM");
            await meanwhile();
            assert.equal(await ended, 0, output);
            for (const secret of [stuck, refused].flatMap(Object.values))
              assert.ok(!output.includes(secret as string), output);
          },
        };
      };

      /** A start whose clean-up is stuck at that account's row until `letGo`. */
      const startStuck = async (
        { id }: { id: string },
        work: (
          worker: ReturnType<typeof start>,
          waiting: () => Promise<boolean>,
          letGo: () => Promise<unknown>,
        ) => Promise<void>,
      ) => {
        const holder = await pool.connect();
        const letGo = () => holder.query("ROLLBACK");
        try {
          await holder.query("BEGIN");
          const [{ pid }] = (
            await holder.query(
              "SELECT pg_backend_pid() AS pid FROM users WHERE id = $1 FOR UPDATE",
              [id],
            )
          ).rows;
          const waiting = async () =>
            (
              await pool.query(
                "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))",
                [pid],
              )
            ).rowCount === 1;
          const worker = start();
          await until("the clean-up at the lock", waiting);
          await work(worker, waiting, letGo);
          return worker.lines();
        } finally {
          await letGo();
          holder.release();
        }
      };

      // Stuck behind a lock: the publish does not notice. Stopped there, it
      // finishes the account it is at and says how many are left.
      assert.deepEqual(
        await startStuck(stuck, async (worker, waiting, letGo) => {
          await publish("US");
          assert.ok(await waiting(), "it was stuck all the while");
          assert.deepEqual(worker.lines(), []);
          await worker.stop(async () => {
            // Time for the signal to be there before the lock is gone.
            await wait(1_000);
            await letGo();
          });
        }),
        [says({ event: "stopped", erased: 1, overdue: 51 })],
      );

      // The next start begins with a run, and one that fails is no trouble to a
      // publish either. Between two runs a stop is immediate.
      const second = start();
      await publish("HK");
      await until("its line", async () => second.lines().length > 0);
      const asked = performance.now();
      await second.stop();
      const waited = Math.round(performance.now() - asked);
      assert.ok(waited < 3_000, `it ended ${waited} ms after the signal`);
      assert.deepEqual(second.lines(), [
        says({ erased: 50, failed: 1, overdue: 1, errors: { "23P01": 1 } }),
      ]);

      // Stopped at a lock nobody lets go of, it does not sit out the lock's own
      // 10 seconds: the next process has to take the publishes. That run leaves no
      // line, and the account is whole although nothing refuses its erase now.
      await pool.query("DROP TRIGGER refuse ON users");
      assert.deepEqual(
        await startStuck(refused, async (worker) => {
          const from = performance.now();
          await worker.stop();
          const ms = Math.round(performance.now() - from);
          assert.ok(ms < 8_000, `it ended ${ms} ms after the signal`);
        }),
        [],
      );
      assert.deepEqual(
        (await pool.query("SELECT id FROM users ORDER BY created_at")).rows,
        [{ id: refused.id }, { id: owner }],
      );

      // A publish that runs longer than those 5 seconds is waited for: they
      // count from the last job, not from the signal.
      await pool.query(
        `CREATE FUNCTION dawdle() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN PERFORM pg_sleep(7); RETURN NEW; END $$`,
      );
      await pool.query(
        `CREATE TRIGGER dawdle BEFORE INSERT ON feed_versions
           FOR EACH ROW EXECUTE FUNCTION dawdle()`,
      );
      const third = start();
      const state = await click("US");
      await until(
        "the publish to be writing",
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event = 'PgSleep'`,
            )
          ).rowCount === 1,
      );
      const stopped = performance.now();
      await third.stop();
      const outlived = Math.round(performance.now() - stopped);
      assert.ok(outlived > 5_000, `the publish took only ${outlived} ms more`);
      assert.equal(await state(), "succeeded");
    } finally {
      for (const child of running) child.kill("SIGKILL");
      await pool.end();
      await dropDatabase(root, name);
      await root.end();
      await rm(storage, { recursive: true, force: true });
    }
  },
);
