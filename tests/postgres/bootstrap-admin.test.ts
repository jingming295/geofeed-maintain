import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import test from "node:test";
import type { Pool } from "pg";
import {
  runBootstrapAdmin,
  bootstrapMarker,
} from "../../src/infra/db/bootstrap-admin";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import {
  hashPlainPassword,
  verifyPlainPassword,
} from "../../src/modules/identity/application/password";

const exec = promisify(execFile);
// This guard runs before any pool is created or any database is written.
const rootConfig = readPostgresConfig(process.env, "test");

const email = "bootstrap.admin@example.test";
const password = "one-time bootstrap password";
// The run reads the first three only. The others belong to the web application
// and the mail worker, and must not be needed here.
const bootstrapNames = [
  "PG_DATABASE_URL",
  "IDENTITY_BOOTSTRAP_EMAIL",
  "IDENTITY_BOOTSTRAP_PASSWORD",
  "IDENTITY_ORIGIN",
  "IDENTITY_MAIL_KEY_ID",
  "IDENTITY_MAIL_KEYS",
];

/** Rebuild the guarded test URL for an owned per-run database. */
function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user),
    secret = encodeURIComponent(rootConfig.password),
    host = rootConfig.host.includes(":")
      ? `[${rootConfig.host}]`
      : rootConfig.host,
    query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

/** Complete bootstrap environment; `null` removes a variable entirely. */
function environment(
  database: string,
  overrides: Record<string, string | null> = {},
): NodeJS.ProcessEnv {
  const values: Record<string, string> = {
    PG_DATABASE_URL: databaseUrl(database),
    IDENTITY_BOOTSTRAP_EMAIL: email,
    IDENTITY_BOOTSTRAP_PASSWORD: password,
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete values[name];
    else values[name] = value;
  }
  // Never inherit a stray bootstrap or database value from the test runner.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of new Set([...bootstrapNames, ...Object.keys(overrides)]))
    if (name in values) env[name] = values[name];
    else delete env[name];
  return env;
}

type CliResult = { code: number; output: string };

async function cli(env: NodeJS.ProcessEnv): Promise<CliResult> {
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      ["--import", "tsx", "scripts/bootstrap-admin.ts"],
      { env, timeout: 60_000 },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const failure = error as {
      code?: unknown;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    assert.ok(!failure.killed, "bootstrap CLI must exit without being killed");
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      output: `${failure.stdout ?? ""}${failure.stderr ?? ""}`,
    };
  }
}

/** Any output path must omit the password and its hash. */
function assertRedacted(output: string): void {
  assert.ok(
    !output.includes(password),
    "bootstrap output must not contain credentials",
  );
  assert.doesNotMatch(output, /\$argon2id\$/);
}

type Database = { name: string; pool: Pool };

async function openDatabase(admin: Pool): Promise<Database> {
  const name = `geofeed_test_bootstrap_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const pool = createPostgresPool(
    readPostgresConfig({ PG_TEST_DATABASE_URL: databaseUrl(name) }, "test"),
  );
  const client = await pool.connect();
  try {
    await migrateConnection(client);
  } catch (error) {
    client.release();
    await pool.end().catch(() => undefined);
    await dropDatabase(admin, name)
      .catch(() => undefined);
    throw error;
  }
  client.release();
  return { name, pool };
}

async function closeDatabase(admin: Pool, database: Database): Promise<void> {
  try {
    await database.pool.end();
  } finally {
    await dropDatabase(admin, database.name);
  }
}

const count = async (pool: Pool, table: string): Promise<number> =>
  (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

test(
  "one-time platform administrator bootstrap (real PostgreSQL, owned databases)",
  { timeout: 300_000 },
  async (t) => {
    const admin = createPostgresPool(rootConfig);
    try {
      const database = await admin.query("SELECT current_database() AS name");
      assert.match(database.rows[0].name, /^geofeed_test_[a-z0-9_]+$/);

      await t.test(
        "first run creates one active, verified admin, marker and audit atomically, and queues no mail",
        async () => {
          const db = await openDatabase(admin);
          try {
            const result = await cli(environment(db.name));
            assert.equal(result.code, 0);
            assertRedacted(result.output);

            const users = (await db.pool.query("SELECT * FROM users")).rows;
            assert.equal(users.length, 1);
            const user = users[0];
            assert.equal(user.email, email);
            assert.equal(user.role, "platform_admin");
            // No mail could reach them: the gateway is set up on a page only a
            // signed-in admin can open (ticket 9).
            assert.equal(user.status, "active");
            assert.ok(user.email_verified_at instanceof Date);
            assert.equal(user.verification_source, "bootstrap");
            assert.equal(user.credential_scheme, "argon2id");
            assert.match(user.password_hash, /^\$argon2id\$/);
            assert.equal(user.deleted_at, null);
            assert.equal(user.auth_version, 1);
            assert.equal(
              await verifyPlainPassword(password, {
                passwordHash: user.password_hash,
                credentialScheme: user.credential_scheme,
              }),
              true,
            );
            // No default password, no MFA exemption, no link in the queue.
            assert.equal(await count(db.pool, "mfa_accounts"), 0);
            assert.equal(await count(db.pool, "mfa_credentials"), 0);
            assert.equal(await count(db.pool, "sessions"), 0);
            assert.equal(await count(db.pool, "identity_tokens"), 0);
            assert.equal(await count(db.pool, "mail_outbox"), 0);

            const markers = (
              await db.pool.query("SELECT * FROM bootstrap_state")
            ).rows;
            assert.deepEqual(
              markers.map((row) => row.name),
              [bootstrapMarker],
            );
            assert.ok(markers[0].completed_at instanceof Date);

            const audit = (
              await db.pool.query("SELECT * FROM identity_audit_events")
            ).rows;
            assert.equal(audit.length, 1);
            assert.equal(audit[0].action, "bootstrap_admin_created");
            assert.equal(audit[0].target_user_id, user.id);
            assert.equal(audit[0].actor_user_id, null);
            assert.deepEqual(audit[0].metadata, {
              marker: bootstrapMarker,
              verification: "email verified by bootstrap",
            });

            assert.match(result.output, new RegExp(email));
            assert.match(
              result.output,
              /sign in, set up two-step verification, then open Settings/,
            );

            // The password signs in at once, but only as far as two-step
            // verification: until that is set up, nothing is open to them.
            const store = new PostgresIdentityStore(db.pool);
            const { token, session } = await new PostgresCredentials(
              db.pool,
              store,
              {
                keys: { active: "unused", keys: {} },
                origin: "https://bootstrap.example.test",
              },
            ).login(email, password, "fixture");
            assert.equal(session.purpose, "password_verified");
            await store.requireCapability(token, "mfa_challenge");
            await assert.rejects(store.requireCapability(token, "admin"), {
              code: "forbidden",
            });
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "repeat run with different values exits 0 without creating, resetting or promoting",
        async () => {
          const db = await openDatabase(admin);
          try {
            assert.equal((await cli(environment(db.name))).code, 0);
            const before = {
              users: (await db.pool.query("SELECT * FROM users")).rows,
              tokens: (await db.pool.query("SELECT * FROM identity_tokens"))
                .rows,
              mails: (await db.pool.query("SELECT * FROM mail_outbox")).rows,
              markers: (await db.pool.query("SELECT * FROM bootstrap_state"))
                .rows,
              audit: (
                await db.pool.query("SELECT * FROM identity_audit_events")
              ).rows,
            };
            const result = await cli(
              environment(db.name, {
                IDENTITY_BOOTSTRAP_EMAIL: "second.attempt@example.test",
                IDENTITY_BOOTSTRAP_PASSWORD: "a completely different password",
              }),
            );
            assert.equal(result.code, 0);
            assert.match(result.output, /already complete/i);
            assertRedacted(result.output);
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM users")).rows,
              before.users,
            );
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM identity_tokens")).rows,
              before.tokens,
            );
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM mail_outbox")).rows,
              before.mails,
            );
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM bootstrap_state")).rows,
              before.markers,
            );
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM identity_audit_events")).rows,
              before.audit,
            );
            // The documented deployment step removes the bootstrap values after
            // success; a redeploy must still exit 0 with the initialized
            // database untouched.
            const stripped = await cli(
              environment(db.name, {
                IDENTITY_BOOTSTRAP_EMAIL: null,
                IDENTITY_BOOTSTRAP_PASSWORD: null,
              }),
            );
            assert.equal(stripped.code, 0);
            assert.match(stripped.output, /already complete/i);
            assertRedacted(stripped.output);
            assert.deepEqual(
              (await db.pool.query("SELECT * FROM users")).rows,
              before.users,
            );
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "bootstrap email owned by an existing user aborts without any write",
        async () => {
          const db = await openDatabase(admin);
          try {
            const existing = randomUUID();
            await db.pool.query(
              "INSERT INTO users(id,email,password_hash,credential_scheme,role,status,email_verified_at,verification_source) VALUES($1,$2,$3,'argon2id','user','active',clock_timestamp(),'email')",
              [existing, email, await hashPlainPassword("existing account")],
            );
            const before = (
              await db.pool.query("SELECT * FROM users WHERE id=$1", [existing])
            ).rows[0];
            const result = await cli(environment(db.name));
            assert.notEqual(result.code, 0);
            assert.match(
              result.output,
              /already belongs to an existing account/,
            );
            assertRedacted(result.output);
            assert.deepEqual(
              (
                await db.pool.query("SELECT * FROM users WHERE id=$1", [
                  existing,
                ])
              ).rows[0],
              before,
            );
            assert.equal(await count(db.pool, "users"), 1);
            assert.equal(await count(db.pool, "identity_tokens"), 0);
            assert.equal(await count(db.pool, "mail_outbox"), 0);
            assert.equal(await count(db.pool, "bootstrap_state"), 0);
            assert.equal(await count(db.pool, "identity_audit_events"), 0);
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "existing platform administrator without a marker aborts without any write",
        async () => {
          const db = await openDatabase(admin);
          try {
            const existing = randomUUID();
            await db.pool.query(
              "INSERT INTO users(id,email,password_hash,credential_scheme,role,status) VALUES($1,'prior.admin@example.test',$2,'argon2id','platform_admin','pending')",
              [existing, await hashPlainPassword("prior administrator")],
            );
            const before = (
              await db.pool.query("SELECT * FROM users WHERE id=$1", [existing])
            ).rows[0];
            const result = await cli(environment(db.name));
            assert.notEqual(result.code, 0);
            assert.match(
              result.output,
              /A platform administrator already exists/,
            );
            assertRedacted(result.output);
            assert.deepEqual(
              (
                await db.pool.query("SELECT * FROM users WHERE id=$1", [
                  existing,
                ])
              ).rows[0],
              before,
            );
            assert.equal(await count(db.pool, "users"), 1);
            assert.equal(await count(db.pool, "identity_tokens"), 0);
            assert.equal(await count(db.pool, "mail_outbox"), 0);
            assert.equal(await count(db.pool, "bootstrap_state"), 0);
            assert.equal(await count(db.pool, "identity_audit_events"), 0);
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "missing or invalid values fail before any write and name the input",
        async () => {
          const db = await openDatabase(admin);
          try {
            const cases: [Record<string, string | null>, RegExp][] = [
              [{ PG_DATABASE_URL: null }, /PG_DATABASE_URL is required/],
              [
                { IDENTITY_BOOTSTRAP_EMAIL: null },
                /IDENTITY_BOOTSTRAP_EMAIL is required/,
              ],
              [
                { IDENTITY_BOOTSTRAP_PASSWORD: null },
                /IDENTITY_BOOTSTRAP_PASSWORD is required/,
              ],
              [
                { IDENTITY_BOOTSTRAP_EMAIL: "not-an-email" },
                /IDENTITY_BOOTSTRAP_EMAIL must be a valid email address/,
              ],
              [
                { IDENTITY_BOOTSTRAP_PASSWORD: "too short" },
                /IDENTITY_BOOTSTRAP_PASSWORD must be 12 to 128 characters/,
              ],
            ];
            for (const [overrides, expected] of cases) {
              const result = await cli(environment(db.name, overrides));
              assert.notEqual(result.code, 0, JSON.stringify(overrides));
              assert.match(result.output, expected);
              assertRedacted(result.output);
            }
            assert.equal(await count(db.pool, "users"), 0);
            assert.equal(await count(db.pool, "identity_tokens"), 0);
            assert.equal(await count(db.pool, "mail_outbox"), 0);
            assert.equal(await count(db.pool, "bootstrap_state"), 0);
            assert.equal(await count(db.pool, "identity_audit_events"), 0);
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "unmigrated database fails closed with migrate guidance",
        async () => {
          const name = `geofeed_test_bootstrap_${randomUUID().replaceAll("-", "")}`;
          await admin.query(`CREATE DATABASE "${name}"`);
          try {
            const result = await cli(environment(name));
            assert.notEqual(result.code, 0);
            assert.match(result.output, /pg:migrate/);
            assertRedacted(result.output);
          } finally {
            await dropDatabase(admin, name);
          }
        },
      );

      await t.test(
        "the origin and the mail keys are not read: wrong ones change nothing, in production as well",
        async () => {
          const db = await openDatabase(admin);
          try {
            const result = await cli(
              environment(db.name, {
                IDENTITY_ORIGIN: "not an origin",
                IDENTITY_MAIL_KEY_ID: "missing",
                IDENTITY_MAIL_KEYS: "not json",
                NODE_ENV: "production",
              }),
            );
            assert.equal(result.code, 0, result.output);
            assertRedacted(result.output);
            assert.deepEqual(
              (
                await db.pool.query(
                  "SELECT status, verification_source FROM users",
                )
              ).rows,
              [{ status: "active", verification_source: "bootstrap" }],
            );
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "a disabled or soft-deleted platform administrator still blocks initialization",
        async () => {
          for (const state of ["disabled", "deleted"] as const) {
            const db = await openDatabase(admin);
            try {
              const existing = randomUUID();
              const hash = await hashPlainPassword("prior administrator");
              if (state === "disabled") {
                await db.pool.query(
                  "INSERT INTO users(id,email,password_hash,credential_scheme,role,status) VALUES($1,$2,$3,'argon2id','platform_admin','disabled')",
                  [existing, "disabled.admin@example.test", hash],
                );
              } else {
                await db.pool.query(
                  "INSERT INTO users(id,email,password_hash,credential_scheme,role,status,deleted_at) VALUES($1,$2,$3,'argon2id','platform_admin','active',clock_timestamp())",
                  [existing, "deleted.admin@example.test", hash],
                );
              }
              const before = (
                await db.pool.query("SELECT * FROM users WHERE id=$1", [
                  existing,
                ])
              ).rows[0];
              const result = await cli(environment(db.name));
              assert.notEqual(result.code, 0, state);
              assert.match(
                result.output,
                /A platform administrator already exists/,
              );
              assertRedacted(result.output);
              assert.deepEqual(
                (
                  await db.pool.query("SELECT * FROM users WHERE id=$1", [
                    existing,
                  ])
                ).rows[0],
                before,
              );
              assert.equal(await count(db.pool, "users"), 1);
              assert.equal(await count(db.pool, "bootstrap_state"), 0);
              assert.equal(await count(db.pool, "identity_tokens"), 0);
              assert.equal(await count(db.pool, "mail_outbox"), 0);
              assert.equal(await count(db.pool, "identity_audit_events"), 0);
            } finally {
              await closeDatabase(admin, db);
            }
          }
        },
      );

      await t.test(
        "two concurrent processes produce exactly one admin and one marker",
        async () => {
          const db = await openDatabase(admin);
          try {
            const [first, second] = await Promise.all([
              cli(environment(db.name)),
              cli(environment(db.name)),
            ]);
            // The loser of the advisory lock sees the marker and reports the
            // documented already-initialized path, which exits 0.
            assert.equal(first.code, 0, first.output);
            assert.equal(second.code, 0, second.output);
            assert.ok(
              [first.output, second.output].some((output) =>
                /already complete/i.test(output),
              ),
              "the losing run must report the initialized state",
            );
            for (const result of [first, second]) assertRedacted(result.output);
            assert.equal(
              (
                await db.pool.query(
                  "SELECT count(*)::int AS n FROM users WHERE role='platform_admin'",
                )
              ).rows[0].n,
              1,
            );
            assert.equal(await count(db.pool, "users"), 1);
            assert.equal(await count(db.pool, "bootstrap_state"), 1);
            assert.equal(await count(db.pool, "identity_tokens"), 0);
            assert.equal(await count(db.pool, "mail_outbox"), 0);
            assert.equal(await count(db.pool, "identity_audit_events"), 1);
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );

      await t.test(
        "in-process search path keeps library runs inside the named schema",
        async () => {
          const db = await openDatabase(admin);
          try {
            const schema = `bootstrap_schema_${randomUUID().replaceAll("-", "")}`,
              client = await db.pool.connect();
            try {
              await db.pool.query(`CREATE SCHEMA "${schema}"`);
              await migrateConnection(client, schema);
            } finally {
              client.release();
            }
            const result = await runBootstrapAdmin(environment(db.name), {
              searchPath: schema,
            });
            assert.deepEqual(result, { status: "created", email });
            // Every bootstrap table must stay out of the untouched public schema.
            for (const [table, rows] of [
              ["users", 1],
              ["bootstrap_state", 1],
              ["identity_audit_events", 1],
              ["identity_tokens", 0],
              ["mail_outbox", 0],
            ] as const) {
              assert.equal(await count(db.pool, `public.${table}`), 0, table);
              assert.equal(
                (
                  await db.pool.query(
                    `SELECT count(*)::int AS n FROM "${schema}"."${table}"`,
                  )
                ).rows[0].n,
                rows,
                table,
              );
            }
          } finally {
            await closeDatabase(admin, db);
          }
        },
      );
    } finally {
      await admin.end();
    }
  },
);
