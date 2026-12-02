import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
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
import { findingKinds } from "../../src/infra/migration/preflight";

const exec = promisify(execFile);

// A real legacy scheme hash: 64 lower-case hex characters. It must never appear
// in the report, the summary or an error message.
const legacyHash = "5f4dcc3b5aa765d61d8327deb882cf99".repeat(2);
const argonHash = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA";
const unknownHash = "scrypt$16384$8$1$c2FsdA$not-a-known-scheme";

// The dictionary tables carry the columns the import reads as well; the report
// only ever looks at `id`/`is_deleted`, but both commands open the same copy the
// same way, and a real one has these columns.
const legacyTables = `
  CREATE TABLE Users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL, is_active INTEGER NOT NULL);
  CREATE TABLE ASNs (id INTEGER PRIMARY KEY, as_number TEXT NOT NULL, user_id INTEGER NOT NULL, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
  CREATE TABLE Prefixes (id INTEGER PRIMARY KEY, prefix TEXT NOT NULL, asn_id INTEGER NOT NULL, country_id INTEGER, subdivision_id INTEGER, city_id INTEGER, zipcode_id INTEGER, is_active INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
  CREATE TABLE Countries (id INTEGER PRIMARY KEY, alpha_2_code TEXT NOT NULL, name TEXT NOT NULL, is_deleted INTEGER NOT NULL);
  CREATE TABLE Subdivisions (id INTEGER PRIMARY KEY, code_3166_2 TEXT NOT NULL, name TEXT, country_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
  CREATE TABLE Cities (id INTEGER PRIMARY KEY, name TEXT, subdivision_id INTEGER, country_id INTEGER, is_deleted INTEGER NOT NULL);
  CREATE TABLE Zipcodes (id INTEGER PRIMARY KEY, name TEXT, city_id INTEGER NOT NULL, is_deleted INTEGER NOT NULL);
`;

/**
 * Build a copy the way a real one is built: in WAL mode, then copy the database
 * and its `-wal` sidecar while the writer is still open. Everything committed
 * lives in the sidecar, so the report contents also prove the reader sees it, and
 * the "copy is unchanged" assertions below cover both files. Closing the writer
 * would checkpoint and delete the sidecar again.
 */
function createCopy(file: string, fill: (db: DatabaseSync) => void): void {
  const live = `${file}.live`;
  const db = new DatabaseSync(live);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(legacyTables);
    fill(db);
    copyFileSync(live, file);
    copyFileSync(`${live}-wal`, `${file}-wal`);
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${live}${suffix}`, { force: true });
}

/**
 * Exactly one instance of every conflict, plus clean rows, so a count of 0 for any
 * kind would mean a rule stopped working. Rows 18 and the clean fixture below
 * cover retired prefixes: they are not imported, so they must not collide or be
 * annotated — but their own orphan reason is still reported.
 *   Users      1 clean, 2+3 duplicate address (case and spaces), 4 unknown hash,
 *              5 disabled owner
 *   ASNs       1+2 duplicate number in one account, 3 non-numeric, 4 zero,
 *              5 out of range, 6 owner disabled, 7 soft-deleted, 8 owner missing,
 *              9 clean, 10 inactive
 *   Prefixes   clean IPv4/IPv6, child without country, soft-deleted subdivision,
 *              soft-deleted city, missing zipcode, invalid CIDR, duplicate CIDR
 *              (IPv4 and two spellings of one IPv6), one orphan per reason, and a
 *              retired row under a soft-deleted record
 */
function conflictedRows(db: DatabaseSync): void {
  const user = db.prepare(
    "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
  );
  user.run(1, "clean@example.test", legacyHash, 1);
  user.run(2, "Dup@Example.test ", legacyHash, 1);
  user.run(3, " dup@example.test", legacyHash, 1);
  user.run(4, "unknown@example.test", unknownHash, 1);
  user.run(5, "inactive@example.test", legacyHash, 0);

  const asn = db.prepare(
    "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(?,?,?,?,?)",
  );
  asn.run(1, "64500", 1, 1, 0);
  asn.run(2, "64500", 1, 1, 0);
  asn.run(3, "abc", 1, 1, 0);
  asn.run(4, "0", 1, 1, 0);
  asn.run(5, "4294967296", 1, 1, 0);
  asn.run(6, "64501", 5, 1, 0);
  asn.run(7, "64502", 1, 1, 1);
  asn.run(8, "64503", 999, 1, 0);
  asn.run(9, "64510", 1, 1, 0);
  asn.run(10, "64504", 1, 0, 0);

  const prefix = db.prepare(
    "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  prefix.run(1, "192.0.2.0/24", 9, null, null, null, null, 1, 0);
  prefix.run(2, "198.51.100.0/24", 9, 1, null, null, null, 1, 0);
  prefix.run(3, "203.0.113.0/24", 9, null, null, 1, null, 1, 0);
  prefix.run(4, "2001:db8::/32", 9, 1, 2, null, null, 1, 0);
  prefix.run(5, "10.0.0.1/8", 9, null, null, null, null, 1, 0);
  prefix.run(6, "999.0.0.0/8", 9, null, null, null, null, 1, 0);
  prefix.run(7, "198.18.0.0/15", 9, null, null, null, null, 1, 0);
  prefix.run(8, "198.18.0.0/15", 9, null, null, null, null, 1, 0);
  prefix.run(9, "172.16.0.0/12", 6, null, null, null, null, 1, 0);
  prefix.run(10, "172.17.0.0/16", 7, null, null, null, null, 1, 0);
  prefix.run(11, "172.18.0.0/16", 8, null, null, null, null, 1, 0);
  prefix.run(12, "172.19.0.0/16", 777, null, null, null, null, 1, 0);
  prefix.run(13, "203.0.114.0/24", 9, 1, null, 2, null, 1, 0);
  prefix.run(14, "203.0.115.0/24", 9, 1, null, null, 42, 1, 0);
  prefix.run(15, "172.20.0.0/16", 10, null, null, null, null, 1, 0);
  // Two spellings of one network under the same record: PostgreSQL would
  // canonicalise both into the same `cidr` and refuse the second row.
  prefix.run(16, "2001:DB8:0:0::/32", 1, null, null, null, null, 1, 0);
  prefix.run(17, "2001:db8::/32", 1, null, null, null, null, 1, 0);
  // Retired row under a soft-deleted record: not imported, so no duplicate and no
  // annotation finding, but the record it hangs off is gone, so it is still an
  // orphan.
  prefix.run(18, "172.21.0.0/16", 7, null, null, 1, null, 1, 1);

  db.exec(
    "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'US','United States',0),(2,'CA','Canada',1)",
  );
  db.exec(
    "INSERT INTO Subdivisions(id,code_3166_2,name,country_id,is_deleted) VALUES(1,'CA','California',1,0),(2,'ON','Ontario',2,1)",
  );
  db.exec(
    "INSERT INTO Cities(id,name,country_id,subdivision_id,is_deleted) VALUES(1,'San Francisco',NULL,1,0),(2,'Toronto',2,NULL,1)",
  );
}

/**
 * A copy the target would accept as it stands: one duplicate-free pair of
 * accounts sharing an AS number, a clean annotated prefix, a bare prefix, and two
 * retired rows that must not be reported (one collides with the live row, one
 * carries a broken annotation).
 */
function cleanRows(db: DatabaseSync): void {
  const user = db.prepare(
    "INSERT INTO Users(id,email,password,is_active) VALUES(?,?,?,?)",
  );
  user.run(1, "clean@example.test", legacyHash, 1);
  user.run(2, "second@example.test", argonHash, 1);

  const asn = db.prepare(
    "INSERT INTO ASNs(id,as_number,user_id,is_active,is_deleted) VALUES(?,?,?,?,?)",
  );
  asn.run(1, "64500", 1, 1, 0);
  asn.run(2, "64500", 2, 1, 0);

  const prefix = db.prepare(
    "INSERT INTO Prefixes(id,prefix,asn_id,country_id,subdivision_id,city_id,zipcode_id,is_active,is_deleted) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  prefix.run(1, "192.0.2.0/24", 1, 1, 1, 1, 1, 1, 0);
  prefix.run(2, "192.0.2.0/24", 1, null, null, 1, null, 1, 1);
  prefix.run(3, "198.51.100.0/24", 1, null, null, 999, null, 0, 0);
  prefix.run(4, "2001:db8::/32", 1, null, null, null, null, 1, 0);

  db.exec(
    "INSERT INTO Countries(id,alpha_2_code,name,is_deleted) VALUES(1,'US','United States',0)",
  );
  db.exec(
    "INSERT INTO Subdivisions(id,code_3166_2,name,country_id,is_deleted) VALUES(1,'CA','California',1,0)",
  );
  db.exec(
    "INSERT INTO Cities(id,name,country_id,subdivision_id,is_deleted) VALUES(1,'San Francisco',NULL,1,0)",
  );
  db.exec(
    "INSERT INTO Zipcodes(id,name,city_id,is_deleted) VALUES(1,'94107',1,0)",
  );
}

type Report = {
  schemaVersion: number;
  source: { path: string; sha256: string; sidecars: string[] };
  counts: Record<string, number>;
  findings: Record<string, unknown>[];
};

type CliResult = { code: number; stdout: string; stderr: string };

// PostgreSQL names are removed from every run: the preflight must neither need
// them nor notice a (deliberately unusable) value. `DATA_DIR` and `DATABASE_PATH`
// are cleared for the same reason — the resolution assertions must see only what
// each case passes in.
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
];

async function preflight(
  overrides: Record<string, string | null> = {},
): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of inheritedNames) delete env[name];
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      ["--import", "tsx", "scripts/migration-preflight.ts"],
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
    assert.ok(!failure.killed, "the preflight must exit without being killed");
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

/** `-shm` is excluded: SQLite rewrites it on open, and it holds no committed data. */
const copySuffixes = ["", "-wal", "-journal"] as const;

/** Bytes and mtime of the copy and its data-bearing sidecars. */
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

const findingKey = (finding: Record<string, unknown>) =>
  `${String(finding.kind)}:${String(finding.table)}:${String(finding.id)}`;

test(
  "the migration preflight reports every legacy conflict without writing",
  { timeout: 300_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "geofeed-preflight-"));
    try {
      const file = join(directory, "legacy.sqlite");
      createCopy(file, conflictedRows);
      const before = await copyState(file);

      await t.test("clean and conflicted rows are all reported", async () => {
        const result = await preflight({ LEGACY_SQLITE_PATH: file });
        assert.equal(result.code, 0, result.stderr);

        const report = JSON.parse(result.stdout) as Report;
        assert.equal(report.schemaVersion, 1);
        assert.equal(report.source.path, file);
        // The digest covers the `-wal` the queries read, not only the main file.
        assert.deepEqual(report.source.sidecars, ["-wal"]);
        assert.match(report.source.sha256, /^[0-9a-f]{64}$/);
        assert.deepEqual(Object.keys(report.counts), [...findingKinds]);
        assert.deepEqual(report.counts, {
          duplicateEmail: 1,
          duplicateAsNumber: 1,
          badAsNumber: 3,
          badPrefix: 6,
          orphanPrefix: 6,
          unknownCredential: 1,
          suspiciousAnnotation: 4,
        });
        assert.deepEqual(report.findings.map(findingKey), [
          "badAsNumber:ASNs:3",
          "badAsNumber:ASNs:4",
          "badAsNumber:ASNs:5",
          "badPrefix:Prefixes:5",
          "badPrefix:Prefixes:6",
          "badPrefix:Prefixes:7",
          "badPrefix:Prefixes:8",
          "badPrefix:Prefixes:16",
          "badPrefix:Prefixes:17",
          "duplicateAsNumber:ASNs:1",
          "duplicateEmail:Users:2",
          "orphanPrefix:Prefixes:9",
          "orphanPrefix:Prefixes:10",
          "orphanPrefix:Prefixes:11",
          "orphanPrefix:Prefixes:12",
          "orphanPrefix:Prefixes:15",
          "orphanPrefix:Prefixes:18",
          "suspiciousAnnotation:Prefixes:3",
          "suspiciousAnnotation:Prefixes:4",
          "suspiciousAnnotation:Prefixes:13",
          "suspiciousAnnotation:Prefixes:14",
          "unknownCredential:Users:4",
        ]);

        // Group findings name every member, never just one of them.
        assert.deepEqual(
          report.findings.find((f) => f.kind === "duplicateEmail"),
          {
            kind: "duplicateEmail",
            table: "Users",
            id: "2",
            relatedIds: ["3"],
          },
        );
        assert.deepEqual(
          report.findings.find((f) => f.kind === "duplicateAsNumber"),
          {
            kind: "duplicateAsNumber",
            table: "ASNs",
            id: "1",
            relatedIds: ["2"],
            asNumber: "64500",
          },
        );
        // The unimportable row reports the value the old database stores.
        assert.deepEqual(
          report.findings.find((f) => f.kind === "badAsNumber"),
          { kind: "badAsNumber", table: "ASNs", id: "3", asNumber: "abc" },
        );
        assert.deepEqual(
          report.findings
            .filter((f) => f.kind === "orphanPrefix")
            .map((f) => `${String(f.id)}:${String(f.reason)}`),
          [
            "9:user_inactive",
            "10:asn_deleted",
            "11:user_missing",
            "12:asn_missing",
            "15:asn_inactive",
            "18:asn_deleted",
          ],
        );
        assert.deepEqual(
          report.findings
            .filter((f) => f.kind === "suspiciousAnnotation")
            .map(
              (f) => `${String(f.id)}:${String(f.field)}:${String(f.reason)}`,
            ),
          [
            "3:city:missing_country",
            "4:subdivision:deleted_dictionary_row",
            "13:city:deleted_dictionary_row",
            "14:zipcode:missing_dictionary_row",
          ],
        );
        assert.deepEqual(
          report.findings
            .filter((f) => f.kind === "badPrefix")
            .map((f) => `${String(f.id)}:${String(f.reason)}`),
          [
            "5:invalid_cidr",
            "6:invalid_cidr",
            "7:duplicate_cidr",
            "8:duplicate_cidr",
            "16:duplicate_cidr",
            "17:duplicate_cidr",
          ],
        );

        // No credential material, no timestamp, no hash of a password.
        for (const secret of [legacyHash, unknownHash])
          assert.ok(
            !result.stdout.includes(secret) && !result.stderr.includes(secret),
            "the report must not repeat a password hash",
          );
        assert.doesNotMatch(result.stdout, /\$argon2id\$/);
        assert.doesNotMatch(
          result.stdout,
          /"(createdAt|generatedAt|timestamp)"/,
        );
      });

      await t.test("a clean copy reports zero findings", async () => {
        const clean = join(directory, "clean.sqlite");
        createCopy(clean, cleanRows);
        const result = await preflight({ LEGACY_SQLITE_PATH: clean });
        assert.equal(result.code, 0, result.stderr);
        const report = JSON.parse(result.stdout) as Report;
        assert.deepEqual(report.counts, {
          duplicateEmail: 0,
          duplicateAsNumber: 0,
          badAsNumber: 0,
          badPrefix: 0,
          orphanPrefix: 0,
          unknownCredential: 0,
          suspiciousAnnotation: 0,
        });
        assert.deepEqual(report.findings, []);
      });

      await t.test("a rerun produces the same bytes", async () => {
        const second = await preflight({ LEGACY_SQLITE_PATH: file });
        assert.equal(second.code, 0, second.stderr);
        assert.equal(
          second.stdout,
          (await preflight({ LEGACY_SQLITE_PATH: file })).stdout,
        );
      });

      await t.test(
        "the copy is untouched and the report can be written elsewhere",
        async () => {
          const reportPath = join(directory, "nested", "report.json");
          await mkdir(join(directory, "nested"), { recursive: true });
          const written = await preflight({
            LEGACY_SQLITE_PATH: file,
            MIGRATION_REPORT_PATH: reportPath,
          });
          assert.equal(written.code, 0, written.stderr);
          assert.equal(await readFile(reportPath, "utf8"), written.stdout);
          assert.equal(
            (JSON.parse(written.stdout) as Report).source.path,
            file,
          );
        },
      );

      await t.test("the copy's path resolves like the old app's", async () => {
        const dataDir = join(directory, "data");
        await mkdir(join(dataDir, "database"), { recursive: true });
        const defaultFile = join(dataDir, "database", "database.sqlite");
        copyFileSync(file, defaultFile);
        copyFileSync(`${file}-wal`, `${defaultFile}-wal`);

        const byDatabasePath = await preflight({ DATABASE_PATH: defaultFile });
        assert.equal(
          (JSON.parse(byDatabasePath.stdout) as Report).source.path,
          defaultFile,
        );

        const byDataDir = await preflight({ DATA_DIR: dataDir });
        assert.equal(
          (JSON.parse(byDataDir.stdout) as Report).source.path,
          defaultFile,
        );

        // LEGACY_SQLITE_PATH wins over a DATABASE_PATH that does not open.
        const explicit = await preflight({
          LEGACY_SQLITE_PATH: file,
          DATABASE_PATH: join(directory, "missing.sqlite"),
        });
        assert.equal(explicit.code, 0, explicit.stderr);
        assert.equal((JSON.parse(explicit.stdout) as Report).source.path, file);
      });

      await t.test("a configured PostgreSQL URL is never used", async () => {
        // Port 1 refuses connections immediately: an attempted connection would
        // fail or hang instead of producing the report.
        const result = await preflight({
          LEGACY_SQLITE_PATH: file,
          PG_DATABASE_URL:
            "postgresql://nobody:secret@127.0.0.1:1/geofeed_test_none",
          PG_TEST_DATABASE_URL:
            "postgresql://nobody:secret@127.0.0.1:1/geofeed_test_none",
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
          result.stdout,
          (await preflight({ LEGACY_SQLITE_PATH: file })).stdout,
        );
        assert.doesNotMatch(result.stderr, /PostgreSQL/i);
      });

      await t.test("a copy that cannot be read fails sanitized", async () => {
        const reportPath = join(directory, "unwritten.json");
        for (const [missing, expected] of [
          [join(directory, "absent.sqlite"), /could not be read/],
          [join(directory, "not-a-database.sqlite"), /could not be read/],
        ] as const) {
          if (missing.endsWith("not-a-database.sqlite"))
            await writeFile(missing, "this is not a SQLite database");
          const result = await preflight({
            LEGACY_SQLITE_PATH: missing,
            MIGRATION_REPORT_PATH: reportPath,
          });
          assert.notEqual(result.code, 0);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, expected);
          assert.ok(
            result.stderr.includes(missing),
            "the source path is named",
          );
          assert.doesNotMatch(result.stderr, /\n\s+at /);
          assert.doesNotMatch(result.stderr, /node:internal|ERR_SQLITE/);
          await assert.rejects(readFile(reportPath), "no partial report");
        }
      });

      await t.test("the report is never written over the copy", async () => {
        // The same file by another name: a symlink and a hard link both defeat a
        // path comparison but still point at the copy.
        const alias = join(directory, "alias.json");
        const hard = join(directory, "hard.json");
        await symlink(file, alias);
        await link(file, hard);
        for (const target of [file, alias, hard]) {
          const result = await preflight({
            LEGACY_SQLITE_PATH: file,
            MIGRATION_REPORT_PATH: target,
          });
          assert.notEqual(result.code, 0, target);
          assert.equal(result.stdout, "", target);
          assert.match(result.stderr, /must not be the legacy database/);
        }
      });

      // Nothing above may have changed the copy, its sidecars, or their mtimes.
      assert.ok(before[`${file}-wal`], "the copy must exercise a WAL sidecar");
      assert.deepEqual(await copyState(file), before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
