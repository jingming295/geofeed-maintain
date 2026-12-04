import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { hash } from "@node-rs/argon2";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { migrateConnection } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  MigrationImportError,
  runMigrationImport,
  type ImportReport,
} from "../../src/infra/migration/import";
import {
  passwordOptions,
  verifyPlainPassword,
} from "../../src/modules/identity/application/password";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { testSchema, waitsForApply } from "./catalog-fixture";

const exec = promisify(execFile);
// This guard runs before any pool is created or any database is written.
const rootConfig = readPostgresConfig(process.env, "test");

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

// The legacy scheme `verifyPlainPassword` knows: sha256(sha256(plain) + salt).
const legacySalt = "m/tK+e3N:Pdn:SIwo4CN";
const legacyHash = (plain: string) =>
  createHash("sha256")
    .update(sha256(plain) + legacySalt, "utf8")
    .digest("hex");
const unknownHash = "scrypt$16384$8$1$c2FsdA$not-a-known-scheme";

const cleanPassword = "clean account password";
const secondPassword = "second account password";
const inactivePassword = "inactive account password";

/** Rebuild the guarded test URL for one database name. */
function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user),
    secret = encodeURIComponent(rootConfig.password),
    host = rootConfig.host.includes(":")
      ? `[${rootConfig.host}]`
      : rootConfig.host,
    query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

/**
 * A real legacy copy: the dictionary tables carry the columns the import reads,
 * the AS numbers are TEXT like the old schema, and the rows below cover every
 * row of the story's matrix.
 *
 *   Users    1 clean, 2 Argon2 (the old scheme), 3+4 one address (case and
 *            spaces), 5 unknown hash, 6 disabled, 7 malformed address, 8 already
 *            in the target, 9 whose records collide, 10 whose records point
 *            nowhere
 *   ASNs     1+2 clean, 3 soft-deleted, 4 inactive, 5 the same number in another
 *            account, 6 non-numeric, 7+8 one number in one account, 9 owner
 *            missing, 10 under the disabled account, 11 under a skipped account,
 *            12 clean, 13 under the account that already exists in the target
 *   Prefixes bare, fully annotated, annotated for a second account, host bits,
 *            missing dictionary row, under a retired record (twice), retired
 *            itself (twice), duplicate CIDR (twice), city without country,
 *            record missing, hierarchy mismatch, city with no country at all,
 *            a zipcode from another city, one under the disabled account, and
 *            one under the account that already exists in the target
 */
function legacyRows(db: DatabaseSync, argonHash: string): void {
  const user = db.prepare(
    "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
  );
  user.run(1, "clean@example.test", legacyHash(cleanPassword), 1);
  user.run(2, "second@example.test", argonHash, 1);
  user.run(3, "Dup@Example.test ", legacyHash("duplicate one"), 1);
  user.run(4, " dup@example.test", legacyHash("duplicate two"), 1);
  user.run(5, "unknown@example.test", unknownHash, 1);
  user.run(6, "inactive@example.test", legacyHash(inactivePassword), 0);
  user.run(7, "not-an-address", legacyHash("malformed address"), 1);
  user.run(8, "existing@example.test", legacyHash("existing account"), 1);
  user.run(9, "dupes@example.test", legacyHash("duplicate records"), 1);
  user.run(10, "orphans@example.test", legacyHash("orphan records"), 1);

  const asn = db.prepare(
    "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(?,?,?,?,?)",
  );
  asn.run(1, "64500", 1, 1, 0);
  asn.run(2, "64501", 1, 1, 0);
  asn.run(3, "64502", 1, 1, 1);
  asn.run(4, "64503", 1, 0, 0);
  asn.run(5, "64500", 2, 1, 0);
  asn.run(6, "abc", 1, 1, 0);
  asn.run(7, "64600", 9, 1, 0);
  asn.run(8, "64600", 9, 1, 0);
  asn.run(9, "64530", 999, 1, 0);
  asn.run(10, "64520", 6, 1, 0);
  asn.run(11, "64540", 7, 1, 0);
  asn.run(12, "64560", 10, 1, 0);
  asn.run(13, "64570", 8, 1, 0);

  const prefix = db.prepare(
    "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  prefix.run(1, "192.0.2.0/24", 1, 1, 1, 1, 1, 1, 0);
  prefix.run(2, "198.51.100.0/24", 1, null, null, null, null, 1, 0);
  prefix.run(3, "2001:db8::/32", 5, 1, 1, 1, 1, 1, 0);
  prefix.run(4, "10.0.0.1/8", 1, null, null, null, null, 1, 0);
  prefix.run(5, "172.16.0.0/12", 1, 99, null, null, null, 1, 0);
  prefix.run(6, "172.17.0.0/16", 3, null, null, null, null, 1, 0);
  prefix.run(7, "172.18.0.0/16", 4, null, null, null, null, 1, 0);
  prefix.run(8, "172.19.0.0/16", 1, null, null, null, null, 1, 1);
  prefix.run(9, "172.20.0.0/16", 1, null, null, null, null, 0, 0);
  prefix.run(10, "198.18.0.0/15", 12, null, null, null, null, 1, 0);
  prefix.run(11, "198.18.0.0/15", 12, null, null, null, null, 1, 0);
  prefix.run(12, "203.0.113.0/24", 1, null, null, 1, null, 1, 0);
  prefix.run(13, "172.21.0.0/16", 777, null, null, null, null, 1, 0);
  prefix.run(14, "203.0.114.0/24", 5, 2, 2, 1, null, 1, 0);
  prefix.run(15, "203.0.115.0/24", 2, 1, 1, 3, null, 1, 0);
  prefix.run(16, "203.0.116.0/24", 1, 1, 1, 1, 2, 1, 0);
  // Under the disabled account: the preflight calls it an orphan of an inactive
  // owner, and the import brings it across anyway.
  prefix.run(17, "203.0.118.0/24", 10, null, null, null, null, 1, 0);
  // Under the account that already exists in the target: neither this prefix nor
  // its record can be imported, and both are reported by legacy id.
  prefix.run(18, "203.0.119.0/24", 13, null, null, null, null, 1, 0);

  // 1 US/California, 2 DE/Bavaria. A city hangs off its subdivision, which is
  // how the old app wrote a city with a province; city 3 has no country at all.
  db.exec(
    "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'US','United States',0),(2,'DE','Germany',0),(3,'FR','France',1)",
  );
  db.exec(
    "INSERT INTO Subdivisions(id,code_3166_2,name,country_id,is_deleted) VALUES(1,'CA','California',1,0),(2,'BY','Bavaria',2,0)",
  );
  db.exec(
    "INSERT INTO Cities(id,name,subdivision_id,country_id,is_deleted) VALUES(1,'San Francisco',1,NULL,0),(2,'Berlin',2,NULL,0),(3,'Nowhere',NULL,NULL,0)",
  );
  db.exec(
    "INSERT INTO Zipcodes(id,name,city_id,is_deleted) VALUES(1,'94107',1,0),(2,'10115',2,0)",
  );
}

/**
 * Build a copy the way a real one is built: in WAL mode, then copy the database
 * and its `-wal` sidecar while the writer is still open.
 */
function createCopy(file: string, fill: (db: DatabaseSync) => void): void {
  const live = `${file}.live`;
  const db = new DatabaseSync(live);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(`
      CREATE TABLE Users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL, is_active INTEGER NOT NULL);
      CREATE TABLE ASNs (id INTEGER PRIMARY KEY, as_number TEXT NOT NULL, user_id INTEGER NOT NULL, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE Prefixes (id INTEGER PRIMARY KEY, prefix TEXT NOT NULL, asn_id INTEGER NOT NULL, country_id INTEGER, subdivision_id INTEGER, city_id INTEGER, zipcode_id INTEGER, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE Countries (id INTEGER PRIMARY KEY, alpha_2_code TEXT NOT NULL, name TEXT NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE Subdivisions (id INTEGER PRIMARY KEY, code_3166_2 TEXT NOT NULL, name TEXT, country_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
      CREATE TABLE Cities (id INTEGER PRIMARY KEY, name TEXT, subdivision_id INTEGER, country_id INTEGER, is_deleted INTEGER NOT NULL);
      CREATE TABLE Zipcodes (id INTEGER PRIMARY KEY, name TEXT, city_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
    `);
    fill(db);
    copyFileSync(live, file);
    copyFileSync(`${live}-wal`, `${file}-wal`);
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${live}${suffix}`, { force: true });
}

/** `-shm` is excluded: SQLite rewrites it on open, and it holds no committed data. */
const copySuffixes = ["", "-wal", "-journal"] as const;

async function copyState(
  file: string,
): Promise<Record<string, { sha256: string; mtimeMs: number }>> {
  const state: Record<string, { sha256: string; mtimeMs: number }> = {};
  for (const suffix of copySuffixes) {
    const path = `${file}${suffix}`;
    try {
      const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
      state[path] = {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mtimeMs: info.mtimeMs,
      };
    } catch {
      // Absent sidecar: nothing to compare.
    }
  }
  return state;
}

/**
 * The minimal public dictionary the fixture references, seeded on purpose.
 * US-CA is retired, as an ISO 3166 sync leaves a code no release lists (epic
 * 10, story 3): a legacy annotation is the row's stored value, so the import
 * carries it across instead of refusing it as a new choice.
 */
async function seedDictionary(
  client: Pick<PoolClient, "query">,
): Promise<void> {
  await client.query(
    "INSERT INTO countries (code, name) VALUES ('US', 'United States'), ('DE', 'Germany')",
  );
  await client.query(
    `INSERT INTO subdivisions (country_code, code, name, retired_at) VALUES
       ('US', 'CA', 'California', clock_timestamp()),
       ('DE', 'BY', 'Bavaria', NULL)`,
  );
}

const count = async (client: Pick<PoolClient, "query">, table: string) =>
  (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]
    .n as number;

const skipKey = (skip: ImportReport["skipped"][number]) =>
  `${skip.table}:${skip.id}:${skip.reason}`;

/** Every environment name a run must not inherit from the test runner. */
const inheritedNames = [
  "PG_DATABASE_URL",
  "PG_TEST_DATABASE_URL",
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "LEGACY_SQLITE_PATH",
  "MIGRATION_REPORT_PATH",
  "DATA_DIR",
  "DATABASE_PATH",
  "FEED_STORAGE_DIR",
];

function environment(values: Record<string, string | null>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of inheritedNames) delete env[name];
  for (const [name, value] of Object.entries(values))
    if (value !== null) env[name] = value;
  return env;
}

type CliResult = { code: number; stdout: string; stderr: string };

async function cli(env: NodeJS.ProcessEnv): Promise<CliResult> {
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      ["--import", "tsx", "scripts/migration-import.ts"],
      { env, timeout: 120_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as {
      code?: unknown;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    assert.ok(!failure.killed, "the import CLI must exit without being killed");
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

test(
  "the migration import replays a legacy copy once, idempotently (real PostgreSQL)",
  { timeout: 300_000 },
  async (t) => {
    const root = createPostgresPool(rootConfig);
    const admin = await root.connect();
    const directory = await mkdtemp(join(tmpdir(), "geofeed-import-"));
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      const argonHash = await hash(sha256(secondPassword), passwordOptions);
      const file = join(directory, "legacy.sqlite");
      createCopy(file, (db) => legacyRows(db, argonHash));
      const before = await copyState(file);

      // The old app's published tree, which the import reads beside the copy:
      // 64500 and 64501 are real CSVs, 64560 is empty (never a publication), and
      // 64520 has no file at all. 64500 is also claimed by a second account,
      // which must not move the number's address (FR22).
      const dataDir = join(directory, "data");
      const storage = join(directory, "feeds");
      const importedCsv =
        "203.0.113.0/24,US,US-CA,San Jose,94107\r\n192.0.2.0/24,US,US-NY,New York,10001\r\n";
      const secondCsv = "2001:db8::/32,DE,DE-BY,Munich,80331\r\n";
      const legacyFiles: Array<[string, string]> = [
        ["64500", importedCsv],
        ["64501", secondCsv],
        ["64560", ""],
      ];
      for (const [asn, csv] of legacyFiles) {
        await mkdir(join(dataDir, "geofeed", asn), { recursive: true });
        await writeFile(join(dataDir, "geofeed", asn, "geofeed.csv"), csv);
      }

      const schema = await testSchema(admin, "import");
      await seedDictionary(admin);
      // The account that already exists in the target: the import must leave
      // every one of its columns alone.
      const collision = (
        await admin.query(
          `INSERT INTO users (email, password_hash, credential_scheme, status, email_verified_at, verification_source)
           VALUES ('existing@example.test', 'pre-existing-credential', 'argon2id', 'active', clock_timestamp(), 'email')
           RETURNING id`,
        )
      ).rows[0].id;
      const collisionBefore = (
        await admin.query("SELECT * FROM users WHERE id = $1", [collision])
      ).rows[0];

      /** One import run against this database, in the given schema. */
      const importCopy = (target: string) =>
        runMigrationImport(
          environment({
            PG_DATABASE_URL: databaseUrl(rootConfig.database),
            LEGACY_SQLITE_PATH: file,
            DATA_DIR: dataDir,
            FEED_STORAGE_DIR: storage,
          }),
          { searchPath: target },
        );

      const imported = await importCopy(schema);

      await t.test(
        "every importable account arrives verified, able to log in and unprivileged",
        async () => {
          const users = (
            await admin.query("SELECT * FROM users ORDER BY email")
          ).rows;
          assert.deepEqual(
            users.map((row) => row.email),
            [
              "clean@example.test",
              "dupes@example.test",
              "existing@example.test",
              "inactive@example.test",
              "orphans@example.test",
              "second@example.test",
            ],
          );
          for (const row of users) {
            assert.equal(row.role, "user", row.email);
            assert.equal(row.auth_version, 1, row.email);
            assert.equal(row.deleted_at, null, row.email);
          }
          // The two migrated credentials keep the scheme their hash was built
          // with, so the existing password still verifies on the first login.
          const clean = users.find((row) => row.email === "clean@example.test");
          const second = users.find(
            (row) => row.email === "second@example.test",
          );
          for (const [row, plain, scheme] of [
            [clean, cleanPassword, "legacy_double_sha256"],
            [second, secondPassword, "argon2id_sha256"],
          ] as const) {
            assert.equal(row.credential_scheme, scheme);
            assert.equal(row.verification_source, "migration");
            assert.ok(row.email_verified_at instanceof Date);
            assert.equal(
              await verifyPlainPassword(plain, {
                passwordHash: row.password_hash,
                credentialScheme: row.credential_scheme,
              }),
              true,
            );
          }
          // A disabled legacy account arrives disabled: importing it as active
          // would undo a revocation.
          assert.equal(
            users.find((row) => row.email === "inactive@example.test").status,
            "disabled",
          );
          assert.equal(
            users.find((row) => row.email === "clean@example.test").status,
            "active",
          );
          // No MFA, no passkey, no session: the mandatory first login is intact.
          for (const table of [
            "mfa_credentials",
            "mfa_accounts",
            "passkey_credentials",
            "sessions",
          ])
            assert.equal(await count(admin, table), 0, table);
        },
      );

      await t.test(
        "records and prefixes land under the mapped account",
        async () => {
          const asns = (
            await admin.query(
              `SELECT u.email, a.as_number::text AS number, a.revision, a.public_id, a.deleted_at
               FROM user_asns a JOIN users u ON u.id = a.user_id
              ORDER BY u.email, a.as_number`,
            )
          ).rows;
          assert.deepEqual(
            asns.map((row) => `${row.email}/${row.number}`),
            [
              "clean@example.test/64500",
              "clean@example.test/64501",
              "inactive@example.test/64520",
              "orphans@example.test/64560",
              "second@example.test/64500",
            ],
          );
          for (const row of asns) {
            assert.equal(row.deleted_at, null);
            assert.equal(row.revision, 1);
            assert.match(row.public_id, /^f_[0-9a-f-]{36}$/);
          }

          const prefixes = (
            await admin.query(
              `SELECT u.email, p.canonical_cidr::text AS cidr, p.country_code,
                    p.subdivision_code, p.city_id, p.zipcode_id,
                    p.route_active, p.last_seen_at
               FROM prefixes p JOIN users u ON u.id = p.user_id
              ORDER BY u.email, p.canonical_cidr`,
            )
          ).rows;
          assert.deepEqual(
            prefixes.map((row) => `${row.email}/${row.cidr}`),
            [
              "clean@example.test/192.0.2.0/24",
              "clean@example.test/198.51.100.0/24",
              "inactive@example.test/203.0.118.0/24",
              "second@example.test/2001:db8::/32",
            ],
          );
          for (const row of prefixes) {
            assert.equal(row.route_active, true, row.cidr);
            assert.equal(row.last_seen_at, null, row.cidr);
          }
          // A bare prefix stays bare: nothing is invented for it.
          const bare = prefixes.find((row) => row.cidr === "198.51.100.0/24");
          assert.deepEqual(
            [
              bare.country_code,
              bare.subdivision_code,
              bare.city_id,
              bare.zipcode_id,
            ],
            [null, null, null, null],
          );
          assert.equal(
            prefixes.find((row) => row.cidr === "192.0.2.0/24").country_code,
            "US",
          );
        },
      );

      await t.test(
        "a legacy annotation on a code ISO 3166 has since retired arrives as stored",
        async () => {
          // The target retired US-CA before this run (`seedDictionary`).
          assert.equal(
            (
              await admin.query(
                `SELECT retired_at IS NOT NULL AS retired FROM subdivisions
                  WHERE country_code = 'US' AND code = 'CA'`,
              )
            ).rows[0].retired,
            true,
          );
          // Both legacy prefixes on US/CA, in two accounts, kept their codes.
          const onRetired = (
            await admin.query(
              `SELECT u.email, p.canonical_cidr::text AS cidr, p.country_code,
                      p.subdivision_code
                 FROM prefixes p JOIN users u ON u.id = p.user_id
                WHERE p.subdivision_code IS NOT NULL
                ORDER BY u.email, p.canonical_cidr`,
            )
          ).rows;
          assert.deepEqual(
            onRetired.map(
              (row) =>
                `${row.email}/${row.cidr}/${row.country_code}-${row.subdivision_code}`,
            ),
            [
              "clean@example.test/192.0.2.0/24/US-CA",
              "second@example.test/2001:db8::/32/US-CA",
            ],
          );
          // Neither is reported: a stored retired code is not an invalid
          // annotation, so legacy prefixes 1 and 3 are not skipped.
          assert.deepEqual(
            imported.skipped
              .map(skipKey)
              .filter((key) => /^Prefixes:(1|3):/.test(key)),
            [],
          );
        },
      );

      await t.test(
        "annotations become each account's own private dictionary",
        async () => {
          const cities = (
            await admin.query(
              `SELECT c.id, c.user_id, c.name, c.country_code, c.subdivision_code,
                      u.email
                 FROM cities c JOIN users u ON u.id = c.user_id
                ORDER BY u.email`,
            )
          ).rows;
          // One legacy city, two accounts: two copies, never shared.
          assert.equal(cities.length, 2);
          assert.deepEqual(
            cities.map(
              (row) =>
                `${row.email}/${row.name}/${row.country_code}/${row.subdivision_code}`,
            ),
            [
              "clean@example.test/San Francisco/US/CA",
              "second@example.test/San Francisco/US/CA",
            ],
          );
          assert.notEqual(cities[0].id, cities[1].id);
          // The prefix whose zipcode belonged to another city was refused, and
          // the city copy it made first was rolled back with it.
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM cities WHERE name = 'Berlin'",
              )
            ).rows[0].n,
            0,
          );

          const zipcodes = (
            await admin.query(
              `SELECT z.id, z.user_id, z.code, z.city_id, z.country_code,
                      z.subdivision_code
                 FROM zipcodes z ORDER BY z.user_id`,
            )
          ).rows;
          assert.equal(zipcodes.length, 2);
          for (const row of zipcodes) {
            assert.equal(row.code, "94107");
            assert.equal(row.country_code, "US");
            assert.equal(row.subdivision_code, "CA");
            const city = cities.find((entry) => entry.user_id === row.user_id);
            assert.equal(row.city_id, city.id);
          }

          // Each prefix points at its own account's copies.
          for (const [address, cidr] of [
            ["clean@example.test", "192.0.2.0/24"],
            ["second@example.test", "2001:db8::/32"],
          ] as const) {
            const row = (
              await admin.query(
                `SELECT u.id AS user_id, c.user_id AS city_owner,
                        z.user_id AS zipcode_owner
                   FROM prefixes p
                   JOIN users u ON u.id = p.user_id
                   JOIN cities c ON c.id = p.city_id
                   JOIN zipcodes z ON z.id = p.zipcode_id
                  WHERE u.email = $1 AND p.canonical_cidr = $2::cidr`,
                [address, cidr],
              )
            ).rows[0];
            assert.equal(row.city_owner, row.user_id);
            assert.equal(row.zipcode_owner, row.user_id);
          }
        },
      );

      await t.test(
        "an account that already exists is untouched and reported by legacy id",
        async () => {
          assert.deepEqual(
            (
              await admin.query("SELECT * FROM users WHERE id = $1", [
                collision,
              ])
            ).rows[0],
            collisionBefore,
          );
          assert.ok(
            imported.skipped.some((skip) => skipKey(skip) === "Users:8:exists"),
          );
          assert.equal(imported.counts.created.users, 5);
        },
      );

      await t.test(
        "every created row is mapped and the run is recorded",
        async () => {
          const map = (
            await admin.query(
              "SELECT legacy_table, legacy_id::text AS legacy_id, user_id, target_id, run_id FROM legacy_id_map",
            )
          ).rows;
          assert.equal(map.length, 20);
          for (const row of map) assert.equal(row.run_id, imported.runId);
          // A map row never names a row this import did not create, and (except
          // for the account itself) never one owned by another account.
          for (const [legacyTable, table, owner] of [
            ["Users", "users", "t.id"],
            ["ASNs", "user_asns", "t.user_id"],
            ["Prefixes", "prefixes", "t.user_id"],
            ["Cities", "cities", "t.user_id"],
            ["Zipcodes", "zipcodes", "t.user_id"],
          ] as const) {
            const rows = map.filter((row) => row.legacy_table === legacyTable);
            assert.ok(rows.length > 0, legacyTable);
            const owned = await admin.query(
              `SELECT count(*)::int AS n FROM legacy_id_map m
               JOIN ${table} t ON t.id = m.target_id
              WHERE m.legacy_table = $1 AND ${owner} = m.user_id`,
              [legacyTable],
            );
            assert.equal(owned.rows[0].n, rows.length, legacyTable);
          }
          // A feed row is keyed by the legacy record id and names the version it
          // wrote; only the two published files became versions, so only those two
          // have a feed row at all.
          const feedRows = map.filter((row) => row.legacy_table === "Feeds");
          assert.deepEqual(feedRows.map((row) => row.legacy_id).sort(), [
            "1",
            "2",
          ]);
          for (const row of feedRows) {
            const version = (
              await admin.query(
                `SELECT v.state, v.user_asn_id, a.user_id
                   FROM feed_versions v JOIN user_asns a ON a.id = v.user_asn_id
                  WHERE v.id = $1`,
                [row.target_id],
              )
            ).rows[0];
            assert.equal(version.state, "successful");
            assert.equal(version.user_id, row.user_id);
          }

          const runs = (await admin.query("SELECT * FROM migration_runs")).rows;
          assert.equal(runs.length, 1);
          assert.equal(runs[0].id, imported.runId);
          assert.equal(runs[0].state, "succeeded");
          assert.equal(runs[0].source_sha256, imported.source.sha256);
          assert.deepEqual(runs[0].counts, imported.counts);
          assert.ok(runs[0].finished_at instanceof Date);
          assert.ok(runs[0].started_at instanceof Date);

          assert.deepEqual(imported.counts, {
            created: {
              users: 5,
              asns: 5,
              prefixes: 4,
              cities: 2,
              zipcodes: 2,
              feeds: 2,
            },
            existing: {
              users: 0,
              asns: 0,
              prefixes: 0,
              cities: 0,
              zipcodes: 0,
              feeds: 0,
            },
            adopted: { asns: 0, prefixes: 0 },
            retired: { asns: 2, prefixes: 2 },
            // 64500 and 64501 published a file; 64520 has none and 64560's is
            // empty. All four numbers are aliased to the record they name, except
            // the second claim on 64500, which is a conflict.
            feeds: {
              aliases: 4,
              missing: 1,
              invalid: 1,
              unchanged: 0,
              republished: 0,
            },
            skipped: 26,
          });
          assert.deepEqual(imported.differences, []);
          assert.deepEqual(imported.skipped.map(skipKey), [
            "Users:3:conflict",
            "Users:4:conflict",
            "Users:5:credential",
            "Users:7:invalid",
            "Users:8:exists",
            "ASNs:6:invalid",
            "ASNs:7:conflict",
            "ASNs:8:conflict",
            "ASNs:9:orphan",
            "ASNs:11:orphan",
            "ASNs:13:orphan",
            "Prefixes:4:invalid",
            "Prefixes:5:invalid",
            "Prefixes:6:orphan",
            "Prefixes:7:orphan",
            "Prefixes:10:invalid",
            "Prefixes:11:invalid",
            "Prefixes:12:invalid",
            "Prefixes:13:orphan",
            "Prefixes:14:invalid",
            "Prefixes:15:invalid",
            "Prefixes:16:invalid",
            "Prefixes:18:orphan",
            // The feed reports, by legacy record id: the second claim on 64500,
            // the record with no file, and the one whose file is empty.
            "Feeds:5:conflict",
            "Feeds:10:missing",
            "Feeds:12:invalid",
          ]);
          // The report never repeats credential material.
          const json = JSON.stringify(imported);
          for (const secret of [
            argonHash,
            unknownHash,
            legacyHash(cleanPassword),
          ])
            assert.ok(!json.includes(secret));
          assert.doesNotMatch(json, /argon2id\$/);
          assert.equal(imported.source.path, file);
          assert.match(imported.source.sha256, /^[0-9a-f]{64}$/);
          assert.deepEqual(imported.source.sidecars, ["-wal"]);
        },
      );

      await t.test("a second run on the same copy adds nothing", async () => {
        const tables = [
          "users",
          "user_asns",
          "prefixes",
          "cities",
          "zipcodes",
          "legacy_id_map",
          "legacy_feed_aliases",
          "feed_versions",
          "feed_pointers",
        ] as const;
        const rows: Record<string, number> = {};
        for (const table of tables) rows[table] = await count(admin, table);

        // The second run reconciles the account it already imported: it re-reads
        // the copy, finds its own rows through the map, and adds nothing.
        const again = await importCopy(schema);
        assert.equal(again.state, "succeeded");
        assert.deepEqual(again.counts, {
          created: {
            users: 0,
            asns: 0,
            prefixes: 0,
            cities: 0,
            zipcodes: 0,
            feeds: 0,
          },
          existing: {
            users: 5,
            asns: 5,
            prefixes: 4,
            cities: 2,
            zipcodes: 2,
            feeds: 2,
          },
          adopted: { asns: 0, prefixes: 0 },
          retired: { asns: 2, prefixes: 2 },
          // Nothing is re-read as new: the two published files are already the
          // pointed versions, the other two numbers are still aliased without one.
          feeds: {
            aliases: 0,
            missing: 1,
            invalid: 1,
            unchanged: 2,
            republished: 0,
          },
          skipped: 26,
        });
        // A reconciliation re-reads every row and names exactly what the first run
        // named: the same preflight decisions, the same rows PostgreSQL refused,
        // and the same feed outcomes. Nothing it found has to be flagged as a
        // difference, because nothing in the frozen copy disagrees with the target.
        assert.deepEqual(again.skipped, imported.skipped);
        assert.deepEqual(again.differences, []);
        for (const table of tables)
          assert.equal(await count(admin, table), rows[table], table);
        // A fifth run could never reach six versions either: the record has one.
        assert.equal(await count(admin, "feed_versions"), 2);
        // Only the run record grows: one row per attempt.
        assert.equal(await count(admin, "migration_runs"), 2);
        // The copy itself was only ever read.
        assert.deepEqual(await copyState(file), before);
      });

      await t.test(
        "the digit address serves the migrated bytes and follows the record",
        async () => {
          const target = createPostgresPool(
            readPostgresConfig(process.env, "test", { searchPath: schema }),
          );
          // The copy's own published tree sits under `DATA_DIR`; the digit address
          // below must never read it.
          const previousDataDir = process.env.DATA_DIR;
          process.env.DATA_DIR = dataDir;
          try {
            const publication = new PostgresPublication(target);
            const files = new FileFeedStore(storage);
            // The real store and the real reader: this is the digit URL's own
            // wiring, not a stub.
            const digit = (asnumber: string) =>
              legacyGeofeedResponse(
                asnumber,
                (asNumber) => publication.legacyAddress(asNumber),
                (versionId) => files.readFeedVersion(versionId),
              );

            const record = (
              await target.query(
                `SELECT a.id FROM user_asns a JOIN users u ON u.id = a.user_id
                  WHERE u.email = 'clean@example.test' AND a.as_number = 64500`,
              )
            ).rows[0];
            const version = (
              await target.query(
                `SELECT v.id, v.version, v.state, v.content_sha256, v.byte_size, v.line_count
                   FROM feed_versions v
                   JOIN feed_pointers p ON p.version_id = v.id
                  WHERE v.user_asn_id = $1`,
                [record.id],
              )
            ).rows[0];
            // One successful version, described by the file's own bytes.
            assert.equal(version.version, 1);
            assert.equal(version.state, "successful");
            assert.equal(version.content_sha256, sha256(importedCsv));
            assert.equal(version.byte_size, Buffer.byteLength(importedCsv));
            assert.equal(version.line_count, 2);
            assert.equal(
              await readFile(join(storage, version.id, "geofeed.csv"), "utf8"),
              importedCsv,
            );
            assert.deepEqual(
              (
                await target.query(
                  "SELECT as_number::text AS n FROM legacy_feed_aliases WHERE user_asn_id = $1",
                  [record.id],
                )
              ).rows.map((row) => row.n),
              ["64500"],
            );

            const served = await digit("64500");
            assert.equal(served.status, 200);
            assert.equal(
              served.headers.get("content-type"),
              "application/geofeed+csv",
            );
            assert.equal(
              served.headers.get("cache-control"),
              "public, max-age=0, must-revalidate",
            );
            assert.equal(await served.text(), importedCsv);

            // A second account adding the same number moves neither the alias nor
            // what the address serves (FR22).
            const other = (
              await target.query(
                `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
                 VALUES ('same-number@example.test','test-only','argon2id','active',clock_timestamp(),'email')
                 RETURNING id`,
              )
            ).rows[0].id as string;
            await target.query(
              "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64500)",
              [other],
            );
            const stillMine = await digit("64500");
            assert.equal(stillMine.status, 200);
            assert.equal(await stillMine.text(), importedCsv);

            // The migrated owner's later publish reaches the old address: the
            // bytes come from the record's pointer, and the file on disk is no
            // longer consulted at all.
            const published = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\r\n";
            const publishedBytes = Buffer.from(published, "utf8");
            const next = (
              await target.query(
                `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count)
                 VALUES ($1, 2, 'successful', $2, $3, 1) RETURNING id`,
                [record.id, sha256(published), publishedBytes.byteLength],
              )
            ).rows[0].id as string;
            await mkdir(join(storage, next));
            await writeFile(join(storage, next, "geofeed.csv"), publishedBytes);
            await target.query(
              "UPDATE feed_pointers SET version_id = $2, updated_at = now() WHERE user_asn_id = $1",
              [record.id, next],
            );
            assert.equal(await (await digit("64500")).text(), published);
            // Overwrite the legacy file with bytes nobody published: the address
            // still serves the record's pointer.
            await writeFile(
              join(dataDir, "geofeed", "64500", "geofeed.csv"),
              "10.0.0.0/8,FR,FR-75,Paris,75001\r\n",
            );
            assert.equal(await (await digit("64500")).text(), published);

            // A takedown of the migrated record is the reader's own 404, and no
            // file is read for it.
            await target.query(
              "UPDATE user_asns SET moderation_block = true, revision = revision + 1 WHERE id = $1",
              [record.id],
            );
            const blocked = await digit("64500");
            assert.equal(blocked.status, 404);
            assert.deepEqual(await blocked.json(), {
              message: "CSV file not found, please build the geofeed first",
            });
            assert.equal(blocked.headers.get("cache-control"), "no-store");
            await target.query(
              "UPDATE user_asns SET moderation_block = false, revision = revision + 1 WHERE id = $1",
              [record.id],
            );
            assert.equal(await (await digit("64500")).text(), published);

            // The alias decides for the number, so a record it names that cannot
            // serve (a disabled owner, or no version at all) is a 404 — and so is
            // a number with no alias: the file left on disk is not served any
            // more (retired 2026-11-21).
            assert.deepEqual(await publication.legacyAddress(64520), {
              kind: "hidden",
            });
            assert.equal((await digit("64520")).status, 404);
            assert.deepEqual(await publication.legacyAddress(64560), {
              kind: "hidden",
            });
            assert.deepEqual(await publication.legacyAddress(64999), {
              kind: "unknown",
            });
            await mkdir(join(dataDir, "geofeed", "64999"), { recursive: true });
            await writeFile(
              join(dataDir, "geofeed", "64999", "geofeed.csv"),
              secondCsv,
            );
            const untouched = await digit("64999");
            assert.equal(untouched.status, 404);
            assert.deepEqual(await untouched.json(), {
              message: "CSV file not found, please build the geofeed first",
            });

            // Leave the fixture as the CLI run below expects to find it.
            await writeFile(
              join(dataDir, "geofeed", "64500", "geofeed.csv"),
              importedCsv,
            );
          } finally {
            if (previousDataDir === undefined) delete process.env.DATA_DIR;
            else process.env.DATA_DIR = previousDataDir;
            await target.end();
          }
        },
      );

      await t.test(
        "a number whose lowest claimant cannot import is claimed by the next one",
        async () => {
          const owner = await testSchema(admin, "import_feed_owner");
          await seedDictionary(admin);
          // The account holding the lowest claimant of 64500 (legacy ASN 1) is
          // already in the target, so that record never imports. Ownership is
          // settled while writing, so the other claimant (legacy ASN 5) must still
          // write the alias — otherwise the digit address would silently go dark
          // (FR22).
          await admin.query(
            `INSERT INTO users (email, password_hash, credential_scheme, status, email_verified_at, verification_source)
             VALUES ('clean@example.test', 'pre-existing-credential', 'argon2id', 'active', clock_timestamp(), 'email')`,
          );

          const report = await importCopy(owner);
          assert.ok(
            report.skipped.some((skip) => skipKey(skip) === "Users:1:exists"),
          );
          // No plan-time gate refused the second claimant: it owns the number.
          assert.ok(
            !report.skipped.some(
              (skip) => skipKey(skip) === "Feeds:5:conflict",
            ),
          );
          assert.deepEqual(report.counts.feeds, {
            aliases: 4,
            missing: 2,
            invalid: 1,
            unchanged: 0,
            republished: 0,
          });

          const aliased = (
            await admin.query(
              `SELECT g.as_number::text AS n, u.email
                 FROM legacy_feed_aliases g
                 JOIN user_asns a ON a.id = g.user_asn_id
                 JOIN users u ON u.id = a.user_id
                WHERE g.as_number = 64500`,
            )
          ).rows;
          assert.deepEqual(aliased, [
            { n: "64500", email: "second@example.test" },
          ]);

          // And the digit address answers with the file's bytes, not with the 404
          // an unaliased number answers.
          const target = createPostgresPool(
            readPostgresConfig(process.env, "test", { searchPath: owner }),
          );
          try {
            const publication = new PostgresPublication(target);
            const address = await publication.legacyAddress(64500);
            assert.equal(address.kind, "version");
            assert.ok(address.kind === "version");
            assert.equal(address.byteSize, Buffer.byteLength(importedCsv));
            const bytes = await new FileFeedStore(storage).readFeedVersion(
              address.versionId,
            );
            assert.ok(bytes);
            assert.equal(new TextDecoder().decode(bytes), importedCsv);
          } finally {
            await target.end();
          }
        },
      );

      await t.test(
        "one account's failure is rolled back and the rest still import",
        async () => {
          const broken = await testSchema(admin, "import_failed");
          await seedDictionary(admin);
          // A constraint on one prefix stands in for a row PostgreSQL refuses
          // after the account's transaction has already written rows.
          await admin.query(
            `CREATE FUNCTION refuse_prefix() RETURNS trigger AS $$
               BEGIN
                 IF NEW.canonical_cidr = '198.51.100.0/24'::cidr THEN
                   RAISE EXCEPTION 'refused prefix' USING ERRCODE = '23514';
                 END IF;
                 RETURN NEW;
               END; $$ LANGUAGE plpgsql`,
          );
          await admin.query(
            "CREATE TRIGGER refuse_prefix BEFORE INSERT ON prefixes FOR EACH ROW EXECUTE FUNCTION refuse_prefix()",
          );
          try {
            const report = await importCopy(broken);
            assert.equal(report.state, "failed");
            assert.ok(
              report.skipped.some((skip) => skipKey(skip) === "Users:1:failed"),
            );
            // Nothing of that account survives: no user row, no record, no
            // prefix, and no dictionary copy it had made first.
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM users WHERE email = 'clean@example.test'",
                )
              ).rows[0].n,
              0,
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM user_asns a JOIN users u ON u.id = a.user_id WHERE u.email = 'clean@example.test'",
                )
              ).rows[0].n,
              0,
            );
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM prefixes p JOIN users u ON u.id = p.user_id WHERE u.email = 'clean@example.test'",
                )
              ).rows[0].n,
              0,
            );
            // The other accounts still imported — including the one whose
            // address already existed in the first schema but not here.
            assert.equal(report.counts.created.users, 5);
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM users WHERE email = 'second@example.test'",
                )
              ).rows[0].n,
              1,
            );
            const run = (
              await admin.query(
                "SELECT state, counts FROM migration_runs WHERE id = $1",
                [report.runId],
              )
            ).rows[0];
            assert.equal(run.state, "failed");
            assert.deepEqual(run.counts, report.counts);
          } finally {
            await admin.query("DROP TRIGGER refuse_prefix ON prefixes");
            await admin.query("DROP FUNCTION refuse_prefix()");
          }
        },
      );

      await t.test(
        "a feed that cannot be written is reported per feed and leaves no file",
        async () => {
          const broken = await testSchema(admin, "import_feed_failed");
          await seedDictionary(admin);
          // The target refuses exactly one record's bytes, so that version row can
          // never exist — and neither can its pointer or its alias.
          await admin.query(
            `CREATE FUNCTION refuse_feed() RETURNS trigger AS $$
               BEGIN
                 IF NEW.content_sha256 = '${sha256(importedCsv)}' THEN
                   RAISE EXCEPTION 'refused feed' USING ERRCODE = '23514';
                 END IF;
                 RETURN NEW;
               END; $$ LANGUAGE plpgsql`,
          );
          await admin.query(
            "CREATE TRIGGER refuse_feed BEFORE INSERT ON feed_versions FOR EACH ROW EXECUTE FUNCTION refuse_feed()",
          );
          const versionsOnDisk = async () => (await readdir(storage)).length;
          const before = await versionsOnDisk();
          try {
            const report = await importCopy(broken);
            assert.equal(report.state, "failed");
            assert.ok(
              report.skipped.some((skip) => skipKey(skip) === "Feeds:1:failed"),
            );
            // The account and its other feed still landed: one file failing is
            // that file's failure, not the account's.
            assert.equal(report.counts.created.users, 6);
            assert.equal(report.counts.created.feeds, 1);
            assert.deepEqual(report.counts.feeds, {
              aliases: 4,
              missing: 2,
              invalid: 1,
              unchanged: 0,
              republished: 0,
            });
            // The refused number kept no alias, and its half-written version file
            // was removed rather than left as an id no row names.
            assert.equal(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM legacy_feed_aliases WHERE as_number = 64500",
                )
              ).rows[0].n,
              0,
            );
            assert.equal(await versionsOnDisk(), before + 1);
          } finally {
            await admin.query("DROP TRIGGER refuse_feed ON feed_versions");
            await admin.query("DROP FUNCTION refuse_feed()");
          }
        },
      );

      await t.test(
        "a run that aborts mid-way still finishes its run row",
        async () => {
          const aborted = await testSchema(admin, "import_aborted");
          await seedDictionary(admin);
          // Not a data error: the target itself refuses to accept the account, so
          // the run stops instead of pretending every account failed on its own.
          await admin.query(
            `CREATE FUNCTION refuse_asn() RETURNS trigger AS $$
               BEGIN
                 RAISE EXCEPTION 'refused record' USING ERRCODE = '42501';
               END; $$ LANGUAGE plpgsql`,
          );
          await admin.query(
            "CREATE TRIGGER refuse_asn BEFORE INSERT ON user_asns FOR EACH ROW EXECUTE FUNCTION refuse_asn()",
          );
          try {
            await assert.rejects(importCopy(aborted));
            const runs = (await admin.query("SELECT * FROM migration_runs"))
              .rows;
            assert.equal(runs.length, 1);
            // A row left at `running` would hide a half-finished import.
            assert.equal(runs[0].state, "failed");
            assert.ok(runs[0].finished_at instanceof Date);
            assert.equal(runs[0].counts.created.users, 0);
            // The skips already known when it stopped are part of the tally.
            assert.ok(runs[0].counts.skipped > 0);
            assert.equal(await count(admin, "users"), 0);
            assert.equal(await count(admin, "legacy_id_map"), 0);
          } finally {
            await admin.query("DROP TRIGGER refuse_asn ON user_asns");
            await admin.query("DROP FUNCTION refuse_asn()");
          }
        },
      );

      await t.test(
        "an empty target dictionary fails before any write and names the seed",
        async () => {
          const bare = await testSchema(admin, "import_unseeded");
          await assert.rejects(
            importCopy(bare),
            (error: unknown) =>
              error instanceof MigrationImportError &&
              /locations:seed/.test(error.message),
          );
          assert.equal(await count(admin, "migration_runs"), 0);
          assert.equal(await count(admin, "users"), 0);
          assert.equal(await count(admin, "legacy_id_map"), 0);
        },
      );

      await t.test(
        "a concurrent import is refused before it writes",
        async () => {
          const other = await testSchema(admin, "import_concurrent");
          await seedDictionary(admin);
          const hold = await root.connect();
          try {
            await hold.query(`SET search_path TO "${other}"`);
            const locked = await hold.query(
              "SELECT pg_try_advisory_lock(194736, hashtext(current_database() || ':' || coalesce(current_schema(), 'public') || ':migration-import')) AS locked",
            );
            assert.equal(locked.rows[0].locked, true);
            await assert.rejects(
              importCopy(other),
              (error: unknown) =>
                error instanceof MigrationImportError &&
                /already running/.test(error.message),
            );
            assert.equal(await count(admin, "migration_runs"), 0);
            assert.equal(await count(admin, "users"), 0);
          } finally {
            hold.release();
          }
        },
      );

      await t.test(
        "both import paths wait for a dictionary apply to commit",
        async () => {
          // An apply holds the dictionary lock exclusive while each run starts:
          // a new account's transaction and a reconciled one's both queue on it
          // before their first record, and finish once it is gone.
          const waited = await testSchema(admin, "import_dictionary");
          await seedDictionary(admin);
          const created = await waitsForApply(admin, () => importCopy(waited));
          assert.equal(created.state, "succeeded");
          assert.equal(created.counts.created.users, 6);
          const prefixes = await count(admin, "prefixes");
          assert.ok(prefixes > 0);
          const reconciled = await waitsForApply(admin, () =>
            importCopy(waited),
          );
          assert.equal(reconciled.state, "succeeded");
          assert.equal(reconciled.counts.created.users, 0);
          assert.equal(reconciled.counts.existing.users, 6);
          assert.deepEqual(reconciled.differences, []);
          assert.equal(await count(admin, "prefixes"), prefixes);
        },
      );

      await t.test(
        "legacy cities and zipcodes identical ignoring case land as one row",
        async () => {
          // An account holds one city per name and place, and one zipcode per
          // code and place, ignoring case (owner's decision, 2026-11-21). The
          // old global dictionary had no such rule, so one account's prefixes
          // can point at two legacy cities that only differ in case: both map
          // onto the first one imported, and so do their zipcodes.
          const copy = join(directory, "duplicates.sqlite");
          createCopy(copy, (db) => {
            db.prepare(
              "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
            ).run(1, "twins@example.test", legacyHash("twin cities"), 1);
            db.exec(
              "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(1,'64800',1,1,0)",
            );
            db.exec(
              "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'US','United States',0)",
            );
            db.exec(
              "INSERT INTO Subdivisions(id,code_3166_2,name,country_id,is_deleted) VALUES(1,'CA','California',1,0)",
            );
            db.exec(
              "INSERT INTO Cities(id,name,subdivision_id,country_id,is_deleted) VALUES(1,'San Francisco',1,NULL,0),(2,'san francisco',1,NULL,0)",
            );
            // 1 and 2 are one code under the two spellings of one city; 3 and
            // 4 differ in case under it too.
            db.exec(
              "INSERT INTO Zipcodes(id,name,city_id,is_deleted) VALUES(1,'94107',1,0),(2,'94107',2,0),(3,'SW1A 1AA',1,0),(4,'sw1a 1aa',2,0)",
            );
            const prefix = db.prepare(
              "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,1,1,1,?,?,1,0)",
            );
            prefix.run(1, "192.0.2.0/26", 1, 1);
            prefix.run(2, "192.0.2.64/26", 2, 2);
            prefix.run(3, "192.0.2.128/26", 1, 3);
            prefix.run(4, "192.0.2.192/26", 2, 4);
          });
          const twins = await testSchema(admin, "import_duplicates");
          await seedDictionary(admin);
          const run = () =>
            runMigrationImport(
              environment({
                PG_DATABASE_URL: databaseUrl(rootConfig.database),
                LEGACY_SQLITE_PATH: copy,
                DATA_DIR: join(directory, "duplicates-data"),
                FEED_STORAGE_DIR: join(directory, "duplicates-feeds"),
              }),
              { searchPath: twins },
            );

          const first = await run();
          assert.equal(first.state, "succeeded");
          assert.equal(first.counts.created.prefixes, 4);
          // Rows inserted, not legacy rows mapped.
          assert.equal(first.counts.created.cities, 1);
          assert.equal(first.counts.created.zipcodes, 2);
          assert.deepEqual(
            first.skipped.filter((skip) => skip.table === "Prefixes"),
            [],
          );

          const cities = (await admin.query("SELECT id, name FROM cities"))
            .rows;
          assert.deepEqual(
            cities.map((row) => row.name),
            ["San Francisco"],
          );
          const zipcodes = (
            await admin.query(
              "SELECT id, code, city_id FROM zipcodes ORDER BY code",
            )
          ).rows;
          assert.deepEqual(
            zipcodes.map((row) => [row.code, row.city_id]),
            [
              ["94107", cities[0].id],
              ["SW1A 1AA", cities[0].id],
            ],
          );
          // Both legacy ids of each pair name the one row.
          const mapped = async (table: string) =>
            (
              await admin.query(
                `SELECT legacy_id::int AS id, target_id FROM legacy_id_map
                  WHERE legacy_table = $1 ORDER BY legacy_id`,
                [table],
              )
            ).rows.map((row) => [row.id, row.target_id]);
          assert.deepEqual(await mapped("Cities"), [
            [1, cities[0].id],
            [2, cities[0].id],
          ]);
          assert.deepEqual(await mapped("Zipcodes"), [
            [1, zipcodes[0].id],
            [2, zipcodes[0].id],
            [3, zipcodes[1].id],
            [4, zipcodes[1].id],
          ]);
          assert.deepEqual(
            (
              await admin.query("SELECT DISTINCT city_id FROM prefixes")
            ).rows.map((row) => row.city_id),
            [cities[0].id],
          );

          // A rerun adds nothing, and a prefix annotated with the other
          // spelling is not a difference: the name ignores case there too.
          const again = await run();
          assert.equal(again.state, "succeeded");
          assert.deepEqual(again.counts.created, {
            users: 0,
            asns: 0,
            prefixes: 0,
            cities: 0,
            zipcodes: 0,
            feeds: 0,
          });
          // Existing counts target rows, not the legacy ids mapped onto them.
          assert.equal(again.counts.existing.cities, 1);
          assert.equal(again.counts.existing.zipcodes, 2);
          assert.deepEqual(again.differences, []);
          assert.equal(await count(admin, "cities"), 1);
          assert.equal(await count(admin, "zipcodes"), 2);
        },
      );

      await t.test(
        "legacy names are normalised before the case merge",
        async () => {
          // 2026-11-22 review, item 5: the importer writes cities and zipcodes
          // through the same normaliser as the app's add (NFC, one space per
          // whitespace run, trimmed), so legacy spellings that only differ by
          // it merge like a difference in case.
          const copy = join(directory, "normalised.sqlite");
          createCopy(copy, (db) => {
            db.prepare(
              "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
            ).run(1, "spaces@example.test", legacyHash("odd spaces"), 1);
            db.exec(
              "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(1,'64801',1,1,0)",
            );
            db.exec(
              "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'DE','Germany',0)",
            );
            const city = db.prepare(
              "INSERT INTO Cities(id,name,subdivision_id,country_id,is_deleted) VALUES(?,?,NULL,1,0)",
            );
            city.run(1, "Kowloon ");
            city.run(2, "kowloon");
            // A decomposed accent and a doubled space, then the NFC spelling.
            city.run(3, "Mo\u0301ng  Kok");
            city.run(4, "M\u00f3ng Kok");
            const zipcode = db.prepare(
              "INSERT INTO Zipcodes(id,name,city_id,is_deleted) VALUES(?,?,?,0)",
            );
            zipcode.run(1, "AB1  2CD", 1);
            zipcode.run(2, "ab1 2cd", 2);
            const prefix = db.prepare(
              "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,1,1,NULL,?,?,1,0)",
            );
            prefix.run(1, "198.51.100.0/26", 1, 1);
            prefix.run(2, "198.51.100.64/26", 2, 2);
            prefix.run(3, "198.51.100.128/26", 3, null);
            prefix.run(4, "198.51.100.192/26", 4, null);
          });
          const schema = await testSchema(admin, "import_normalised");
          await seedDictionary(admin);
          const run = () =>
            runMigrationImport(
              environment({
                PG_DATABASE_URL: databaseUrl(rootConfig.database),
                LEGACY_SQLITE_PATH: copy,
                DATA_DIR: join(directory, "normalised-data"),
                FEED_STORAGE_DIR: join(directory, "normalised-feeds"),
              }),
              { searchPath: schema },
            );

          const first = await run();
          assert.equal(first.state, "succeeded");
          assert.equal(first.counts.created.prefixes, 4);
          assert.equal(first.counts.created.cities, 2);
          assert.equal(first.counts.created.zipcodes, 1);
          assert.deepEqual(
            first.skipped.filter((skip) => skip.table === "Prefixes"),
            [],
          );
          const names = (await admin.query("SELECT name FROM cities")).rows
            .map((row) => row.name as string)
            .sort();
          assert.deepEqual(names, ["Kowloon", "M\u00f3ng Kok"]);
          assert.deepEqual(
            (await admin.query("SELECT code FROM zipcodes")).rows.map(
              (row) => row.code,
            ),
            ["AB1 2CD"],
          );
          assert.deepEqual(
            (
              await admin.query(
                `SELECT legacy_id::int AS id, c.name FROM legacy_id_map m
                   JOIN cities c ON c.id = m.target_id
                  WHERE m.legacy_table = 'Cities' ORDER BY legacy_id`,
              )
            ).rows.map((row) => [row.id, row.name]),
            [
              [1, "Kowloon"],
              [2, "Kowloon"],
              [3, "M\u00f3ng Kok"],
              [4, "M\u00f3ng Kok"],
            ],
          );

          // A rerun adds nothing and sees no difference.
          const again = await run();
          assert.equal(again.state, "succeeded");
          assert.deepEqual(again.counts.created, {
            users: 0,
            asns: 0,
            prefixes: 0,
            cities: 0,
            zipcodes: 0,
            feeds: 0,
          });
          assert.deepEqual(again.differences, []);
          assert.equal(await count(admin, "cities"), 2);
          assert.equal(await count(admin, "zipcodes"), 1);
        },
      );

      await t.test(
        "the CLI prints the report and writes the same bytes",
        async () => {
          const name = `geofeed_test_import_${randomUUID().replaceAll("-", "")}`;
          await admin.query(`CREATE DATABASE "${name}"`);
          try {
            const database = createPostgresPool(
              readPostgresConfig(
                { PG_DATABASE_URL: databaseUrl(name) },
                "migration",
              ),
            );
            try {
              // Migrate the new database through a connection to it, the way
              // the deployment runs `npm run pg:migrate`.
              const client = await database.connect();
              try {
                await migrateConnection(client);
              } finally {
                client.release();
              }
              const seed = await database.connect();
              try {
                await seedDictionary(seed);
              } finally {
                seed.release();
              }
              const reportPath = join(directory, "nested", "import.json");
              await mkdir(join(directory, "nested"), { recursive: true });
              const result = await cli(
                environment({
                  PG_DATABASE_URL: databaseUrl(name),
                  LEGACY_SQLITE_PATH: file,
                  MIGRATION_REPORT_PATH: reportPath,
                  DATA_DIR: dataDir,
                  FEED_STORAGE_DIR: storage,
                }),
              );
              assert.equal(result.code, 0, result.stderr);
              const report = JSON.parse(result.stdout) as ImportReport;
              assert.equal(report.state, "succeeded");
              assert.equal(report.source.path, file);
              // The CLI run publishes the same two files the library run did,
              // and says so on stderr as well.
              // A fresh database imports every account, so the record that
              // already existed in the schema above (64570, no file) is here too.
              assert.equal(report.counts.created.feeds, 2);
              assert.deepEqual(report.counts.feeds, {
                aliases: 5,
                missing: 2,
                invalid: 1,
                unchanged: 0,
                republished: 0,
              });
              assert.match(result.stderr, /legacy feeds: 2 version\(s\)/);
              assert.equal(await readFile(reportPath, "utf8"), result.stdout);
              assert.equal(
                (
                  await database.query(
                    "SELECT count(*)::int AS n FROM migration_runs",
                  )
                ).rows[0].n,
                1,
              );
              assert.match(result.stderr, /\[migration\]/);
              assert.doesNotMatch(result.stdout, /argon2id\$/);

              // The import has no report path of its own either: a link to the
              // copy is refused and the copy stays untouched.
              const alias = join(directory, "alias.json");
              await symlink(file, alias);
              const refused = await cli(
                environment({
                  PG_DATABASE_URL: databaseUrl(name),
                  LEGACY_SQLITE_PATH: file,
                  MIGRATION_REPORT_PATH: alias,
                  DATA_DIR: dataDir,
                  FEED_STORAGE_DIR: storage,
                }),
              );
              assert.notEqual(refused.code, 0);
              assert.match(refused.stderr, /must not be the legacy database/);
              // The import is committed by then, so the report is still printed
              // and only the exit code reports the unusable path.
              assert.equal(JSON.parse(refused.stdout).state, "succeeded");
              assert.deepEqual(await copyState(file), before);
            } finally {
              await database.end();
            }
          } finally {
            await dropDatabase(admin, name);
          }
        },
      );

      await t.test(
        "an unusable copy, target or configuration fails sanitized and non-zero",
        async () => {
          const missing = join(directory, "absent.sqlite");
          const unreadable = await cli(
            environment({
              PG_DATABASE_URL: databaseUrl(rootConfig.database),
              LEGACY_SQLITE_PATH: missing,
            }),
          );
          assert.notEqual(unreadable.code, 0);
          assert.equal(unreadable.stdout, "");
          assert.match(unreadable.stderr, /could not be read/);
          assert.ok(unreadable.stderr.includes(missing));
          assert.doesNotMatch(unreadable.stderr, /\n\s+at /);

          const notSqlite = join(directory, "not-a-database.sqlite");
          await writeFile(notSqlite, "this is not a SQLite database");
          const broken = await cli(
            environment({
              PG_DATABASE_URL: databaseUrl(rootConfig.database),
              LEGACY_SQLITE_PATH: notSqlite,
            }),
          );
          assert.notEqual(broken.code, 0);
          assert.equal(broken.stdout, "");
          assert.match(broken.stderr, /could not be read/);

          // No PostgreSQL configured: fail closed, naming the variable only.
          const unconfigured = await cli(
            environment({ LEGACY_SQLITE_PATH: file }),
          );
          assert.notEqual(unconfigured.code, 0);
          assert.equal(unconfigured.stdout, "");
          assert.match(unconfigured.stderr, /PG_DATABASE_URL is required/);
          assert.doesNotMatch(unconfigured.stderr, /postgresql:\/\//);

          // A target without the reviewed migrations is not usable.
          const name = `geofeed_test_import_${randomUUID().replaceAll("-", "")}`;
          await admin.query(`CREATE DATABASE "${name}"`);
          try {
            const unmigrated = await cli(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: file,
              }),
            );
            assert.notEqual(unmigrated.code, 0);
            assert.equal(unmigrated.stdout, "");
            assert.match(unmigrated.stderr, /pg:migrate/);
          } finally {
            await dropDatabase(admin, name);
          }
        },
      );

      // Nothing above may have changed the copy, its sidecars, or their mtimes.
      assert.ok(before[`${file}-wal`], "the copy must exercise a WAL sidecar");
      assert.deepEqual(await copyState(file), before);
    } finally {
      admin.release();
      await root.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
