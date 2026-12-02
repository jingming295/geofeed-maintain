import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  createPostgresDatabase,
  createPostgresPool,
} from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { userAsns } from "../../src/infra/db/schema";

const exec = promisify(execFile);

async function cliFailure(value?: string) {
  const env = { ...process.env };
  delete env.PG_DATABASE_URL;
  if (value !== undefined) env.PG_DATABASE_URL = value;
  try {
    await exec(process.execPath, ["--import", "tsx", "scripts/pg-migrate.ts"], {
      env,
      timeout: 15_000,
    });
    assert.fail("CLI unexpectedly succeeded");
  } catch (error) {
    const result = error as {
      code: unknown;
      stdout: string;
      stderr: string;
      killed?: boolean;
    };
    assert.equal(result.code, 1);
    assert.ok(!result.killed, "CLI must exit without being killed");
    assert.doesNotMatch(result.stdout + result.stderr, /sentinel-secret/);
    return result.stderr;
  }
}

// This guard executes before creating a pool or issuing any database writes.
const config = readPostgresConfig(process.env, "test");

test(
  "PostgreSQL foundation (real server, isolated schema)",
  { timeout: 90_000 },
  async (t) => {
    const pool = createPostgresPool(config);
    const schema = `geofeed_run_${randomUUID().replaceAll("-", "")}`;
    const target = quoteSchema(schema);
    let created = false;
    const client = await pool.connect().catch(async (error) => {
      await pool.end();
      throw error;
    });
    const query = (text: string, values: unknown[] = []) =>
      client.query(text, values);
    const reject = async (text: string, values: unknown[], code: string) => {
      await assert.rejects(query(text, values), (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        return true;
      });
    };
    try {
      const version = await query("SHOW server_version");
      t.diagnostic(
        `Actual PostgreSQL server_version: ${version.rows[0].server_version}`,
      );
      const database = await query("SELECT current_database() AS name");
      assert.match(database.rows[0].name, /^geofeed_test_[a-z0-9_]+$/);
      await query(`CREATE SCHEMA ${target}`);
      created = true;
      await query(`SET search_path TO ${target}`);

      await t.test(
        "migration applies once, second and concurrent runs preserve schema/journal",
        async () => {
          const concurrent = await pool.connect();
          try {
            const results = await Promise.allSettled([
              migrateConnection(client, schema),
              migrateConnection(concurrent, schema),
            ]);
            for (const result of results) {
              if (result.status === "rejected") throw result.reason;
            }
          } finally {
            concurrent.release(true);
          }
          const before = await query(
            "SELECT * FROM __drizzle_migrations ORDER BY id",
          );
          assert.equal(
            before.rowCount,
            readMigrationFiles({ migrationsFolder: "drizzle" }).length,
          );
          const relations = await query(
            "SELECT oid, relname FROM pg_class WHERE relnamespace = $1::regnamespace ORDER BY oid",
            [schema],
          );
          await migrateConnection(client, schema);
          const other = await pool.connect();
          try {
            await Promise.all([
              migrateConnection(client, schema),
              migrateConnection(other, schema),
            ]);
          } finally {
            other.release(true);
          }
          assert.deepEqual(
            (await query("SELECT * FROM __drizzle_migrations ORDER BY id"))
              .rows,
            before.rows,
          );
          assert.deepEqual(
            (
              await query(
                "SELECT oid, relname FROM pg_class WHERE relnamespace = $1::regnamespace ORDER BY oid",
                [schema],
              )
            ).rows,
            relations.rows,
          );
          const references = await query(
            `SELECT DISTINCT n.nspname FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE c.connamespace = $1::regnamespace AND c.contype = 'f'`,
            [schema],
          );
          assert.deepEqual(references.rows, [{ nspname: schema }]);
        },
      );

      await t.test(
        "failed migration rolls back DDL and journal on the same connection",
        async () => {
          const folder = await mkdtemp(join(tmpdir(), "geofeed-migration-"));
          try {
            await mkdir(join(folder, "meta"));
            await writeFile(
              join(folder, "meta/_journal.json"),
              JSON.stringify({
                entries: [
                  { idx: 0, when: 1, tag: "0000_failure", breakpoints: true },
                ],
              }),
            );
            await writeFile(
              join(folder, "0000_failure.sql"),
              "CREATE TABLE rollback_probe (id integer);--> statement-breakpoint\nSELECT 1 / 0;",
            );
            // Temporarily move the existing journal within this owned schema so the
            // failing fixture starts with no history; restore it after rollback.
            await query(
              "ALTER TABLE __drizzle_migrations RENAME TO saved_journal",
            );
            try {
              await assert.rejects(
                migrateConnection(client, schema, folder),
                (e: unknown) => (e as { code: string }).code === "22012",
              );
              assert.equal(
                (await query("SELECT to_regclass('rollback_probe') AS name"))
                  .rows[0].name,
                null,
              );
              assert.equal(
                (
                  await query(
                    "SELECT to_regclass('__drizzle_migrations') AS name",
                  )
                ).rows[0].name,
                null,
              );
            } finally {
              await query(
                "ALTER TABLE saved_journal RENAME TO __drizzle_migrations",
              );
            }
          } finally {
            await rm(folder, { recursive: true, force: true });
          }
        },
      );

      const a = randomUUID();
      const b = randomUUID();
      await query(
        "INSERT INTO users (id, email, password_hash, credential_scheme) VALUES ($1, 'a@example.test', 'fixture-only', 'argon2id'), ($2, 'b@example.test', 'fixture-only', 'legacy_double_sha256')",
        [a, b],
      );
      const asnA = randomUUID();
      const asnB = randomUUID();

      await t.test(
        "normalized identity, explicit credential scheme and verification provenance",
        async () => {
          for (const email of [" A@example.test ", "A@example.test", ""]) {
            await reject(
              "INSERT INTO users (email, password_hash, credential_scheme) VALUES ($1, 'fixture', 'argon2id')",
              [email],
              "23514",
            );
          }
          await reject(
            "INSERT INTO users (email, password_hash, credential_scheme) VALUES ('a@example.test', 'fixture', 'argon2id')",
            [],
            "23505",
          );
          await reject(
            "UPDATE users SET credential_scheme = 'unknown' WHERE id = $1",
            [a],
            "23514",
          );
          await reject(
            "UPDATE users SET email_verified_at = now() WHERE id = $1",
            [a],
            "23514",
          );
          await reject(
            "UPDATE users SET verification_source = 'migration' WHERE id = $1",
            [a],
            "23514",
          );
          await query(
            "UPDATE users SET email_verified_at = now(), verification_source = 'migration' WHERE id = $1",
            [b],
          );
          const row = (
            await query(
              "SELECT role, status, auth_version, email_verified_at FROM users WHERE id = $1",
              [b],
            )
          ).rows[0];
          assert.equal(row.role, "user");
          assert.equal(row.status, "pending");
          assert.equal(row.auth_version, 1);
          assert.ok(row.email_verified_at instanceof Date);
          assert.equal((await query("SHOW timezone")).rows[0].TimeZone, "UTC");
        },
      );

      await t.test(
        "same ASN across users accepted; same owner including soft deletion rejected",
        async () => {
          await query(
            "INSERT INTO user_asns (id, user_id, as_number) VALUES ($1, $2, 64500), ($3, $4, 64500)",
            [asnA, a, asnB, b],
          );
          await reject(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64500)",
            [a],
            "23505",
          );
          const before = (
            await query("SELECT public_id FROM user_asns WHERE id = $1", [asnA])
          ).rows[0];
          assert.match(before.public_id, /^f_[0-9a-f-]{36}$/);
          assert.notEqual(
            before.public_id,
            (
              await query("SELECT public_id FROM user_asns WHERE id = $1", [
                asnB,
              ])
            ).rows[0].public_id,
          );
          await query("UPDATE user_asns SET deleted_at = now() WHERE id = $1", [
            asnA,
          ]);
          await reject(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64500)",
            [a],
            "23505",
          );
          await query(
            "UPDATE user_asns SET deleted_at = NULL, revision = revision + 1 WHERE id = $1",
            [asnA],
          );
          assert.deepEqual(
            (
              await query("SELECT public_id FROM user_asns WHERE id = $1", [
                asnA,
              ])
            ).rows[0],
            before,
          );
          await reject("DELETE FROM users WHERE id = $1", [a], "23503");
        },
      );

      await t.test(
        "ASN uint32 maximum round trips as a JS number; invalid values rejected",
        async () => {
          const db = createPostgresDatabase(client);
          const [inserted] = await db
            .insert(userAsns)
            .values({ userId: a, asNumber: 4294967295 })
            .returning();
          const [selected] = await db
            .select()
            .from(userAsns)
            .where(eq(userAsns.id, inserted.id));
          assert.equal(selected.asNumber, 4294967295);
          assert.equal(typeof selected.asNumber, "number");
          for (const value of ["0", "-1", "4294967296"]) {
            await reject(
              "INSERT INTO user_asns (user_id, as_number) VALUES ($1, $2)",
              [a, value],
              "23514",
            );
          }
          await reject(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1, $2)",
            [a, "1.5"],
            "22P02",
          );
        },
      );

      const prefixA = randomUUID();
      await t.test(
        "native CIDR canonicalizes IPv6 and uniqueness is per UserASN",
        async () => {
          await query(
            "INSERT INTO prefixes (id, user_id, user_asn_id, canonical_cidr) VALUES ($1, $2, $3, '2001:0db8:0000::/48')",
            [prefixA, a, asnA],
          );
          assert.equal(
            (
              await query("SELECT canonical_cidr FROM prefixes WHERE id = $1", [
                prefixA,
              ])
            ).rows[0].canonical_cidr,
            "2001:db8::/48",
          );
          await reject(
            "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1, $2, '2001:db8::/48')",
            [a, asnA],
            "23505",
          );
          await query(
            "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1, $2, '2001:db8::/48')",
            [b, asnB],
          );
          await reject(
            "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1, $2, '192.0.2.1/24')",
            [a, asnA],
            "22P02",
          );
          await reject("DELETE FROM user_asns WHERE id = $1", [asnA], "23503");
        },
      );

      await query(
        "INSERT INTO countries VALUES ('US', 'United States'), ('CA', 'Canada')",
      );
      await query(
        "INSERT INTO subdivisions VALUES ('US', 'US-CA', 'California'), ('US', 'US-NY', 'New York'), ('CA', 'CA-ON', 'Ontario')",
      );
      const cityA = randomUUID();
      const cityB = randomUUID();
      const cityOther = randomUUID();
      const cityNoSubdivision = randomUUID();
      const zipA = randomUUID();
      const zipB = randomUUID();
      const zipCountryOnly = randomUUID();
      await query(
        "INSERT INTO cities (id, user_id, country_code, subdivision_code, name) VALUES ($1, $2, 'US', 'US-CA', 'A'), ($3, $4, 'US', 'US-CA', 'B'), ($5, $2, 'US', 'US-CA', 'Other'), ($6, $2, 'US', NULL, 'No subdivision')",
        [cityA, a, cityB, b, cityOther, cityNoSubdivision],
      );
      await query(
        "INSERT INTO zipcodes (id, user_id, country_code, subdivision_code, city_id, code) VALUES ($1, $2, 'US', 'US-CA', $3, '90000'), ($4, $5, 'US', 'US-CA', $6, '90000'), ($7, $2, 'US', NULL, NULL, 'country-only')",
        [zipA, a, cityA, zipB, b, cityB, zipCountryOnly],
      );

      await t.test(
        "direct SQL cannot cross owners through ASN, city or zipcode",
        async () => {
          await reject(
            "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1, $2, '192.0.2.0/24')",
            [b, asnA],
            "23503",
          );
          await reject(
            "UPDATE prefixes SET country_code = 'US', subdivision_code = 'US-CA', city_id = $1 WHERE id = $2",
            [cityB, prefixA],
            "23503",
          );
          await reject(
            "UPDATE prefixes SET country_code = 'US', subdivision_code = 'US-CA', city_id = $1, zipcode_id = $2 WHERE id = $3",
            [cityA, zipB, prefixA],
            "23503",
          );
          await reject(
            "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1, 'US', 'US-CA', $2, 'bad')",
            [a, cityB],
            "23503",
          );
        },
      );

      await t.test(
        "geographic hierarchy rejects mismatches, including NULL bypasses",
        async () => {
          await reject(
            "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, 'CA', 'US-CA', 'bad')",
            [a],
            "23503",
          );
          await reject(
            "INSERT INTO zipcodes (user_id, country_code, city_id, code) VALUES ($1, 'US', $2, 'bad')",
            [a, cityA],
            "23503",
          );
          await reject(
            "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1, 'CA', 'CA-ON', $2, 'bad')",
            [a, cityA],
            "23503",
          );
          const mismatches: [string, unknown[], string][] = [
            ["country_code = 'CA', subdivision_code = 'US-CA'", [], "23503"],
            ["subdivision_code = 'US-CA'", [], "23514"],
            ["city_id = $2", [cityA], "23514"],
            ["zipcode_id = $2", [zipA], "23514"],
            ["country_code = 'US', city_id = $2", [cityA], "23503"],
            [
              "country_code = 'US', subdivision_code = 'US-NY', city_id = $2",
              [cityA],
              "23503",
            ],
            [
              "country_code = 'CA', subdivision_code = 'CA-ON', city_id = $2",
              [cityA],
              "23503",
            ],
            [
              "country_code = 'US', subdivision_code = 'US-CA', zipcode_id = $2",
              [zipA],
              "23503",
            ],
            [
              "country_code = 'US', subdivision_code = 'US-CA', city_id = $2, zipcode_id = $3",
              [cityOther, zipA],
              "23503",
            ],
          ];
          for (const [set, values, code] of mismatches) {
            await reject(
              `UPDATE prefixes SET ${set} WHERE id = $1`,
              [prefixA, ...values],
              code,
            );
          }
          // Each nullable level is supported when its referenced record agrees.
          await query("UPDATE prefixes SET country_code = 'US' WHERE id = $1", [
            prefixA,
          ]);
          await query("UPDATE prefixes SET zipcode_id = $2 WHERE id = $1", [
            prefixA,
            zipCountryOnly,
          ]);
          await query(
            "UPDATE prefixes SET zipcode_id = NULL, city_id = $2 WHERE id = $1",
            [prefixA, cityNoSubdivision],
          );
          await query(
            "UPDATE prefixes SET city_id = NULL, subdivision_code = 'US-CA' WHERE id = $1",
            [prefixA],
          );
          await query(
            "UPDATE prefixes SET city_id = $2, zipcode_id = $3 WHERE id = $1",
            [prefixA, cityA, zipA],
          );
          assert.equal(
            (
              await query("SELECT zipcode_id FROM prefixes WHERE id = $1", [
                prefixA,
              ])
            ).rows[0].zipcode_id,
            zipA,
          );
        },
      );

      await t.test(
        "constraint failure rolls back the entire annotation transaction",
        async () => {
          const before = (
            await query("SELECT * FROM prefixes WHERE id = $1", [prefixA])
          ).rows[0];
          await query("BEGIN");
          try {
            await query(
              "UPDATE prefixes SET country_code = NULL, subdivision_code = NULL, city_id = NULL, zipcode_id = NULL WHERE id = $1",
              [prefixA],
            );
            await reject(
              "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64500)",
              [a],
              "23505",
            );
          } finally {
            await query("ROLLBACK");
          }
          assert.deepEqual(
            (await query("SELECT * FROM prefixes WHERE id = $1", [prefixA]))
              .rows[0],
            before,
          );
        },
      );

      await t.test(
        "withdrawal and reappearance keep identity and location annotation",
        async () => {
          const before = (
            await query("SELECT * FROM prefixes WHERE id = $1", [prefixA])
          ).rows[0];
          await query(
            "UPDATE prefixes SET route_active = false WHERE id = $1",
            [prefixA],
          );
          assert.deepEqual(
            (await query("SELECT * FROM prefixes WHERE id = $1", [prefixA]))
              .rows[0],
            { ...before, route_active: false },
          );
          await query("UPDATE prefixes SET route_active = true WHERE id = $1", [
            prefixA,
          ]);
          assert.deepEqual(
            (await query("SELECT * FROM prefixes WHERE id = $1", [prefixA]))
              .rows[0],
            before,
          );
        },
      );

      await t.test(
        "explicit URL fields ignore ambient PG connection and SSL variables",
        async () => {
          const overrides = {
            PGPORT: "1",
            PGSSLMODE: "no-verify",
            PGPASSWORD: "sentinel-secret",
            PGHOST: "wrong.invalid",
            PGUSER: "wrong",
            PGDATABASE: "production",
            PGSSLNEGOTIATION: "direct",
          };
          const saved = Object.fromEntries(
            Object.keys(overrides).map((k) => [k, process.env[k]]),
          );
          Object.assign(process.env, overrides);
          const explicitPool = createPostgresPool(config);
          try {
            const parsed = readPostgresConfig({
              PG_DATABASE_URL: "postgres://u@localhost/geofeed_dev",
            });
            assert.equal(parsed.port, 5432);
            assert.equal(parsed.ssl, false);
            assert.equal(parsed.password, "");
            const checkPool = createPostgresPool(parsed);
            try {
              const c = new Client(checkPool.options);
              assert.equal(c.port, 5432);
              assert.equal(c.ssl, false);
              assert.equal(c.host, "localhost");
              assert.equal(c.user, "u");
              assert.equal(c.database, "geofeed_dev");
              assert.equal(typeof c.password, "function");
              assert.equal(await (c.password as unknown as () => string)(), "");
            } finally {
              await checkPool.end();
            }
            const tls = readPostgresConfig({
              PG_DATABASE_URL:
                "postgres://u@localhost/geofeed_dev?sslmode=verify-full",
            });
            assert.deepEqual(tls.ssl, { rejectUnauthorized: true });
            const actual = await explicitPool.query(
              "SELECT current_database() AS name",
            );
            assert.equal(actual.rows[0].name, config.database);
          } finally {
            await explicitPool.end();
            for (const [key, value] of Object.entries(saved)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }
        },
      );

      await t.test(
        "established migration disconnect exits with redacted error and releases transaction lock",
        async () => {
          // Block the real migration CLI before DDL; terminate only its identified
          // backend inside our dedicated test database. No public schema changes.
          await query(
            "SELECT pg_advisory_lock(194734, hashtext(current_database() || ':public'))",
          );
          const child = execFile(
            process.execPath,
            ["--import", "tsx", "scripts/pg-migrate.ts"],
            {
              env: { ...process.env, PG_DATABASE_URL: config.connectionString },
              timeout: 15_000,
            },
          );
          let output = "";
          child.stdout?.on("data", (chunk) => {
            output += chunk;
          });
          child.stderr?.on("data", (chunk) => {
            output += chunk;
          });
          const closed = new Promise<number | null>((resolve) => {
            child.on("error", () => {});
            child.once("close", (code) => resolve(code));
          });
          let pid: number | undefined;
          try {
            const until = Date.now() + 4_000;
            while (Date.now() < until) {
              const waiting = await query(`SELECT pid FROM pg_stat_activity
                WHERE datname = current_database() AND application_name = 'geofeed'
                AND pid <> pg_backend_pid() AND wait_event = 'advisory'
                AND query LIKE 'SELECT pg_advisory_xact_lock(194734,%'`);
              if (waiting.rows.length === 1) {
                pid = waiting.rows[0].pid;
                break;
              }
              await delay(50);
            }
            assert.ok(
              pid,
              "CLI must establish a backend and wait on the migration lock",
            );
            await query("SELECT pg_terminate_backend($1)", [pid]);
            assert.equal(await closed, 1);
            assert.match(output, /PostgreSQL operation failed/);
            assert.doesNotMatch(
              output,
              /Unhandled|node:events|terminating connection|at .*\.ts|sentinel-secret/,
            );
          } finally {
            // Even if discovery/assertions fail, never release the barrier while
            // our child could still proceed with a public-schema migration.
            child.kill();
            await closed;
            await query(
              "SELECT pg_advisory_unlock(194734, hashtext(current_database() || ':public'))",
            );
          }
          assert.equal(
            (
              await query(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1",
                [pid],
              )
            ).rows[0].n,
            0,
          );
        },
      );

      await t.test(
        "test URL guard refuses missing, production and query override connections",
        () => {
          for (const env of [
            {
              PG_TEST_DATABASE_URL:
                "postgres://u:sentinel-secret@localhost/geofeed_test_safe?sslmode=verify-full&sslmode=no-verify",
            },
            {
              PG_TEST_DATABASE_URL:
                "postgres://u:sentinel-secret@localhost/geofeed_test_safe?sslmode=disable&sslmode=disable",
            },
            {},
            { PG_DATABASE_URL: config.connectionString },
            {
              PG_TEST_DATABASE_URL:
                "postgres://u:sentinel-secret@localhost/production",
            },
            {
              PG_TEST_DATABASE_URL:
                "postgres://u:sentinel-secret@localhost/geofeed_test_safe?dbname=production",
            },
            {
              PG_TEST_DATABASE_URL:
                "postgres://u:sentinel-secret@localhost/geofeed_test_safe?options=-csearch_path=public",
            },
          ]) {
            assert.throws(
              () => readPostgresConfig(env, "test"),
              (e: unknown) => {
                assert.doesNotMatch(String(e), /sentinel-secret/);
                return true;
              },
            );
          }
        },
      );

      await t.test(
        "CLI fails promptly for missing, malformed and unresponsive connections without secrets",
        async () => {
          assert.match(await cliFailure(), /PG_DATABASE_URL is required/);
          assert.match(
            await cliFailure("invalid:sentinel-secret"),
            /PG_DATABASE_URL/,
          );
          // A local listener that never speaks PostgreSQL deterministically checks
          // connection timeout and pool shutdown, independent of external networks.
          const sockets = new Set<import("node:net").Socket>();
          const server = createServer((socket) => {
            sockets.add(socket);
            socket.on("close", () => sockets.delete(socket));
          });
          await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
          );
          const address = server.address() as import("node:net").AddressInfo;
          try {
            assert.match(
              await cliFailure(
                `postgres://u:sentinel-secret@127.0.0.1:${address.port}/geofeed_test_cli`,
              ),
              /PostgreSQL/,
            );
          } finally {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            );
          }
          assert.match(
            await cliFailure(
              `postgres://u:sentinel-secret@127.0.0.1:${address.port}/geofeed_test_cli`,
            ),
            /refused the connection/,
          );
        },
      );
    } finally {
      try {
        await query("ROLLBACK");
        if (created) await query(`DROP SCHEMA ${target} CASCADE`);
      } finally {
        client.release(true);
        await pool.end();
      }
    }
  },
);
