import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import type { Pool, PoolClient } from "pg";
import {
  runCutoverCheck,
  type CutoverReport,
} from "../../src/infra/cutover/check";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { migrateConnection } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { runMigrationImport } from "../../src/infra/migration/import";
import { createTotp } from "../../src/infra/security/totp";
import { isPublicFeedSegment } from "../../src/modules/publication/domain/feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { testSchema } from "./catalog-fixture";

// Story 7.3: the final import reconciles what changed before the freeze, and
// `cutover:check` gates the switch on both. The matrix rows are the subtests:
// additions after a first import, an adopted row, a moved annotation, a changed
// feed, a missing feed, informational extras, and a readiness run that fails and
// then passes. The HTTP checks run against a real local server that serves the
// two published shapes through the same handlers the route uses.

const exec = promisify(execFile);
const rootConfig = readPostgresConfig(process.env, "test");

const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

// The legacy scheme `verifyPlainPassword` knows: sha256(sha256(plain) + salt).
const legacySalt = "m/tK+e3N:Pdn:SIwo4CN";
const legacyHash = (plain: string) =>
  createHash("sha256")
    .update(sha256(plain) + legacySalt, "utf8")
    .digest("hex");

const firstPassword = "first account password";
const secondPassword = "second account password";
const thirdPassword = "third account password";

const csvA =
  "192.0.2.0/24,US,US-CA,San Francisco,94107\r\n198.51.100.0/24,US,US-NY,New York,10001\r\n";
const csvAChanged =
  "192.0.2.0/24,US,US-CA,San Jose,95110\r\n198.51.100.0/24,US,US-NY,New York,10001\r\n";
const csvC = "2001:db8::/32,DE,DE-BY,Munich,80331\r\n";

const keyId = "cutover-test";
const mfaKey = randomBytes(32);
const mfaEnvironment = {
  IDENTITY_MFA_KEY_ID: keyId,
  IDENTITY_MFA_KEYS: JSON.stringify({ [keyId]: mfaKey.toString("base64") }),
};

function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user),
    secret = encodeURIComponent(rootConfig.password),
    host = rootConfig.host.includes(":")
      ? `[${rootConfig.host}]`
      : rootConfig.host,
    query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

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
  "DATABASE_PATH",
  "MIGRATION_REPORT_PATH",
  "CUTOVER_REPORT_PATH",
  "CUTOVER_EMAIL",
  "CUTOVER_PASSWORD",
  "CUTOVER_BASE_URL",
  "DATA_DIR",
  "FEED_STORAGE_DIR",
  "IDENTITY_MFA_KEY_ID",
  "IDENTITY_MFA_KEYS",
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
      ["--import", "tsx", "scripts/cutover-check.ts"],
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
    assert.ok(
      !failure.killed,
      "the cutover CLI must exit without being killed",
    );
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

type CopyOptions = {
  /** A record and a prefix added after the first import. */
  additions?: boolean;
  /** The annotated prefix moved to another city. */
  moved?: boolean;
  /** The bytes 64500 publishes. */
  feed?: string;
  /** Two more accounts sharing one address: an unresolved preflight conflict. */
  duplicateEmail?: boolean;
};

/**
 * The legacy copy this suite runs against. Three accounts, one number held by
 * two of them (so isolation has something to prove), two published files, one
 * aliased number with no file (the miss shape), and one record that the target
 * later withholds (the takedown shape).
 *
 *   Users    1 one, 2 two, 3 off, 4+5 one address (only with `duplicateEmail`)
 *   ASNs     1 one/64500 (published), 2 one/64501 (no file), 3 two/64500 (same
 *            number, other account), 4 off/64502 (published), 5 one/64503 (only
 *            with `additions`)
 *   Prefixes 1 annotated, 2 bare, 3 bare under two/64500, 4 bare under off,
 *            5 on US/California under one/64503 (only with `additions`), a
 *            code the target has retired
 */
function fillCopy(db: DatabaseSync, options: CopyOptions): void {
  const user = db.prepare(
    "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
  );
  user.run(1, "one@example.test", legacyHash(firstPassword), 1);
  user.run(2, "two@example.test", legacyHash(secondPassword), 1);
  user.run(3, "off@example.test", legacyHash(thirdPassword), 1);
  if (options.duplicateEmail) {
    // Two spellings of one address: the preflight calls both a conflict and the
    // import brings neither across, which is the gate's "unresolved conflict".
    user.run(4, "duplicate@example.test", legacyHash("first duplicate"), 1);
    user.run(5, " Duplicate@Example.test ", legacyHash("second duplicate"), 1);
  }

  const asn = db.prepare(
    "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(?,?,?,?,?)",
  );
  asn.run(1, "64500", 1, 1, 0);
  asn.run(2, "64501", 1, 1, 0);
  asn.run(3, "64500", 2, 1, 0);
  asn.run(4, "64502", 3, 1, 0);
  if (options.additions) asn.run(5, "64503", 1, 1, 0);

  const prefix = db.prepare(
    "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  // 1 US/California/San Francisco/94107, or DE/Bavaria/Berlin when moved.
  prefix.run(
    1,
    "192.0.2.0/24",
    1,
    options.moved ? 2 : 1,
    options.moved ? 2 : 1,
    options.moved ? 2 : 1,
    options.moved ? null : 1,
    1,
    0,
  );
  prefix.run(2, "198.51.100.0/24", 2, null, null, null, null, 1, 0);
  prefix.run(3, "203.0.113.0/24", 3, null, null, null, null, 1, 0);
  prefix.run(4, "2001:db8::/32", 4, null, null, null, null, 1, 0);
  if (options.additions)
    prefix.run(5, "203.0.114.0/24", 5, 1, 1, null, null, 1, 0);

  db.exec(
    "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'US','United States',0),(2,'DE','Germany',0)",
  );
  db.exec(
    "INSERT INTO Subdivisions(id,code_3166_2,name,country_id,is_deleted) VALUES(1,'CA','California',1,0),(2,'BY','Bavaria',2,0)",
  );
  db.exec(
    "INSERT INTO Cities(id,name,subdivision_id,country_id,is_deleted) VALUES(1,'San Francisco',1,NULL,0),(2,'Berlin',2,NULL,0)",
  );
  db.exec(
    "INSERT INTO Zipcodes(id,name,city_id,is_deleted) VALUES(1,'94107',1,0)",
  );
}

/** Build a copy the way a real one is built: WAL mode, then copy the sidecars. */
function createCopy(file: string, fill: (db: DatabaseSync) => void): void {
  const live = `${file}.live`;
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${live}${suffix}`, { force: true });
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
 * US-CA is retired, as an ISO 3166 sync leaves a code no release lists (epic
 * 10, story 3). A legacy annotation is the row's stored value, so the first
 * import and a reconcile that adds a prefix both carry it across.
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

/**
 * The route's own wiring behind a real socket: one dynamic segment, the `f_`
 * reader for a public id and the legacy reader for a digit, with the database
 * gate and the file store the route passes them.
 */
async function serve(
  pool: Pool,
  storageRoot: string,
): Promise<{ url: string; instance: Server }> {
  const publication = new PostgresPublication(pool);
  const files = new FileFeedStore(storageRoot);
  const handlers = publicationHandlers(() => ({ feeds: publication, files }));
  const instance = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      const match = /^\/geofeed\/([^/]+)\/geofeed\.csv$/.exec(path);
      if (!match) {
        response.writeHead(404).end();
        return;
      }
      const id = decodeURIComponent(match[1]);
      const answer = isPublicFeedSegment(id)
        ? await handlers.read(id)
        : await legacyGeofeedResponse(
            id,
            (asNumber) => publication.legacyAddress(asNumber),
            (versionId) => files.readFeedVersion(versionId),
          );
      response.writeHead(
        answer.status,
        Object.fromEntries(answer.headers.entries()),
      );
      response.end(Buffer.from(await answer.arrayBuffer()));
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) =>
    instance.listen(0, "127.0.0.1", resolve),
  );
  return {
    url: `http://127.0.0.1:${(instance.address() as AddressInfo).port}`,
    instance,
  };
}

test(
  "the cutover gate reconciles the frozen copy and blocks while anything disagrees (real PostgreSQL)",
  { timeout: 300_000 },
  async (t) => {
    const root = createPostgresPool(rootConfig);
    const admin = await root.connect();
    const directory = await mkdtemp(join(tmpdir(), "geofeed-cutover-"));
    const dataDir = join(directory, "data");
    const storage = join(directory, "feeds");
    const copy = join(directory, "legacy.sqlite");
    const legacyFiles = join(dataDir, "geofeed");
    let target: Pool | undefined;
    let server: Server | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      const schema = await testSchema(admin, "cutover");
      await seedDictionary(admin);

      /** Write the copy and the old published tree this run reads. */
      const freeze = async (options: CopyOptions = {}, file = copy) => {
        createCopy(file, (db) => fillCopy(db, options));
        await rm(legacyFiles, { recursive: true, force: true });
        for (const [asn, csv] of [
          ["64500", options.feed ?? csvA],
          ["64502", csvC],
        ] as const) {
          await mkdir(join(legacyFiles, asn), { recursive: true });
          await writeFile(join(legacyFiles, asn, "geofeed.csv"), csv);
        }
      };
      await freeze();

      const importCopy = () =>
        runMigrationImport(
          environment({
            PG_DATABASE_URL: databaseUrl(rootConfig.database),
            LEGACY_SQLITE_PATH: copy,
            DATA_DIR: dataDir,
            FEED_STORAGE_DIR: storage,
          }),
          { searchPath: schema },
        );

      const check = (values: Record<string, string | null> = {}) =>
        runCutoverCheck(
          environment({
            PG_DATABASE_URL: databaseUrl(rootConfig.database),
            LEGACY_SQLITE_PATH: copy,
            DATA_DIR: dataDir,
            FEED_STORAGE_DIR: storage,
            CUTOVER_EMAIL: "one@example.test",
            CUTOVER_PASSWORD: firstPassword,
            ...(server ? { CUTOVER_BASE_URL: baseUrl } : {}),
            ...mfaEnvironment,
            ...values,
          }),
          { searchPath: schema, httpTimeoutMs: 5_000 },
        );

      let baseUrl = "";

      const imported = await importCopy();
      assert.equal(imported.state, "succeeded");
      assert.deepEqual(
        imported.skipped.map((row) => `${row.table}:${row.id}:${row.reason}`),
        ["Feeds:2:missing", "Feeds:3:conflict"],
      );
      assert.deepEqual(imported.differences, []);
      assert.equal(imported.counts.created.users, 3);
      assert.equal(imported.counts.created.asns, 4);
      assert.equal(imported.counts.created.prefixes, 4);
      assert.equal(imported.counts.created.feeds, 2);
      assert.deepEqual(imported.counts.feeds, {
        aliases: 3,
        missing: 1,
        invalid: 0,
        unchanged: 0,
        republished: 0,
      });

      // A TOTP factor on the supplied account, so the MFA check has something to
      // decrypt rather than reporting "none".
      const account = (
        await admin.query(
          "SELECT id FROM users WHERE email = 'one@example.test'",
        )
      ).rows[0].id as string;
      const credentialId = randomUUID();
      const totp = createTotp(
        { active: keyId, keys: { [keyId]: mfaKey } },
        account,
        credentialId,
        "one@example.test",
      );
      await admin.query(
        "INSERT INTO mfa_accounts (user_id, enabled) VALUES ($1, true)",
        [account],
      );
      await admin.query(
        `INSERT INTO mfa_credentials (id, user_id, key_id, ciphertext)
         VALUES ($1, $2, $3, $4)`,
        [credentialId, account, totp.keyId, totp.ciphertext],
      );

      // The record the takedown check withholds. Its pointer and bytes stay; only
      // the gate's answer changes, which is exactly what the HTTP check reads.
      const offRecord = (
        await admin.query(
          `SELECT a.id FROM user_asns a JOIN users u ON u.id = a.user_id
            WHERE u.email = 'off@example.test' AND a.as_number = 64502`,
        )
      ).rows[0].id as string;
      await admin.query(
        "UPDATE user_asns SET moderation_block = true, revision = revision + 1 WHERE id = $1",
        [offRecord],
      );

      target = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: schema }),
      );
      target.on("error", () => {});
      const serving = await serve(target, storage);
      server = serving.instance;
      baseUrl = serving.url;

      await t.test(
        "a clean, fully reconciled copy passes every check",
        async () => {
          const before = await copyState(copy);
          const report = await check();
          assert.equal(
            report.state,
            "succeeded",
            JSON.stringify(report.differences) +
              JSON.stringify(report.checks.database) +
              JSON.stringify(report.checks.http),
          );
          assert.equal(report.counts.blocking, 0);
          assert.equal(report.counts.informational, 0);
          assert.deepEqual(report.differences, []);
          assert.equal(report.source.path, copy);
          assert.equal(report.source.sha256, imported.source.sha256);
          assert.deepEqual(report.source.sidecars, ["-wal"]);
          assert.ok(Date.parse(report.checkedAt) > 0);
          assert.equal(report.importRun.id, imported.runId);
          assert.equal(report.importRun.state, "succeeded");

          const { database, http } = report.checks;
          assert.equal(database.login.state, "verified");
          assert.equal(database.login.email, "one@example.test");
          assert.equal(database.login.accountStatus, "active");
          assert.equal(database.mfa.state, "verified");
          assert.equal(database.mfa.credentials, 1);
          assert.equal(database.mfa.decrypted, 1);
          assert.equal(database.mfa.enrolled, true);
          assert.equal(database.isolation.state, "verified");
          assert.equal(database.isolation.accounts, 3);
          assert.equal(database.isolation.compared, 3);
          assert.equal(database.isolation.sharedNumbers, 1);
          assert.equal(database.isolation.mismatchedAccounts, 0);
          assert.equal(database.takedown.state, "verified");
          assert.equal(database.takedown.pointers, 2);
          assert.equal(database.takedown.served, 1);
          assert.equal(database.takedown.withheld, 1);
          assert.equal(database.takedown.inconsistent, 0);

          assert.equal(http.baseUrl, baseUrl);
          for (const shape of [
            "public",
            "legacy",
            "missing",
            "legacyMissing",
            "withheld",
          ] as const) {
            assert.equal(http[shape].state, "verified", shape);
            assert.equal(http[shape].blocking, false, shape);
            assert.match(http[shape].proved, /\S/, shape);
          }
          assert.equal(http.public.status, 200);
          assert.equal(http.legacy.status, 200);
          assert.equal(http.missing.status, 404);
          assert.equal(http.legacyMissing.status, 404);
          assert.equal(http.withheld.status, 404);
          // The digit miss is a number with no alias and no file, not an `f_` id.
          assert.match(
            http.legacyMissing.url!,
            /\/geofeed\/42949672\d{2}\/geofeed\.csv$/,
          );
          assert.match(
            http.withheld.proved + http.missing.proved,
            /no-store|404/,
          );
          // The two published shapes serve the same record's bytes.
          assert.match(
            http.public.url!,
            /\/geofeed\/f_[0-9a-f-]+\/geofeed\.csv$/,
          );
          assert.match(http.legacy.url!, /\/geofeed\/64500\/geofeed\.csv$/);

          // Every check says what it proved; none of them presents a skip as a
          // pass, and nothing in the record carries a credential.
          for (const entry of [
            database.login,
            database.mfa,
            database.isolation,
            database.takedown,
            ...Object.values(http).filter(
              (value): value is typeof http.public =>
                typeof value === "object" && value !== null,
            ),
          ])
            assert.match(entry.proved, /\S/);
          const json = JSON.stringify(report);
          for (const secret of [firstPassword, legacyHash(firstPassword)])
            assert.ok(!json.includes(secret));
          assert.doesNotMatch(json, /argon2id\$/);

          // The gate read its inputs and wrote nothing: the copy's bytes and
          // mtimes are unchanged and every target row is still there.
          assert.deepEqual(await copyState(copy), before);
          assert.equal(await count(admin, "users"), 3);
          assert.equal(await count(admin, "user_asns"), 4);
          assert.equal(await count(admin, "prefixes"), 4);
        },
      );

      await t.test(
        "a copy changed after the first import is a blocking difference until it is reconciled",
        async () => {
          // A record, a prefix and new bytes appeared; one annotation was moved.
          await freeze({ additions: true, moved: true, feed: csvAChanged });

          const blocked = await check();
          assert.equal(blocked.state, "failed");
          const kinds = blocked.differences
            .filter((row) => row.blocking && row.kind !== "import_run")
            .map((row) => `${row.kind}:${row.table}:${row.id}`);
          assert.deepEqual(
            kinds.sort(),
            [
              "alias:Feeds:5",
              "annotation:Prefixes:1",
              "missing_prefix:Prefixes:5",
              "missing_record:ASNs:5",
              "stale_feed:Feeds:1",
            ].sort(),
          );
          // No run carries this digest yet: the final import has not run on it.
          assert.equal(blocked.importRun.id, null);
          assert.ok(
            blocked.differences.some(
              (row) =>
                row.kind === "import_run" &&
                row.blocking &&
                row.id === blocked.source.sha256.slice(0, 12),
            ),
          );
          assert.equal(blocked.counts.informational, 0);

          // The reconcile adds what appeared, republishes the changed file and
          // records the moved annotation without touching the target row.
          const before = (
            await admin.query(
              `SELECT p.country_code, p.subdivision_code, p.city_id, p.zipcode_id
                 FROM prefixes p JOIN user_asns a ON a.id = p.user_asn_id
                 JOIN users u ON u.id = a.user_id
                WHERE u.email = 'one@example.test' AND p.canonical_cidr = '192.0.2.0/24'`,
            )
          ).rows[0];
          const versionsBefore = await count(admin, "feed_versions");
          const reconciled = await importCopy();
          assert.equal(reconciled.state, "succeeded");
          assert.equal(reconciled.counts.created.asns, 1);
          assert.equal(reconciled.counts.created.prefixes, 1);
          // The prefix that appeared is on US-CA, which the target retired:
          // the reconcile creates it as stored instead of refusing the code,
          // and the skip list below does not name it.
          assert.deepEqual(
            (
              await admin.query(
                `SELECT p.country_code, p.subdivision_code,
                        s.retired_at IS NOT NULL AS retired
                   FROM prefixes p
                   JOIN subdivisions s
                     ON s.country_code = p.country_code
                    AND s.code = p.subdivision_code
                  WHERE p.canonical_cidr = '203.0.114.0/24'`,
              )
            ).rows,
            [{ country_code: "US", subdivision_code: "CA", retired: true }],
          );
          assert.equal(reconciled.counts.created.feeds, 1);
          assert.equal(reconciled.counts.adopted.asns, 0);
          assert.equal(reconciled.counts.adopted.prefixes, 0);
          assert.deepEqual(reconciled.counts.feeds, {
            aliases: 1,
            missing: 2,
            invalid: 0,
            unchanged: 1,
            republished: 1,
          });
          assert.deepEqual(
            reconciled.differences.map(
              (row) => `${row.table}:${row.id}:${row.kind}`,
            ),
            ["Prefixes:1:annotation"],
          );
          assert.deepEqual(
            reconciled.skipped.map(
              (row) => `${row.table}:${row.id}:${row.reason}`,
            ),
            ["Feeds:2:missing", "Feeds:3:conflict", "Feeds:5:missing"],
          );

          // The target row is exactly as it was: no annotation was written over.
          assert.deepEqual(
            (
              await admin.query(
                `SELECT p.country_code, p.subdivision_code, p.city_id, p.zipcode_id
                   FROM prefixes p JOIN user_asns a ON a.id = p.user_asn_id
                   JOIN users u ON u.id = a.user_id
                  WHERE u.email = 'one@example.test' AND p.canonical_cidr = '192.0.2.0/24'`,
              )
            ).rows[0],
            before,
          );
          // The changed file is one new version, and the alias never moved.
          assert.equal(await count(admin, "feed_versions"), versionsBefore + 1);
          const served = (
            await admin.query(
              `SELECT v.version, v.content_sha256, g.user_asn_id
                 FROM feed_pointers p
                 JOIN feed_versions v ON v.id = p.version_id
                 JOIN user_asns a ON a.id = p.user_asn_id
                 JOIN users u ON u.id = a.user_id
                 JOIN legacy_feed_aliases g ON g.user_asn_id = a.id
                WHERE u.email = 'one@example.test' AND a.as_number = 64500`,
            )
          ).rows[0];
          assert.equal(served.version, 2);
          assert.equal(served.content_sha256, sha256(csvAChanged));

          // A third run on the same frozen copy adds nothing and repeats the one
          // difference it cannot resolve on its own.
          const again = await importCopy();
          assert.equal(again.state, "succeeded");
          assert.equal(again.counts.created.users, 0);
          assert.equal(again.counts.created.asns, 0);
          assert.equal(again.counts.created.prefixes, 0);
          assert.equal(again.counts.created.feeds, 0);
          assert.deepEqual(again.counts.feeds, {
            aliases: 0,
            missing: 2,
            invalid: 0,
            unchanged: 2,
            republished: 0,
          });
          assert.deepEqual(
            again.differences.map(
              (row) => `${row.table}:${row.id}:${row.kind}`,
            ),
            ["Prefixes:1:annotation"],
          );

          const now = await check();
          assert.equal(now.state, "failed");
          assert.deepEqual(
            now.differences.map((row) => `${row.kind}:${row.table}:${row.id}`),
            ["annotation:Prefixes:1"],
          );
          assert.equal(now.importRun.state, "succeeded");
          assert.equal(now.checks.http.public.state, "verified");
          assert.equal(now.checks.http.legacy.state, "verified");
        },
      );

      await t.test(
        "a target row that already matches is adopted without duplication",
        async () => {
          const record = (
            await admin.query(
              `SELECT a.id FROM user_asns a JOIN users u ON u.id = a.user_id
                WHERE u.email = 'two@example.test' AND a.as_number = 64500`,
            )
          ).rows[0].id as string;
          await admin.query(
            `DELETE FROM legacy_id_map
              WHERE user_id = $1 AND legacy_table IN ('ASNs', 'Prefixes')`,
            [
              (
                await admin.query(
                  "SELECT id FROM users WHERE email = 'two@example.test'",
                )
              ).rows[0].id,
            ],
          );
          const records = await count(admin, "user_asns");
          const prefixes = await count(admin, "prefixes");

          const report = await importCopy();
          assert.equal(report.counts.created.asns, 0);
          assert.equal(report.counts.created.prefixes, 0);
          assert.equal(report.counts.adopted.asns, 1);
          assert.equal(report.counts.adopted.prefixes, 1);
          assert.equal(await count(admin, "user_asns"), records);
          assert.equal(await count(admin, "prefixes"), prefixes);
          // The map row is back and names the row that was already there.
          const mapped = (
            await admin.query(
              `SELECT m.target_id FROM legacy_id_map m
                 JOIN users u ON u.id = m.user_id
                WHERE u.email = 'two@example.test' AND m.legacy_table = 'ASNs'
                  AND m.legacy_id = 3`,
            )
          ).rows[0].target_id;
          assert.equal(mapped, record);
          // Nothing about the adopted rows was rewritten.
          assert.deepEqual(
            (
              await admin.query(
                `SELECT as_number::text AS number, revision, deleted_at
                   FROM user_asns WHERE id = $1`,
                [record],
              )
            ).rows[0],
            { number: "64500", revision: 1, deleted_at: null },
          );
        },
      );

      await t.test(
        "a feed the copy lost is recorded and blocks while the target still serves it",
        async () => {
          await rm(join(legacyFiles, "64500"), {
            recursive: true,
            force: true,
          });
          const versions = await count(admin, "feed_versions");
          const report = await importCopy();
          assert.deepEqual(
            report.differences.map(
              (row) => `${row.table}:${row.id}:${row.kind}`,
            ),
            ["Prefixes:1:annotation", "Feeds:1:missing_feed"],
          );
          assert.ok(
            report.skipped.some(
              (row) =>
                row.table === "Feeds" &&
                row.id === "1" &&
                row.reason === "missing",
            ),
          );
          // Nothing was published and the pointer did not move.
          assert.equal(await count(admin, "feed_versions"), versions);

          const blocked = await check();
          assert.equal(blocked.state, "failed");
          assert.deepEqual(
            blocked.differences
              .filter((row) => row.blocking)
              .map((row) => `${row.kind}:${row.table}:${row.id}`)
              .sort(),
            ["annotation:Prefixes:1", "missing_feed:Feeds:1"],
          );
          // The published shape still answers: the target is untouched.
          assert.equal(blocked.checks.http.public.state, "verified");

          // Putting the file back reconciles to nothing new.
          await mkdir(join(legacyFiles, "64500"), { recursive: true });
          await writeFile(
            join(legacyFiles, "64500", "geofeed.csv"),
            csvAChanged,
          );
          const restored = await importCopy();
          assert.deepEqual(
            restored.differences.map(
              (row) => `${row.table}:${row.id}:${row.kind}`,
            ),
            ["Prefixes:1:annotation"],
          );
          assert.equal(restored.counts.feeds.unchanged, 2);
          assert.equal(await count(admin, "feed_versions"), versions);
        },
      );

      await t.test(
        "rows only the target has are informational and are never deleted",
        async () => {
          // A new account, a record added to one of the copy's own accounts, and a
          // prefix under a record the copy already has: three shapes the target can
          // hold and the frozen copy cannot describe.
          await admin.query(
            `INSERT INTO users (email, password_hash, credential_scheme, status, email_verified_at, verification_source)
             VALUES ('extra@example.test', 'test-only', 'argon2id', 'active', clock_timestamp(), 'email')`,
          );
          const owner = (
            await admin.query(
              "SELECT id FROM users WHERE email = 'one@example.test'",
            )
          ).rows[0].id as string;
          await admin.query(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64599)",
            [owner],
          );
          const unchanged = (
            await admin.query(
              `SELECT a.id FROM user_asns a JOIN users u ON u.id = a.user_id
                WHERE u.email = 'one@example.test' AND a.as_number = 64501`,
            )
          ).rows[0].id as string;
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr)
             VALUES ($1, $2, '10.0.0.0/8')`,
            [owner, unchanged],
          );

          const report = await check();
          assert.equal(report.state, "failed");
          assert.deepEqual(
            report.differences
              .filter((row) => row.blocking)
              .map((row) => `${row.kind}:${row.table}:${row.id}`),
            ["annotation:Prefixes:1"],
          );
          const informational = report.differences.filter(
            (row) => !row.blocking,
          );
          assert.equal(informational.length, 3);
          assert.deepEqual(informational.map((row) => row.kind).sort(), [
            "extra_account",
            "extra_prefix",
            "extra_record",
          ]);
          assert.equal(report.counts.informational, 3);
          assert.equal(report.counts.byKind.extra_record, 1);

          // The informational rows are still there: nothing is ever deleted.
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM users WHERE email = 'extra@example.test'",
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM user_asns WHERE as_number = 64599",
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM prefixes WHERE canonical_cidr = '10.0.0.0/8'",
              )
            ).rows[0].n,
            1,
          );
        },
      );

      await t.test(
        "the gate fails on a check and passes once it is fixed",
        async () => {
          // A wrong password fails the login check.
          const wrongPassword = await check({
            CUTOVER_PASSWORD: "not the password",
          });
          assert.equal(wrongPassword.state, "failed");
          assert.equal(wrongPassword.checks.database.login.state, "failed");
          assert.equal(wrongPassword.checks.database.login.blocking, true);

          // A base URL nothing answers fails every HTTP check.
          const unreachable = await check({
            CUTOVER_BASE_URL: "http://127.0.0.1:1",
          });
          assert.equal(unreachable.state, "failed");
          for (const shape of [
            "public",
            "legacy",
            "missing",
            "legacyMissing",
            "withheld",
          ] as const) {
            assert.equal(unreachable.checks.http[shape].state, "failed", shape);
            assert.equal(unreachable.checks.http[shape].blocking, true, shape);
          }

          // A missing base URL is not a pass either.
          const unset = await check({ CUTOVER_BASE_URL: null });
          assert.equal(unset.state, "failed");
          assert.equal(unset.checks.http.public.state, "skipped");
          assert.equal(unset.checks.http.public.blocking, true);

          // A status the two sides disagree about is a blocking conflict: the
          // import records the same disagreement and never repairs it.
          await admin.query(
            "UPDATE users SET status = 'disabled' WHERE email = 'two@example.test'",
          );
          const revoked = await check();
          assert.equal(revoked.state, "failed");
          assert.ok(
            revoked.differences.some(
              (row) =>
                row.kind === "conflict" &&
                row.table === "Users" &&
                row.blocking,
            ),
            JSON.stringify(revoked.differences),
          );
          await admin.query(
            "UPDATE users SET status = 'active' WHERE email = 'two@example.test'",
          );

          // The operator accepts the copy's location as the target's: the one
          // blocking difference is resolved by a real row, not by the gate.
          const one = (
            await admin.query(
              "SELECT id FROM users WHERE email = 'one@example.test'",
            )
          ).rows[0].id as string;
          const city = (
            await admin.query(
              `INSERT INTO cities (user_id, country_code, subdivision_code, name)
               VALUES ($1, 'DE', 'BY', 'Berlin') RETURNING id`,
              [one],
            )
          ).rows[0].id as string;
          await admin.query(
            `UPDATE prefixes
                SET country_code = 'DE', subdivision_code = 'BY', city_id = $2, zipcode_id = NULL
              WHERE user_id = $1 AND canonical_cidr = '192.0.2.0/24'`,
            [one, city],
          );

          const passed = await check();
          assert.equal(passed.state, "succeeded");
          assert.equal(passed.counts.blocking, 0);
          assert.equal(passed.counts.informational, 3);
          assert.equal(passed.checks.database.login.state, "verified");
          assert.equal(passed.checks.http.public.state, "verified");
        },
      );

      await t.test(
        "the CLI prints the record, writes the same bytes and exits with the gate",
        async () => {
          // The CLI has no in-process search-path hook, so it gets a database of
          // its own: migrated, seeded, imported from the same frozen copy and
          // served by its own local socket.
          const name = `geofeed_test_cutover_${randomUUID().replaceAll("-", "")}`;
          await admin.query(`CREATE DATABASE "${name}"`);
          const cliStorage = join(directory, "feeds-cli");
          let database: Pool | undefined;
          let cliServer: Server | undefined;
          try {
            database = createPostgresPool(
              readPostgresConfig(
                { PG_DATABASE_URL: databaseUrl(name) },
                "migration",
              ),
            );
            database.on("error", () => {});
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
            const fresh = await runMigrationImport(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: copy,
                DATA_DIR: dataDir,
                FEED_STORAGE_DIR: cliStorage,
              }),
            );
            assert.equal(fresh.state, "succeeded");
            assert.deepEqual(fresh.differences, []);

            const cliServing = await serve(database, cliStorage);
            cliServer = cliServing.instance;

            const reportPath = join(directory, "cutover.json");
            const result = await cli(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: copy,
                DATA_DIR: dataDir,
                FEED_STORAGE_DIR: cliStorage,
                CUTOVER_EMAIL: "one@example.test",
                CUTOVER_PASSWORD: firstPassword,
                CUTOVER_BASE_URL: cliServing.url,
                CUTOVER_REPORT_PATH: reportPath,
                ...mfaEnvironment,
              }),
            );
            assert.equal(result.code, 0, result.stderr);
            const report = JSON.parse(result.stdout) as CutoverReport;
            assert.equal(report.state, "succeeded");
            assert.equal(report.source.sha256, fresh.source.sha256);
            assert.equal(await readFile(reportPath, "utf8"), result.stdout);
            assert.match(result.stderr, /"scope":"cutover"/);
            assert.equal(report.checks.http.baseUrl, cliServing.url);
            // No TOTP factor was migrated: the MFA check proves only that there
            // is nothing to decrypt, and never reports that as a pass.
            assert.equal(report.checks.database.mfa.state, "none");
            assert.equal(report.checks.database.mfa.blocking, false);
            // The operator line carries counts and states, never a credential.
            assert.doesNotMatch(result.stderr, new RegExp(firstPassword));

            // A blocking run exits non-zero with the same report shape.
            const blocked = await cli(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: copy,
                DATA_DIR: dataDir,
                FEED_STORAGE_DIR: cliStorage,
                CUTOVER_EMAIL: "one@example.test",
                CUTOVER_PASSWORD: "not the password",
                CUTOVER_BASE_URL: cliServing.url,
                ...mfaEnvironment,
              }),
            );
            assert.notEqual(blocked.code, 0);
            const blockedReport = JSON.parse(blocked.stdout) as CutoverReport;
            assert.equal(blockedReport.state, "failed");
            assert.equal(blockedReport.checks.database.login.state, "failed");
            assert.equal(blockedReport.checks.database.login.blocking, true);
            // A failed check blocks the gate on its own, with no difference to
            // point at: the exit code is the gate, not the difference count.
            assert.equal(blockedReport.counts.blocking, 0);

            // The unresolved-conflict row of the matrix: a copy whose two
            // accounts share one address can never be imported, and the gate has
            // to say so by name and exit non-zero.
            const conflictCopy = join(directory, "conflict.sqlite");
            await freeze(
              {
                additions: true,
                moved: true,
                feed: csvAChanged,
                duplicateEmail: true,
              },
              conflictCopy,
            );
            const conflictImport = await runMigrationImport(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: conflictCopy,
                DATA_DIR: dataDir,
                FEED_STORAGE_DIR: cliStorage,
              }),
            );
            assert.equal(conflictImport.state, "succeeded");
            assert.deepEqual(
              conflictImport.skipped
                .filter((row) => row.table === "Users")
                .map((row) => `${row.id}:${row.reason}`),
              ["4:conflict", "5:conflict"],
            );
            const conflictRun = await cli(
              environment({
                PG_DATABASE_URL: databaseUrl(name),
                LEGACY_SQLITE_PATH: conflictCopy,
                DATA_DIR: dataDir,
                FEED_STORAGE_DIR: cliStorage,
                CUTOVER_EMAIL: "one@example.test",
                CUTOVER_PASSWORD: firstPassword,
                CUTOVER_BASE_URL: cliServing.url,
                ...mfaEnvironment,
              }),
            );
            assert.notEqual(conflictRun.code, 0);
            const conflictReport = JSON.parse(
              conflictRun.stdout,
            ) as CutoverReport;
            assert.equal(conflictReport.state, "failed");
            assert.deepEqual(
              conflictReport.differences
                .filter((row) => row.kind === "conflict")
                .map((row) => `${row.table}:${row.id}`)
                .sort(),
              ["Users:4", "Users:5"],
            );
            assert.equal(
              conflictReport.checks.database.login.state,
              "verified",
            );
          } finally {
            if (cliServer)
              await new Promise<void>((resolve) =>
                cliServer!.close(() => resolve()),
              );
            await database?.end().catch(() => undefined);
            await dropDatabase(admin, name);
          }

          // An unusable base URL fails before anything is compared.
          const invalid = await cli(
            environment({
              PG_DATABASE_URL: databaseUrl(rootConfig.database),
              LEGACY_SQLITE_PATH: copy,
              CUTOVER_BASE_URL: "ftp://example.test",
            }),
          );
          assert.notEqual(invalid.code, 0);
          assert.equal(invalid.stdout, "");
          assert.match(invalid.stderr, /http\(s\) URL/);
        },
      );

      await t.test(
        "an unreadable copy or a missing database configuration fails sanitized",
        async () => {
          const absent = await cli(
            environment({
              PG_DATABASE_URL: databaseUrl(rootConfig.database),
              LEGACY_SQLITE_PATH: join(directory, "absent.sqlite"),
            }),
          );
          assert.notEqual(absent.code, 0);
          assert.equal(absent.stdout, "");
          assert.match(absent.stderr, /could not be read/);
          assert.doesNotMatch(absent.stderr, /\n\s+at /);

          const unconfigured = await cli(
            environment({ LEGACY_SQLITE_PATH: copy }),
          );
          assert.notEqual(unconfigured.code, 0);
          assert.equal(unconfigured.stdout, "");
          assert.match(unconfigured.stderr, /PG_DATABASE_URL is required/);
          assert.doesNotMatch(unconfigured.stderr, /postgresql:\/\//);
        },
      );
    } finally {
      if (server)
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      await target?.end().catch(() => undefined);
      admin.release();
      await root.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
