import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import locations from "../../seed/locations.json";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  PostgresDictionary,
  dictionarySyncAuditAction,
} from "../../src/infra/db/dictionary";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  DictionaryAlreadySyncedError,
  seedLocations,
} from "../../src/infra/db/location-seed";
import { PostgresLocations } from "../../src/infra/db/locations";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresOverview } from "../../src/infra/db/overview";
import { PostgresPendingDiff } from "../../src/infra/db/pending-diff";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  IsoCodesReleaseSource,
  defaultIsoCodesUrl,
  isoCodesByteCaps,
  readIsoCodesConfig,
} from "../../src/infra/iso-codes/release";
import {
  DictionaryFailure,
  changeCount,
  compareVersions,
  dictionaryDiff,
  diffCounts,
  diffDigest,
  isReleaseVersion,
  keptCountryCode,
  latestReleaseVersion,
  needsConfirmation,
  parseApplyRequest,
  parseCheckRequest,
  parseRelease,
  releaseBounds,
  tagVersion,
  verifyApplyRequest,
  type DictionaryDiff,
  type DictionarySnapshot,
} from "../../src/modules/catalog/domain/dictionary";
import type {
  AffectedRecords,
  CodeUsage,
  DictionaryCheck,
} from "../../src/modules/catalog/ports/dictionary";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";
import {
  LegacyFeedGenerator,
  buildFeedLines,
  runClaimedFeedJob,
} from "../../src/modules/publication/application/generate";
import type { PrefixLookup } from "../../src/modules/publication/ports/generator";
import {
  dictionaryApplyFailedMessage,
  dictionaryCurrentMessage,
  dictionaryInvalidReleaseMessage,
  dictionaryInvalidRequestMessage,
  dictionaryNotSeededMessage,
  dictionaryStaleMessage,
  dictionaryUpdatedMessage,
  dictionaryUpstreamMessage,
  dictionaryUpToDateMessage,
  locationRetiredMessage,
} from "../../src/modules/catalog/messages";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { dictionaryHandlers } from "../../src/server/catalog/dictionary-http";
import { prefixHandlers } from "../../src/server/catalog/http";
import { locationHandlers } from "../../src/server/catalog/location-http";
import {
  catalogRows,
  fixture,
  invalid,
  noStore,
  testSchema,
} from "./catalog-fixture";

/*
 * Epic 10 story 1: an admin checks the newest official iso-codes release and
 * applies its country adds and renames and its top-level subdivision adds.
 * Story 2: the same check and apply retire the codes no level of the release
 * lists and restore the ones it lists again, and every live record that prints
 * one gets a draft. The suite walks both plans' I/O matrices against a loopback
 * upstream and the full bundled seed, races two applies of one preview, and —
 * with ISO_CODES_LIVE=1 — runs the same walk against the real latest release on
 * salsa.debian.org.
 */

const config = readPostgresConfig(process.env, "test");
const origin = "https://dictionary.example";

// ---------------------------------------------------------------------------
// A release built from the bundled seed, so the happy path compares against
// every seeded row: the real codes ISO 3166-2 lists for Singapore and Taiwan
// (none of which the seed has), ISO's spellings of CI, TW and VN, ISO's local
// form of DE-BY, Indonesia's provinces one level down, and a lower-level code
// the dictionary lacks.
// ---------------------------------------------------------------------------

type Entry = Record<string, unknown>;
type ReleaseFiles = { countries: Entry[]; subdivisions: Entry[] };

const singapore: Array<[string, string]> = [
  ["SG-01", "Central Singapore"],
  ["SG-02", "North East"],
  ["SG-03", "North West"],
  ["SG-04", "South East"],
  ["SG-05", "South West"],
];
const taiwan: Array<[string, string]> = [
  ["TW-CHA", "Changhua"],
  ["TW-CYI", "Chiayi"],
  ["TW-CYQ", "Chiayi"],
  ["TW-HSQ", "Hsinchu"],
  ["TW-HSZ", "Hsinchu"],
  ["TW-HUA", "Hualien"],
  ["TW-ILA", "Yilan"],
  ["TW-KEE", "Keelung"],
  ["TW-KHH", "Kaohsiung"],
  ["TW-KIN", "Kinmen"],
  ["TW-LIE", "Lienchiang"],
  ["TW-MIA", "Miaoli"],
  ["TW-NAN", "Nantou"],
  ["TW-NWT", "New Taipei"],
  ["TW-PEN", "Penghu"],
  ["TW-PIF", "Pingtung"],
  ["TW-TAO", "Taoyuan"],
  ["TW-TNN", "Tainan"],
  ["TW-TPE", "Taipei"],
  ["TW-TTT", "Taitung"],
  ["TW-TXG", "Taichung"],
  ["TW-YUN", "Yunlin"],
];

const seedCountry = new Map(
  locations.countries.map((country) => [country.id, country.alpha2]),
);

function seedRelease(): ReleaseFiles {
  const countries: Entry[] = locations.countries
    .filter((country) => country.alpha2 !== keptCountryCode)
    .map((country) => ({
      alpha_2: country.alpha2,
      alpha_3: country.alpha3,
      name: country.name,
      numeric: country.numeric,
    }));
  const country = (code: string) => {
    const entry = countries.find((item) => item.alpha_2 === code);
    assert.ok(entry, code);
    return entry;
  };
  // ISO's name for CI differs from the seed's: the one rename.
  country("CI").name = "Côte d'Ivoire";
  // A common name wins over the name, so TW and VN read exactly like the seed.
  Object.assign(country("TW"), {
    name: "Taiwan, Province of China",
    common_name: "Taiwan",
  });
  Object.assign(country("VN"), { name: "Viet Nam", common_name: "Vietnam" });
  const subdivisions: Entry[] = locations.subdivisions.map((entry) => {
    const code = `${seedCountry.get(entry.countryId)}-${entry.code}`;
    // Indonesia's provinces sit one level down in ISO 3166-2.
    return code.startsWith("ID-")
      ? { code, name: entry.name, parent: "ID-JW", type: "Province" }
      : { code, name: entry.name, type: "Province" };
  });
  const bavaria = subdivisions.find((entry) => entry.code === "DE-BY");
  assert.ok(bavaria);
  // ISO's local form of a name the dictionary already holds: never a rename.
  bavaria.name = "Bayern";
  subdivisions.push(
    { code: "ID-JW", name: "Jawa", type: "Geographical unit" },
    // A lower-level code the dictionary lacks: valid, and never added.
    {
      code: "FR-75C",
      name: "Paris",
      parent: "FR-IDF",
      type: "Metropolitan collectivity with special status",
    },
    ...[...singapore, ...taiwan].map(([code, name]) => ({
      code,
      name,
      type: "District",
    })),
  );
  return { countries, subdivisions };
}

/** What the seed release adds against the seeded dictionary, by code. */
const seedAdds = ["ID-JW", ...singapore, ...taiwan]
  .map((entry) => (typeof entry === "string" ? entry : entry[0]))
  .sort();

/** The next release: one new country with one top-level subdivision. */
function nextRelease(): ReleaseFiles {
  const release = seedRelease();
  release.countries.push({ alpha_2: "AA", name: "Testland" });
  release.subdivisions.push({ code: "AA-01", name: "Test Province" });
  return release;
}

/**
 * The 80 seed subdivisions no level of ISO 3166-2 lists, iso-codes 4.18 and
 * 4.20.1 alike (checked 2026-11-18): codes GeoNames made up (HK, BM, PF, MP,
 * NC, TK, VI, PM) and codes ISO has since replaced (GT, NO, GL, VN).
 */
const nonIsoSeed = `
  BM-DS BM-GC BM-HA BM-HC BM-PB BM-PG BM-SA BM-SG BM-SH BM-SM BM-WA
  GL-QA
  GT-AV GT-BV GT-CM GT-CQ GT-ES GT-GU GT-HU GT-IZ GT-JA GT-JU GT-PE
  GT-PR GT-QC GT-QZ GT-RE GT-SA GT-SM GT-SO GT-SR GT-SU GT-TO GT-ZA
  HK-HCW HK-HEA HK-HSO HK-HWC HK-KKC HK-KKT HK-KSS HK-KWT HK-KYT
  HK-NIS HK-NKT HK-NNO HK-NSK HK-NST HK-NTM HK-NTP HK-NTW HK-NYL
  MP-N MP-R MP-S MP-T
  NC-L NC-N NC-S
  NO-01 NO-02 NO-06 NO-07 NO-08 NO-19 NO-20
  PF-I PF-M PF-S PF-T PF-V
  PM-M PM-P
  TK-A TK-F TK-N
  VI-C VI-J VI-T
  VN-15
`
  .trim()
  .split(/\s+/);

/** How many of the 80 each country has, as the brief counted them. */
const nonIsoByCountry = {
  BM: 11,
  GL: 1,
  GT: 22,
  HK: 18,
  MP: 4,
  NC: 3,
  NO: 7,
  PF: 5,
  PM: 2,
  TK: 3,
  VI: 3,
  VN: 1,
};

/**
 * 4.20.1 as the seed really meets it: the seed release without the 80 codes,
 * which no level of ISO 3166-2 lists, so a sync retires them. Indonesia's
 * provinces are still there one level down, and stay valid.
 */
function isoRelease(): ReleaseFiles {
  const release = seedRelease();
  const gone = new Set(nonIsoSeed);
  release.subdivisions = release.subdivisions.filter(
    (entry) => !gone.has(entry.code as string),
  );
  return release;
}

/** Every seed subdivision in its ISO form. */
const seedSubdivisionCodes = locations.subdivisions.map(
  (entry) => `${seedCountry.get(entry.countryId)}-${entry.code}`,
);

/** The bundled seed as a diff sees it, with these codes already retired. */
function seedSnapshot(retired: readonly string[] = []): DictionarySnapshot {
  const marked = new Set(retired);
  return {
    countries: locations.countries.map((country) => ({
      code: country.alpha2,
      name: country.name,
      retired: marked.has(country.alpha2),
    })),
    subdivisions: locations.subdivisions.map((entry, index) => ({
      code: seedSubdivisionCodes[index],
      name: entry.name,
      retired: marked.has(seedSubdivisionCodes[index]),
    })),
  };
}

/** How many entries each country has, by the first two letters of the code. */
const byCountry = (codes: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const code of codes)
    counts[code.slice(0, 2)] = (counts[code.slice(0, 2)] ?? 0) + 1;
  return counts;
};

// ---------------------------------------------------------------------------
// The loopback upstream: the GitLab tag list and the raw files at a tag.
// ---------------------------------------------------------------------------

const tagsPath =
  "/api/v4/projects/iso-codes-team%2Fiso-codes/repository/tags?order_by=version&sort=desc&per_page=100";
const rawPath = (version: string, part: 1 | 2) =>
  `/iso-codes-team/iso-codes/-/raw/v${version}/data/iso_3166-${part}.json`;

type Answer =
  | {
      status: number;
      body?: string | Buffer;
      chunks?: Array<string | Buffer>;
      headers?: Record<string, string>;
    }
  | "hang";

const json = (value: unknown): Answer => ({
  status: 200,
  body: JSON.stringify(value),
});

/** Serves a tag list and the files of the releases it names. */
function serve(
  tags: string[],
  releases: Record<string, ReleaseFiles>,
): (path: string) => Answer {
  return (path) => {
    if (path === tagsPath)
      return json(
        tags.map((name) => ({
          name,
          message: `Release ${name}`,
          release: null,
        })),
      );
    for (const [version, files] of Object.entries(releases)) {
      if (path === rawPath(version, 1))
        return json({ "3166-1": files.countries });
      if (path === rawPath(version, 2))
        return json({ "3166-2": files.subdivisions });
    }
    return { status: 404, body: '{"message":"404 Not Found"}' };
  };
}

async function startUpstream() {
  const requests: Array<{ path: string; accept: string | undefined }> = [];
  let respond: (path: string) => Answer | Promise<Answer> = () => ({
    status: 404,
  });
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push({ path, accept: request.headers.accept });
    void Promise.resolve(respond(path)).then((answer) => {
      // Never answers: only a timeout or the budget can end this request.
      if (answer === "hang") return;
      response.writeHead(answer.status, {
        "content-type": "text/plain; charset=utf-8",
        ...answer.headers,
      });
      for (const chunk of answer.chunks ?? []) response.write(chunk);
      response.end(answer.body ?? "");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    paths: () => requests.map((entry) => entry.path),
    set(handler: (path: string) => Answer | Promise<Answer>) {
      respond = handler;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Requests and database probes.
// ---------------------------------------------------------------------------

function apiRequest(
  path: "check" | "apply",
  token: string | null,
  body: unknown,
  options: { origin?: string | null; contentType?: string; raw?: string } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "application/json",
  };
  const requestOrigin = options.origin === undefined ? origin : options.origin;
  if (requestOrigin !== null) headers.origin = requestOrigin;
  if (token !== null) headers.cookie = `geofeed_pg_session=${token}`;
  return new Request(`${origin}/api/admin/dictionary/${path}`, {
    method: "POST",
    headers,
    body: options.raw ?? JSON.stringify(body),
  });
}

type Reply = {
  status: number;
  body: {
    code: number | string;
    message: string;
    data?: Record<string, never>;
  };
};

async function reply(response: Promise<Response>): Promise<Reply> {
  const answer = await response;
  noStore(answer);
  return { status: answer.status, body: await answer.json() };
}

type CheckData = {
  version: string;
  upToDate: boolean;
  digest: string;
  needsConfirmation: boolean;
  affected: AffectedRecords;
  countries: DictionaryCheck["countries"];
  subdivisions: DictionaryCheck["subdivisions"];
};

const checkData = (answer: Reply): CheckData =>
  (answer.body.data as unknown as { check: CheckData }).check;

/**
 * The seven counts of a check, as a page that read every group sends them back,
 * counted here rather than by the code under test.
 */
const countsOf = (check: CheckData) => ({
  countriesAdded: check.countries.added.length,
  countriesRenamed: check.countries.renamed.length,
  subdivisionsAdded: check.subdivisions.added.length,
  countriesRetired: check.countries.retired.length,
  countriesRestored: check.countries.restored.length,
  subdivisionsRetired: check.subdivisions.retired.length,
  subdivisionsRestored: check.subdivisions.restored.length,
});

/** Well-formed counts of nothing: a body whose digest no check returned. */
const noCounts = {
  countriesAdded: 0,
  countriesRenamed: 0,
  subdivisionsAdded: 0,
  countriesRetired: 0,
  countriesRestored: 0,
  subdivisionsRetired: 0,
  subdivisionsRestored: 0,
};

/** An apply body no check returned: well formed, and stale under the lock. */
const madeUp = (version = "4.20.1") => ({
  version,
  digest: "a".repeat(64),
  counts: noCounts,
});

/**
 * What the page sends to apply a check: its version, digest and counts, and the
 * confirmation when the check asks for one.
 */
const applyBody = (check: CheckData) => ({
  version: check.version,
  digest: check.digest,
  counts: countsOf(check),
  ...(check.needsConfirmation ? { confirmed: true } : {}),
});

/**
 * What the newest sync row recorded beyond its counts: the codes it retired
 * and restored, per level, and the records its bump took.
 */
async function recorded(db: Pick<PoolClient, "query">) {
  return (
    await db.query(
      `SELECT countries_retired_codes AS "countriesRetired",
              countries_restored_codes AS "countriesRestored",
              subdivisions_retired_codes AS "subdivisionsRetired",
              subdivisions_restored_codes AS "subdivisionsRestored",
              bumped_record_ids AS "bumped"
         FROM location_dictionary_syncs
        ORDER BY synced_at DESC, id DESC LIMIT 1`,
    )
  ).rows[0] as Record<string, string[]>;
}

/** A sync row that moved no code and bumped no record. */
const recordedNothing = {
  countriesRetired: [],
  countriesRestored: [],
  subdivisionsRetired: [],
  subdivisionsRestored: [],
  bumped: [],
};

/**
 * Everything a sync may write — the dictionary's names and retired marks, the
 * records' revisions, the sync rows and the audit rows — so "nothing written"
 * is one comparison.
 */
async function written(db: Pick<PoolClient, "query">) {
  return (
    await db.query(
      `SELECT
         (SELECT md5(string_agg(code || '=' || name || '=' || (retired_at IS NOT NULL), '|' ORDER BY code)) FROM countries) AS countries,
         (SELECT md5(string_agg(country_code || '-' || code || '=' || name || '=' || (retired_at IS NOT NULL), '|' ORDER BY country_code, code)) FROM subdivisions) AS subdivisions,
         (SELECT md5(coalesce(string_agg(id || '=' || revision || '/' || input_revision, '|' ORDER BY id), '')) FROM user_asns) AS revisions,
         (SELECT count(*)::int FROM location_dictionary_syncs) AS syncs,
         (SELECT count(*)::int FROM identity_audit_events) AS audits`,
    )
  ).rows[0];
}

/**
 * Everything a sync that only adds and renames must never touch: prefixes,
 * cities, zipcodes, records, feeds and versions. A retirement moves the records'
 * revisions, so it names the tables that must still hold.
 */
async function catalog(
  db: Pick<PoolClient, "query">,
  tables: readonly string[] = [
    "prefixes",
    "cities",
    "zipcodes",
    "user_asns",
    "feed_versions",
    "feed_pointers",
    "feed_jobs",
  ],
) {
  const row = (
    await db.query(
      `SELECT ${tables
        .map(
          (table) =>
            `(SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM ${table} t) AS ${table}`,
        )
        .join(", ")}`,
    )
  ).rows[0];
  return row as Record<string, string>;
}

async function subdivisionName(
  db: Pick<PoolClient, "query">,
  code: string,
): Promise<string | null> {
  return (
    (
      await db.query(
        "SELECT name FROM subdivisions WHERE country_code = $1 AND code = $2",
        [code.slice(0, 2), code.slice(3)],
      )
    ).rows[0]?.name ?? null
  );
}

async function countryName(
  db: Pick<PoolClient, "query">,
  code: string,
): Promise<string | null> {
  return (
    (await db.query("SELECT name FROM countries WHERE code = $1", [code]))
      .rows[0]?.name ?? null
  );
}

/**
 * How many prefix, city and zipcode rows name a code, by a plain count: every
 * row, whatever its route state or its record's deletion, and for a country
 * every row in it. `routed` counts the prefixes among them a feed prints: route
 * active, in a record that is not deleted.
 */
async function usageOf(
  db: Pick<PoolClient, "query">,
  code: string,
): Promise<CodeUsage> {
  const rows = (table: string) =>
    `(SELECT count(*)::int FROM ${table}
       WHERE country_code = $1 AND ($2::text IS NULL OR subdivision_code = $2))`;
  return (
    await db.query<CodeUsage>(
      `SELECT ${rows("prefixes")} AS prefixes,
              (SELECT count(*)::int FROM prefixes p
                 JOIN user_asns r ON r.id = p.user_asn_id
                WHERE p.route_active AND r.deleted_at IS NULL
                  AND p.country_code = $1
                  AND ($2::text IS NULL OR p.subdivision_code = $2)) AS routed,
              ${rows("cities")} AS cities, ${rows("zipcodes")} AS zipcodes`,
      [code.slice(0, 2), code.length > 2 ? code.slice(3) : null],
    )
  ).rows[0];
}

/** Every retired code, a country as `XX` and a subdivision in its ISO form. */
async function retiredCodes(db: Pick<PoolClient, "query">): Promise<string[]> {
  return (
    await db.query<{ code: string }>(
      `SELECT code FROM countries WHERE retired_at IS NOT NULL
       UNION ALL
       SELECT country_code || '-' || code FROM subdivisions WHERE retired_at IS NOT NULL`,
    )
  ).rows
    .map((row) => row.code)
    .sort();
}

/** A verified, active account with a `full` session. */
async function account(
  db: Pick<PoolClient, "query">,
  store: PostgresIdentityStore,
  role: "user" | "platform_admin",
) {
  const email = `${randomUUID()}@example.test`;
  const id = (
    await db.query(
      `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
       VALUES ($1,'test-only','argon2id','active',$2,$3,'email') RETURNING id`,
      [email, role, new Date()],
    )
  ).rows[0].id as string;
  const token = await catalogRows(db, store).full(id);
  return { id, email, token };
}

const dictionaryFailure =
  (code: DictionaryFailure["code"]) =>
  (error: unknown): boolean =>
    error instanceof DictionaryFailure && error.code === code;

// ---------------------------------------------------------------------------
// Domain rules: pure, no database and no network.
// ---------------------------------------------------------------------------

test("ISO 3166 dictionary domain rules", async (t) => {
  await t.test("only official release tags count, newest by number", () => {
    assert.equal(tagVersion("v4.20.1"), "4.20.1");
    assert.equal(tagVersion("v4.20"), "4.20");
    for (const tag of [
      "4.20.1",
      "iso-codes-4.7.0",
      "v4.21.0-rc1",
      "v4.020.1",
      "v4",
      "v4.20.1.2",
      "V4.20.1",
    ])
      assert.equal(tagVersion(tag), null, tag);
    assert.equal(
      latestReleaseVersion([
        { name: "v4.9.0" },
        { name: "v4.20.1" },
        { name: "iso-codes-9.9.9" },
        { name: "v4.21.0-rc1" },
        { name: "v4.20" },
      ]),
      "4.20.1",
    );
    assert.ok(compareVersions("4.9", "4.20.1") < 0);
    assert.equal(compareVersions("4.20", "4.20.0"), 0);
    assert.ok(compareVersions("5.0", "4.99.99") > 0);
    for (const body of [
      [],
      [{ name: "iso-codes-4.7.0" }],
      {},
      "v4.20.1",
      [{ tag: "v4.20.1" }],
      [{ name: 4 }],
    ])
      assert.throws(
        () => latestReleaseVersion(body),
        dictionaryFailure("invalid_release"),
      );
    assert.ok(isReleaseVersion("4.20.1"));
    assert.ok(!isReleaseVersion("v4.20.1"));
    assert.ok(!isReleaseVersion(420));
  });

  const files = seedRelease();
  const parse = (release: ReleaseFiles = files, version = "4.20.1") =>
    parseRelease(
      version,
      { "3166-1": release.countries },
      { "3166-2": release.subdivisions },
    );
  // A copy of the seed release with one change, which must be refused.
  const refused = (
    change: (release: ReleaseFiles) => void,
    label: string,
  ): void => {
    const release = structuredClone(files);
    change(release);
    assert.throws(
      () => parse(release),
      dictionaryFailure("invalid_release"),
      label,
    );
  };

  await t.test("a release keeps every level and prefers common names", () => {
    const release = parse();
    assert.equal(release.version, "4.20.1");
    assert.equal(release.countries.length, files.countries.length);
    assert.equal(release.subdivisions.length, files.subdivisions.length);
    const name = (code: string) =>
      release.countries.find((country) => country.code === code)?.name;
    assert.equal(name("TW"), "Taiwan");
    assert.equal(name("VN"), "Vietnam");
    assert.equal(name("CI"), "Côte d'Ivoire");
    assert.deepEqual(
      release.subdivisions.find((entry) => entry.code === "FR-75C"),
      { code: "FR-75C", name: "Paris", parent: "FR-IDF" },
    );
    assert.equal(
      release.subdivisions.find((entry) => entry.code === "SG-01")?.parent,
      null,
    );
  });

  await t.test("every validation rule refuses the whole release", () => {
    const first = (release: ReleaseFiles, list: "countries" | "subdivisions") =>
      release[list][0];
    refused((r) => (first(r, "countries").alpha_2 = "us"), "lower-case code");
    refused((r) => (first(r, "countries").alpha_2 = "USA"), "three letters");
    refused((r) => delete first(r, "countries").alpha_2, "missing code");
    refused((r) => (first(r, "subdivisions").code = "AD02"), "no dash");
    refused((r) => (first(r, "subdivisions").code = "AD-0200"), "long code");
    refused((r) => (first(r, "subdivisions").code = "ad-02"), "lower case");
    refused(
      (r) => r.countries.push({ ...first(r, "countries") }),
      "duplicate country",
    );
    refused(
      (r) => r.subdivisions.push({ ...first(r, "subdivisions") }),
      "duplicate subdivision",
    );
    refused(
      (r) => r.subdivisions.push({ code: "QQ-01", name: "Nowhere" }),
      "unknown country",
    );
    refused(
      (r) =>
        r.subdivisions.push({ code: "FR-01", name: "Ain", parent: "FR-ZZZ" }),
      "unknown parent",
    );
    refused(
      (r) =>
        r.subdivisions.push({ code: "FR-01", name: "Ain", parent: "DE-BY" }),
      "parent in another country",
    );
    refused(
      (r) =>
        r.subdivisions.push({ code: "FR-01", name: "Ain", parent: "FR-01" }),
      "its own parent",
    );
    refused((r) => (first(r, "countries").name = ""), "empty name");
    refused((r) => (first(r, "countries").name = "   "), "blank name");
    refused((r) => (first(r, "countries").name = "x".repeat(201)), "long name");
    refused((r) => (first(r, "subdivisions").name = "Can\nillo"), "control");
    refused((r) => (first(r, "subdivisions").name = "Ca\u0085nillo"), "C1");
    refused((r) => (first(r, "subdivisions").name = "Can\ud800"), "surrogate");
    refused((r) => (first(r, "subdivisions").name = 7), "not a string");
    refused((r) => (first(r, "countries").common_name = 7), "common name");
    refused((r) => (r.subdivisions[3] = "AD-07" as never), "not an object");
    refused(
      (r) =>
        (r.countries = r.countries.slice(0, releaseBounds.countries.min - 1)),
      "too few countries",
    );
    refused(
      (r) =>
        (r.subdivisions = r.subdivisions.slice(
          0,
          releaseBounds.subdivisions.min - 1,
        )),
      "too few subdivisions",
    );
    // A name of exactly 200 characters, an emoji and a parent of null pass.
    const release = structuredClone(files);
    first(release, "countries").name = "é".repeat(200);
    Object.assign(first(release, "subdivisions"), {
      name: "Canillo 🏔",
      parent: null,
    });
    assert.doesNotThrow(() => parse(release));
    // The wrong top-level key, a list instead of an object, a bad version.
    assert.throws(
      () => parseRelease("4.20.1", { "3166-2": files.countries }, {}),
      dictionaryFailure("invalid_release"),
    );
    assert.throws(
      () => parseRelease("4.20.1", files.countries, files.subdivisions),
      dictionaryFailure("invalid_release"),
    );
    assert.throws(
      () => parse(files, "v4.20.1"),
      dictionaryFailure("invalid_release"),
    );
  });

  await t.test("the diff adds, renames countries, and leaves the rest", () => {
    const release = parse();
    const dictionary = seedSnapshot();
    const diff = dictionaryDiff(release, dictionary);
    // The seed release lists every seed code, so nothing is retired.
    assert.deepEqual(diff.countries, {
      added: [],
      renamed: [{ code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" }],
      retired: [],
      restored: [],
    });
    assert.deepEqual(
      diff.subdivisions.added.map((entry) => entry.code),
      seedAdds,
    );
    assert.deepEqual(diff.subdivisions.retired, []);
    assert.deepEqual(diff.subdivisions.restored, []);
    assert.equal(changeCount(diff), 1 + seedAdds.length);
    // The seven counts, in the groups' order, as an apply carries them back.
    assert.deepEqual(diffCounts(diff), {
      countriesAdded: 0,
      countriesRenamed: 1,
      subdivisionsAdded: seedAdds.length,
      countriesRetired: 0,
      countriesRestored: 0,
      subdivisionsRetired: 0,
      subdivisionsRestored: 0,
    });
    // A country the dictionary lacks is added, XK never moves, and an existing
    // subdivision whose name differs is not in the diff.
    const without = dictionaryDiff(release, {
      countries: dictionary.countries.filter(
        (country) => country.code !== "AQ",
      ),
      subdivisions: dictionary.subdivisions,
    });
    assert.deepEqual(without.countries.added, [
      { code: "AQ", name: "Antarctica" },
    ]);
    const kosovo = dictionaryDiff(
      {
        ...release,
        countries: [...release.countries, { code: "XK", name: "Kosova" }],
        subdivisions: [
          ...release.subdivisions,
          { code: "XK-01", name: "Prishtina", parent: null },
        ],
      },
      {
        countries: dictionary.countries.filter((c) => c.code !== "XK"),
        subdivisions: dictionary.subdivisions,
      },
    );
    assert.equal(
      [...kosovo.countries.added, ...kosovo.countries.renamed].some(
        (entry) => entry.code === "XK",
      ),
      false,
    );
    assert.equal(
      kosovo.subdivisions.added.some((entry) => entry.code === "XK-01"),
      false,
    );
  });

  await t.test("a code no level of the release lists is retired", () => {
    const diff = dictionaryDiff(parse(isoRelease()), seedSnapshot());
    // Exactly the 80, under the dictionary's own names; no country.
    assert.deepEqual(
      diff.subdivisions.retired.map((entry) => entry.code),
      [...nonIsoSeed].sort(),
    );
    assert.deepEqual(
      byCountry(diff.subdivisions.retired.map((entry) => entry.code)),
      nonIsoByCountry,
    );
    assert.deepEqual(
      diff.subdivisions.retired.find((entry) => entry.code === "HK-NKT"),
      { code: "HK-NKT", name: "Kwai Tsing District" },
    );
    assert.deepEqual(diff.countries.retired, []);
    assert.deepEqual(diff.subdivisions.restored, []);
    // Indonesia's provinces are listed one level down: valid, never retired.
    // XK is in no release, and is never retired either.
    assert.equal(
      diff.subdivisions.retired.some((entry) => /^(ID|XK)-/.test(entry.code)),
      false,
    );
    assert.equal(changeCount(diff), 1 + seedAdds.length + 80);
    // A code already retired is not retired again.
    const again = dictionaryDiff(parse(isoRelease()), seedSnapshot(nonIsoSeed));
    assert.deepEqual(again.subdivisions.retired, []);
    assert.deepEqual(again.subdivisions.restored, []);
    // XK and its subdivisions stay, whatever the release leaves out.
    const kept = dictionaryDiff(parse(isoRelease()), {
      countries: seedSnapshot().countries,
      subdivisions: [
        ...seedSnapshot().subdivisions,
        { code: "XK-01", name: "Prishtina", retired: false },
      ],
    });
    assert.equal(
      [...kept.countries.retired, ...kept.subdivisions.retired].some((entry) =>
        entry.code.startsWith(keptCountryCode),
      ),
      false,
    );
  });

  await t.test("a retired code the release lists again is restored", () => {
    // GT-AV and DE-BY are listed at the top level, ID-JB only one level down:
    // every level counts. Each keeps the dictionary's name; ISO's local form of
    // DE-BY rides along to be shown, never written.
    const diff = dictionaryDiff(
      parse(),
      seedSnapshot(["GT-AV", "DE-BY", "ID-JB"]),
    );
    assert.deepEqual(diff.subdivisions.restored, [
      { code: "DE-BY", name: "Bavaria", isoName: "Bayern" },
      { code: "GT-AV", name: "Alta Verapaz" },
      { code: "ID-JB", name: "West Java" },
    ]);
    assert.deepEqual(diff.subdivisions.retired, []);
    // Still in the dictionary, so never added again.
    assert.equal(
      diff.subdivisions.added.some((entry) => entry.code === "GT-AV"),
      false,
    );
    // A retired code the release still leaves out stays as it is.
    const still = dictionaryDiff(parse(isoRelease()), seedSnapshot(["GT-AV"]));
    assert.equal(
      [...still.subdivisions.retired, ...still.subdivisions.restored].some(
        (entry) => entry.code === "GT-AV",
      ),
      false,
    );
  });

  await t.test("a country ISO 3166-1 drops is retired, then restored", () => {
    // Andorra leaves 3166-1, and with it every one of its subdivisions.
    const files = isoRelease();
    files.countries = files.countries.filter(
      (country) => country.alpha_2 !== "AD",
    );
    files.subdivisions = files.subdivisions.filter(
      (entry) => !(entry.code as string).startsWith("AD-"),
    );
    const andorra = seedSubdivisionCodes.filter((code) =>
      code.startsWith("AD-"),
    );
    assert.ok(andorra.length > 0);
    const gone = dictionaryDiff(parse(files), seedSnapshot(nonIsoSeed));
    assert.deepEqual(gone.countries.retired, [{ code: "AD", name: "Andorra" }]);
    assert.deepEqual(
      gone.subdivisions.retired.map((entry) => entry.code),
      [...andorra].sort(),
    );
    // Back in a later release, renamed on the way: restored and renamed.
    const back = parse(isoRelease());
    const renamed = {
      ...back,
      countries: back.countries.map((country) =>
        country.code === "AD"
          ? { ...country, name: "Principat d'Andorra" }
          : country,
      ),
    };
    const restored = dictionaryDiff(
      renamed,
      seedSnapshot([...nonIsoSeed, "AD", ...andorra]),
    );
    assert.deepEqual(restored.countries.restored, [
      { code: "AD", name: "Andorra" },
    ]);
    assert.deepEqual(restored.countries.renamed, [
      { code: "AD", from: "Andorra", to: "Principat d'Andorra" },
      { code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" },
    ]);
    assert.deepEqual(
      restored.subdivisions.restored.map((entry) => entry.code),
      [...andorra].sort(),
    );
    // XK is never retired, though no release lists it.
    assert.equal(
      gone.countries.retired.some((entry) => entry.code === keptCountryCode),
      false,
    );
    // A restored country carries no ISO name: the rename row has it.
    assert.ok(
      restored.countries.restored.every((entry) => !("isoName" in entry)),
    );
  });

  await t.test("a country or region alone is a change both ways", () => {
    // The dictionary right after a sync to the seed release: every country and
    // every top-level subdivision it lists. AQ has no subdivision at all.
    const synced = parse();
    const dictionary: DictionarySnapshot = {
      countries: synced.countries.map(({ code, name }) => ({
        code,
        name,
        retired: false,
      })),
      subdivisions: synced.subdivisions
        .filter((entry) => entry.parent === null)
        .map(({ code, name }) => ({ code, name, retired: false })),
    };
    assert.ok(!dictionary.subdivisions.some((e) => e.code.startsWith("AQ-")));
    const gone = dictionaryDiff(
      parse(releaseWithout(files, "AQ")),
      dictionary,
    );
    assert.deepEqual(gone.countries.retired, [
      { code: "AQ", name: "Antarctica" },
    ]);
    assert.equal(changeCount(gone), 1);
    assert.equal(diffCounts(gone).countriesRetired, 1);
    // A country or region retired always asks for a confirmation.
    assert.equal(needsConfirmation(gone, dictionary), true);
    const back = dictionaryDiff(synced, {
      ...dictionary,
      countries: dictionary.countries.map((country) =>
        country.code === "AQ" ? { ...country, retired: true } : country,
      ),
    });
    assert.deepEqual(back.countries.restored, [
      { code: "AQ", name: "Antarctica" },
    ]);
    assert.equal(changeCount(back), 1);
    assert.equal(diffCounts(back).countriesRestored, 1);
    assert.equal(needsConfirmation(back, dictionary), false);
  });

  await t.test("a large retirement needs the operator's confirmation", () => {
    // 4.20.1 against the seed: 80 of 3,535 valid subdivisions, about 2%.
    const usual = dictionaryDiff(parse(isoRelease()), seedSnapshot());
    assert.equal(usual.subdivisions.retired.length, 80);
    assert.equal(needsConfirmation(usual, seedSnapshot()), false);
    // More than 5% of the valid subdivisions, and only the valid ones count:
    // 100 valid and 40 already retired, so 5 is exactly 5% and 6 is more.
    const dictionary: DictionarySnapshot = {
      countries: [{ code: "AA", name: "A", retired: false }],
      subdivisions: Array.from({ length: 140 }, (_, i) => ({
        code: `AA-${i}`,
        name: `S${i}`,
        retired: i >= 100,
      })),
    };
    const retiring = (count: number): DictionaryDiff => ({
      version: "4.20.1",
      countries: { added: [], renamed: [], retired: [], restored: [] },
      subdivisions: {
        added: [],
        retired: dictionary.subdivisions
          .slice(0, count)
          .map(({ code, name }) => ({ code, name })),
        restored: [],
      },
    });
    assert.equal(needsConfirmation(retiring(5), dictionary), false);
    assert.equal(needsConfirmation(retiring(6), dictionary), true);
    assert.equal(needsConfirmation(retiring(0), dictionary), false);
    // Any country or region, whatever the share.
    assert.equal(
      needsConfirmation(
        {
          ...retiring(0),
          countries: {
            added: [],
            renamed: [],
            retired: [{ code: "AA", name: "A" }],
            restored: [],
          },
        },
        dictionary,
      ),
      true,
    );
  });

  await t.test("the digest is canonical and covers every field", () => {
    const diff: DictionaryDiff = {
      version: "4.20.1",
      countries: {
        added: [
          { code: "AA", name: "A" },
          { code: "AB", name: "B" },
        ],
        renamed: [{ code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" }],
        retired: [
          { code: "AD", name: "Andorra" },
          { code: "AN", name: "Netherlands Antilles" },
        ],
        restored: [{ code: "YU", name: "Yugoslavia" }],
      },
      subdivisions: {
        added: [
          { code: "SG-01", name: "Central Singapore" },
          { code: "SG-02", name: "North East" },
        ],
        retired: [
          { code: "HK-NIS", name: "Islands District" },
          { code: "HK-NKT", name: "Kwai Tsing District" },
        ],
        restored: [
          { code: "GT-AV", name: "Alta Verapaz" },
          { code: "GT-BV", name: "Baja Verapaz" },
        ],
      },
    };
    const digest = diffDigest(diff);
    assert.match(digest, /^[0-9a-f]{64}$/);
    // Order does not matter, and neither do how many rows use a code, how many
    // of them are routed, or ISO's name for a code it restores.
    const reversed = <T>(list: T[]) => [...list].reverse();
    assert.equal(
      diffDigest({
        ...diff,
        countries: {
          ...diff.countries,
          added: reversed(diff.countries.added),
          retired: reversed(diff.countries.retired),
          restored: reversed(diff.countries.restored),
        },
        subdivisions: {
          added: reversed(diff.subdivisions.added),
          retired: reversed(diff.subdivisions.retired).map((entry) => ({
            ...entry,
            prefixes: 9,
            routed: 8,
            cities: 0,
            zipcodes: 0,
          })),
          restored: reversed(diff.subdivisions.restored).map((entry) => ({
            ...entry,
            isoName: `${entry.name} (ISO)`,
          })),
        },
      }),
      digest,
    );
    // Every value does: the version, a rename, and every list.
    const subdivisions = diff.subdivisions;
    for (const changed of [
      { ...diff, version: "4.20.2" },
      {
        ...diff,
        countries: {
          ...diff.countries,
          renamed: [{ code: "CI", from: "Ivory", to: "Côte d'Ivoire" }],
        },
      },
      {
        ...diff,
        subdivisions: { ...subdivisions, added: subdivisions.added.slice(1) },
      },
      {
        ...diff,
        countries: {
          ...diff.countries,
          retired: diff.countries.retired.slice(1),
        },
      },
      {
        ...diff,
        countries: { ...diff.countries, restored: [] },
      },
      {
        ...diff,
        subdivisions: {
          ...subdivisions,
          retired: subdivisions.retired.slice(1),
        },
      },
      // The same code, restored instead of retired.
      {
        ...diff,
        subdivisions: {
          ...subdivisions,
          retired: subdivisions.retired.slice(1),
          restored: [...subdivisions.restored, subdivisions.retired[0]],
        },
      },
      {
        ...diff,
        subdivisions: {
          ...subdivisions,
          restored: [{ code: "GT-AV", name: "Alta Verapaz (old)" }],
        },
      },
    ])
      assert.notEqual(diffDigest(changed), digest);
  });

  await t.test("request bodies are strict", () => {
    parseCheckRequest({});
    invalid(() => parseCheckRequest({ version: "4.20.1" }));
    const digest = "a".repeat(64);
    const counts = { ...noCounts, subdivisionsRetired: 80 };
    assert.deepEqual(parseApplyRequest({ version: "4.20.1", digest, counts }), {
      version: "4.20.1",
      digest,
      counts,
      confirmed: false,
    });
    assert.deepEqual(
      parseApplyRequest({ version: "4.20.1", digest, counts, confirmed: true }),
      { version: "4.20.1", digest, counts, confirmed: true },
    );
    // Six of the seven: a client that dropped a group.
    const six = Object.fromEntries(Object.entries(counts).slice(0, 6));
    for (const body of [
      {},
      { version: "4.20.1" },
      { digest },
      // A tab opened before the counts existed.
      { version: "4.20.1", digest },
      { version: "4.20.1", digest, counts, extra: true },
      { version: "v4.20.1", digest, counts },
      { version: "4.20.1-rc1", digest, counts },
      { version: 4.2, digest, counts },
      { version: "4.20.1", digest: "A".repeat(64), counts },
      { version: "4.20.1", digest: "a".repeat(63), counts },
      // Counts that are not exactly the seven whole numbers.
      { version: "4.20.1", digest, counts: six },
      { version: "4.20.1", digest, counts: { ...counts, routed: 0 } },
      { version: "4.20.1", digest, counts: { ...counts, countriesAdded: -1 } },
      { version: "4.20.1", digest, counts: { ...counts, countriesAdded: 1.5 } },
      { version: "4.20.1", digest, counts: { ...counts, countriesAdded: "0" } },
      { version: "4.20.1", digest, counts: [0, 0, 0, 0, 0, 80, 0] },
      { version: "4.20.1", digest, counts: null },
      // The confirmation is given or left out, never anything else.
      { version: "4.20.1", digest, counts, confirmed: false },
      { version: "4.20.1", digest, counts, confirmed: "yes" },
      { version: "4.20.1", digest, counts, confirmed: null },
    ])
      invalid(() => parseApplyRequest(body));

    // Under the lock, the request is held to the diff it recomputed.
    const diff = dictionaryDiff(parse(isoRelease()), seedSnapshot());
    const shown = {
      version: "4.20.1",
      digest: diffDigest(diff),
      counts: diffCounts(diff),
      confirmed: false,
    };
    assert.doesNotThrow(() => verifyApplyRequest(diff, seedSnapshot(), shown));
    // A page that dropped or never read a group: stale.
    for (const field of Object.keys(noCounts) as Array<
      keyof typeof noCounts
    >) {
      const off = { ...shown.counts, [field]: shown.counts[field] + 1 };
      assert.throws(
        () =>
          verifyApplyRequest(diff, seedSnapshot(), { ...shown, counts: off }),
        dictionaryFailure("stale_preview"),
        field,
      );
    }
    // A diff that needs the confirmation, without it: a malformed request.
    const large = dictionaryDiff(
      parse(releaseWithout(isoRelease(), "AD")),
      seedSnapshot(),
    );
    const asked = { ...shown, counts: diffCounts(large) };
    assert.throws(
      () => verifyApplyRequest(large, seedSnapshot(), asked),
      (error: unknown) =>
        error instanceof CatalogFailure && error.code === "invalid_request",
    );
    assert.doesNotThrow(() =>
      verifyApplyRequest(large, seedSnapshot(), { ...asked, confirmed: true }),
    );
  });
});

// ---------------------------------------------------------------------------
// The adapter: request shapes, retries, caps and configuration.
// ---------------------------------------------------------------------------

test("iso-codes release adapter", { timeout: 60_000 }, async (t) => {
  const upstream = await startUpstream();
  const client = (maxRetry = 2, url = upstream.url) =>
    new IsoCodesReleaseSource({ url, timeoutMs: 500, maxRetry });
  const budget = () => AbortSignal.timeout(10_000);
  const files = seedRelease();
  try {
    await t.test(
      "tags and files are read where GitLab keeps them",
      async () => {
        upstream.set(serve(["v4.20.1", "v4.19.0"], { "4.20.1": files }));
        assert.equal(await client().latest(budget()), "4.20.1");
        const release = await client().release("4.20.1", budget());
        assert.equal(release.countries.length, files.countries.length);
        assert.equal(upstream.paths()[0], tagsPath);
        assert.deepEqual(
          upstream.paths().slice(1).sort(),
          [rawPath("4.20.1", 1), rawPath("4.20.1", 2)].sort(),
        );
        assert.ok(
          upstream.requests.every(
            (request) => request.accept === "application/json",
          ),
        );
      },
    );

    await t.test(
      "tags request asks for per_page=100 so non-release tags do not crowd out releases",
      async () => {
        upstream.requests.length = 0;
        const candidates = [
          ...Array.from({ length: 25 }, (_, i) => `v4.21.0-rc${25 - i}`),
          "v4.20.1",
        ];
        upstream.set(serve(candidates, { "4.20.1": files }));
        assert.equal(await client().latest(budget()), "4.20.1");
        assert.deepEqual(upstream.paths(), [tagsPath]);
      },
    );

    await t.test("a failing status is retried, then refused", async () => {
      upstream.requests.length = 0;
      upstream.set(() => ({ status: 500, body: "{}" }));
      await assert.rejects(
        client(2).latest(budget()),
        dictionaryFailure("upstream_unavailable"),
      );
      assert.equal(upstream.requests.length, 2);
    });

    await t.test("a redirect is never followed", async () => {
      upstream.requests.length = 0;
      upstream.set((path) =>
        path === tagsPath
          ? { status: 302, headers: { location: "/elsewhere" } }
          : json([{ name: "v9.9.9" }]),
      );
      await assert.rejects(
        client(2).latest(budget()),
        dictionaryFailure("upstream_unavailable"),
      );
      assert.deepEqual(upstream.paths(), [tagsPath, tagsPath]);
    });

    await t.test("an unreadable answer is refused at once", async () => {
      for (const answer of [
        { status: 200, body: "<html>not json</html>" },
        { status: 200, body: Buffer.from([0x5b, 0xff, 0xfe, 0x5d]) },
        { status: 200, body: "" },
      ] satisfies Answer[]) {
        upstream.requests.length = 0;
        upstream.set(() => answer);
        await assert.rejects(
          client(3).latest(budget()),
          dictionaryFailure("invalid_release"),
        );
        assert.equal(upstream.requests.length, 1);
      }
    });

    await t.test("oversized answers are refused, declared or not", async () => {
      const big = "[" + " ".repeat(isoCodesByteCaps.tags) + "]";
      upstream.requests.length = 0;
      upstream.set(() => ({
        status: 200,
        body: big,
        headers: { "content-length": String(Buffer.byteLength(big)) },
      }));
      await assert.rejects(
        client(3).latest(budget()),
        dictionaryFailure("invalid_release"),
      );
      // Streamed without a length: the reader stops at the cap.
      upstream.set(() => ({
        status: 200,
        chunks: Array.from({ length: 20 }, () => " ".repeat(64 * 1024)),
        body: "[]",
      }));
      await assert.rejects(
        client(3).latest(budget()),
        dictionaryFailure("invalid_release"),
      );
      assert.equal(upstream.requests.length, 2);
    });

    await t.test("the caller's budget ends the run", async () => {
      upstream.set(() => "hang");
      const started = Date.now();
      await assert.rejects(
        client(5).latest(AbortSignal.timeout(300)),
        dictionaryFailure("upstream_unavailable"),
      );
      assert.ok(Date.now() - started < 5_000);
      // And a per-attempt timeout ends each attempt.
      await assert.rejects(
        client(2).release("4.20.1", budget()),
        dictionaryFailure("upstream_unavailable"),
      );
    });

    await t.test("a closed port is unavailable, not invalid", async () => {
      const closed = await startUpstream();
      const url = closed.url;
      await closed.close();
      await assert.rejects(
        client(2, url).latest(budget()),
        dictionaryFailure("upstream_unavailable"),
      );
    });

    await t.test("only a release version reaches the URL", async () => {
      upstream.requests.length = 0;
      await assert.rejects(
        client().release("../../etc", budget()),
        dictionaryFailure("invalid_release"),
      );
      assert.equal(upstream.requests.length, 0);
    });

    await t.test("configuration is explicit and bounded", () => {
      const fixed = { timeoutMs: 15_000, maxRetry: 2 };
      assert.deepEqual(readIsoCodesConfig({}), {
        url: defaultIsoCodesUrl,
        ...fixed,
      });
      assert.deepEqual(readIsoCodesConfig({ ISO_CODES_URL: "" }), {
        url: defaultIsoCodesUrl,
        ...fixed,
      });
      assert.equal(
        readIsoCodesConfig({ ISO_CODES_URL: "http://127.0.0.1:8080/" }).url,
        "http://127.0.0.1:8080",
      );
      assert.equal(
        readIsoCodesConfig({ ISO_CODES_URL: "https://mirror.example/gitlab/" })
          .url,
        "https://mirror.example/gitlab",
      );
      for (const value of [
        "salsa.debian.org",
        "ftp://salsa.debian.org",
        "https://user:secret@salsa.debian.org",
        "https://salsa.debian.org/?ref=main",
        "https://salsa.debian.org/#top",
        // Empty `search` and `hash`, but still a query and a fragment.
        "https://salsa.debian.org/?",
        "https://salsa.debian.org/#",
        "https://salsa.debian.org?",
      ])
        assert.throws(() => readIsoCodesConfig({ ISO_CODES_URL: value }));
      for (const bad of [
        { url: upstream.url, timeoutMs: 15_000, maxRetry: 0 },
        { url: upstream.url, timeoutMs: 50, maxRetry: 2 },
        { url: `${upstream.url}/`, timeoutMs: 15_000, maxRetry: 2 },
        { url: "file:///etc", timeoutMs: 15_000, maxRetry: 2 },
      ])
        assert.throws(() => new IsoCodesReleaseSource(bad));
    });
  } finally {
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// The I/O matrix, against the full seed.
// ---------------------------------------------------------------------------

test(
  "PostgreSQL ISO 3166 dictionary check and apply",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const upstream = await startUpstream();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      name = await testSchema(admin, "dictionary_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));
      const seeded = await seedLocations(admin);
      assert.deepEqual(seeded, {
        countries: locations.countries.length,
        subdivisions: locations.subdivisions.length,
      });

      const store = new PostgresIdentityStore(pool);
      let source = new IsoCodesReleaseSource({
        url: upstream.url,
        timeoutMs: 1_000,
        maxRetry: 2,
      });
      const dictionary = new PostgresDictionary(store, () => source);
      const api = dictionaryHandlers(() => ({ dictionary, origin }));
      const publicApi = locationHandlers(() => ({
        locations: new PostgresLocations(store, pool!),
        origin,
      }));
      const releases: Record<string, ReleaseFiles> = {
        "4.20.1": seedRelease(),
      };
      upstream.set(serve(["v4.20.1", "v4.20.0", "iso-codes-4.7.0"], releases));

      const adminA = await account(admin, store, "platform_admin");
      const adminB = await account(admin, store, "platform_admin");
      const user = await account(admin, store, "user");
      const restricted = (
        await store.issueSession(adminA.id, "password_verified", fixture)
      ).token;

      // What a sync must never touch: a record with a published version, a
      // located prefix (one on a non-ISO code), a city and a zipcode.
      const rows = catalogRows(admin, store);
      const record = await rows.record(user.id, 64500);
      const city = (
        await admin.query(
          "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1,'DE','BY','Munich') RETURNING id",
          [user.id],
        )
      ).rows[0].id as string;
      const zipcode = (
        await admin.query(
          "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1,'DE','BY',$2,'80331') RETURNING id",
          [user.id, city],
        )
      ).rows[0].id as string;
      const located = await rows.prefix(user.id, record.id, "192.0.2.0/24");
      await admin.query(
        "UPDATE prefixes SET country_code='DE', subdivision_code='BY', city_id=$2, zipcode_id=$3 WHERE id=$1",
        [located.id, city, zipcode],
      );
      const hongKong = await rows.prefix(user.id, record.id, "198.51.100.0/24");
      await admin.query(
        "UPDATE prefixes SET country_code='HK', subdivision_code='NKT' WHERE id=$1",
        [hongKong.id],
      );
      const version = (
        await admin.query(
          `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count)
           VALUES ($1, 1, 'successful', $2, 30, 1) RETURNING id`,
          [record.id, "c".repeat(64)],
        )
      ).rows[0].id as string;
      await admin.query(
        "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
        [record.id, version],
      );
      const untouched = await catalog(admin);

      await t.test("only a platform admin causes a download", async () => {
        const before = await written(admin);
        for (const path of ["check", "apply"] as const) {
          const body = path === "check" ? {} : madeUp();
          const anonymous = await reply(
            api[path](apiRequest(path, null, body)),
          );
          assert.equal(anonymous.status, 401);
          const forged = await reply(
            api[path](apiRequest(path, "x".repeat(43), body)),
          );
          assert.equal(forged.status, 401);
          const member = await reply(
            api[path](apiRequest(path, user.token, body)),
          );
          assert.equal(member.status, 403);
          assert.equal(member.body.code, "forbidden");
          const halfway = await reply(
            api[path](apiRequest(path, restricted, body)),
          );
          assert.equal(halfway.status, 403);
        }
        await assert.rejects(
          dictionary.state(user.token),
          (error: unknown) =>
            error instanceof IdentityFailure && error.code === "forbidden",
        );
        assert.equal(upstream.requests.length, 0);
        assert.deepEqual(await written(admin), before);
      });

      await t.test("a bad request is refused before any download", async () => {
        const before = await written(admin);
        const token = adminA.token;
        const wrongOrigin = await reply(
          api.check(
            apiRequest("check", token, {}, { origin: "https://evil.example" }),
          ),
        );
        assert.equal(wrongOrigin.status, 403);
        assert.equal(wrongOrigin.body.code, "origin_not_allowed");
        const noOrigin = await reply(
          api.apply(apiRequest("apply", token, {}, { origin: null })),
        );
        assert.equal(noOrigin.status, 403);
        // Origin precedes the cookie: an anonymous cross-site caller gets 403.
        const anonymousCrossSite = await reply(
          api.check(
            apiRequest("check", null, {}, { origin: "https://evil.example" }),
          ),
        );
        assert.equal(anonymousCrossSite.status, 403);
        for (const request of [
          apiRequest("check", token, { version: "4.20.1" }),
          apiRequest("check", token, [], { raw: "[]" }),
          apiRequest("check", token, null, { raw: "{" }),
          apiRequest("check", token, {}, { contentType: "text/plain" }),
        ]) {
          const answer = await reply(api.check(request));
          assert.equal(answer.status, 400);
          assert.equal(answer.body.code, "invalid_request");
        }
        const digest = "b".repeat(64);
        const counts = noCounts;
        for (const body of [
          {},
          { version: "4.20.1" },
          { digest },
          // A tab opened before the counts existed: refused, not applied.
          { version: "4.20.1", digest },
          { version: "4.20.1", digest, counts, force: true },
          { version: "v4.20.1", digest, counts },
          { version: "4.20.1", digest: "nope", counts },
          { version: "4.20.1", digest, counts: { countriesAdded: 0 } },
          {
            version: "4.20.1",
            digest,
            counts: { ...counts, countriesAdded: -1 },
          },
          { version: "4.20.1", digest, counts, confirmed: "yes" },
        ]) {
          const answer = await reply(
            api.apply(apiRequest("apply", token, body)),
          );
          assert.equal(answer.status, 400, JSON.stringify(body));
          assert.deepEqual(answer.body, {
            code: "invalid_request",
            message: dictionaryInvalidRequestMessage,
          });
        }
        const malformed = await reply(
          api.apply(apiRequest("apply", token, null, { raw: '{"version":' })),
        );
        assert.equal(malformed.status, 400);
        const oversized = await reply(
          api.apply(
            apiRequest("apply", token, {
              ...madeUp(),
              digest: "x".repeat(9000),
            }),
          ),
        );
        assert.equal(oversized.status, 413);
        assert.equal(upstream.requests.length, 0);
        assert.deepEqual(await written(admin), before);
      });

      await t.test("an unreachable upstream writes nothing", async () => {
        const before = await written(admin);
        const unreachable = async (path: "check" | "apply") => {
          const body = path === "check" ? {} : madeUp();
          const answer = await reply(
            api[path](apiRequest(path, adminA.token, body)),
          );
          assert.equal(answer.status, 503);
          assert.deepEqual(answer.body, {
            code: "upstream_unavailable",
            message: dictionaryUpstreamMessage,
          });
        };
        // A non-200 answer, retried once.
        upstream.requests.length = 0;
        upstream.set(() => ({ status: 500, body: "{}" }));
        await unreachable("check");
        assert.deepEqual(upstream.paths(), [tagsPath, tagsPath]);
        await unreachable("apply");
        // The tags answer, the files do not.
        upstream.set((path) =>
          path === tagsPath
            ? serve(["v4.20.1"], releases)(path)
            : { status: 404, body: "{}" },
        );
        await unreachable("check");
        // A timeout, and a connection error.
        upstream.set(() => "hang");
        source = new IsoCodesReleaseSource({
          url: upstream.url,
          timeoutMs: 200,
          maxRetry: 2,
        });
        await unreachable("check");
        await unreachable("apply");
        const closed = await startUpstream();
        await closed.close();
        source = new IsoCodesReleaseSource({
          url: closed.url,
          timeoutMs: 1_000,
          maxRetry: 2,
        });
        await unreachable("check");
        source = new IsoCodesReleaseSource({
          url: upstream.url,
          timeoutMs: 1_000,
          maxRetry: 2,
        });
        upstream.set(
          serve(["v4.20.1", "v4.20.0", "iso-codes-4.7.0"], releases),
        );
        assert.deepEqual(await written(admin), before);
      });

      await t.test("an invalid release writes nothing", async () => {
        const before = await written(admin);
        const variant = (change: (release: ReleaseFiles) => void) => {
          const release = seedRelease();
          change(release);
          return release;
        };
        const cases: Array<
          [string, (path: string) => Answer, "check" | "apply"]
        > = [
          [
            "bad JSON",
            (path) =>
              path === rawPath("4.20.1", 2)
                ? { status: 200, body: '{"3166-2": [' }
                : serve(["v4.20.1"], releases)(path),
            "check",
          ],
          [
            "oversize",
            (path) =>
              path === rawPath("4.20.1", 1)
                ? {
                    status: 200,
                    body: " ".repeat(isoCodesByteCaps.countries + 1),
                  }
                : serve(["v4.20.1"], releases)(path),
            "check",
          ],
          [
            "bad code",
            serve(["v4.20.1"], {
              "4.20.1": variant((r) => (r.countries[0].alpha_2 = "usa")),
            }),
            "check",
          ],
          [
            "duplicate",
            serve(["v4.20.1"], {
              "4.20.1": variant((r) =>
                r.subdivisions.push({ code: "SG-01", name: "Again" }),
              ),
            }),
            "check",
          ],
          [
            "unknown country",
            serve(["v4.20.1"], {
              "4.20.1": variant((r) =>
                r.subdivisions.push({ code: "QQ-01", name: "Nowhere" }),
              ),
            }),
            "check",
          ],
          [
            "unknown parent",
            serve(["v4.20.1"], {
              "4.20.1": variant((r) =>
                r.subdivisions.push({
                  code: "FR-01",
                  name: "Ain",
                  parent: "FR-XYZ",
                }),
              ),
            }),
            "apply",
          ],
          [
            "too few entries",
            serve(["v4.20.1"], {
              "4.20.1": variant(
                (r) => (r.subdivisions = r.subdivisions.slice(0, 100)),
              ),
            }),
            "check",
          ],
          [
            "no release tag",
            serve(["iso-codes-4.7.0", "debian/4.20.1-1"], releases),
            "check",
          ],
        ];
        for (const [label, handler, path] of cases) {
          upstream.set(handler);
          const body = path === "check" ? {} : madeUp();
          const answer = await reply(
            api[path](apiRequest(path, adminA.token, body)),
          );
          assert.equal(answer.status, 502, label);
          assert.deepEqual(
            answer.body,
            {
              code: "invalid_release",
              message: dictionaryInvalidReleaseMessage,
            },
            label,
          );
        }
        upstream.set(
          serve(["v4.20.1", "v4.20.0", "iso-codes-4.7.0"], releases),
        );
        assert.deepEqual(await written(admin), before);
      });

      // Admin A previews first; admin B previews and applies the same release
      // afterwards, so A's preview is stale by the time A applies it.
      let previewA: CheckData | undefined;

      await t.test("check finds the adds and the renames", async () => {
        const before = await written(admin);
        upstream.requests.length = 0;
        const answer = await reply(
          api.check(apiRequest("check", adminA.token, {})),
        );
        assert.equal(answer.status, 200);
        assert.equal(answer.body.code, 0);
        const check = checkData(answer);
        previewA = check;
        assert.equal(check.version, "4.20.1");
        assert.equal(check.upToDate, false);
        // This release lists every seed code: adds and renames only.
        assert.deepEqual(check.countries, {
          added: [],
          renamed: [{ code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" }],
          retired: [],
          restored: [],
        });
        assert.deepEqual(
          check.subdivisions.added.map((entry) => entry.code),
          seedAdds,
        );
        assert.deepEqual(check.subdivisions.retired, []);
        assert.deepEqual(check.subdivisions.restored, []);
        assert.deepEqual(check.subdivisions.added[1], {
          code: "SG-01",
          name: "Central Singapore",
        });
        // Names and levels: DE-BY's ISO name, the lower-level FR-75C, the
        // provinces of Indonesia and XK are all out of the diff.
        const codes = new Set(
          check.subdivisions.added.map((entry) => entry.code),
        );
        for (const code of ["DE-BY", "FR-75C", "ID-JB", "ID-JK"])
          assert.equal(codes.has(code), false, code);
        assert.ok(![...codes].some((code) => code.startsWith("XK-")));
        assert.match(check.digest, /^[0-9a-f]{64}$/);
        assert.equal(check.digest, diffDigest(check));
        // Adds and renames move no feed line: no record will get a draft, and
        // nothing is retired, so nothing asks for a confirmation.
        assert.deepEqual(check.affected, { records: 0, owners: 0 });
        assert.equal(check.needsConfirmation, false);
        assert.deepEqual(
          upstream.paths().sort(),
          [rawPath("4.20.1", 1), rawPath("4.20.1", 2), tagsPath].sort(),
        );
        assert.deepEqual(await written(admin), before);
        assert.deepEqual(await dictionary.state(adminA.token), {
          version: null,
          syncedAt: null,
          syncedBy: null,
        });
      });

      await t.test("apply writes exactly the preview, once", async () => {
        const preview = checkData(
          await reply(api.check(apiRequest("check", adminB.token, {}))),
        );
        assert.equal(preview.digest, previewA?.digest);
        upstream.requests.length = 0;
        const answer = await reply(
          api.apply(apiRequest("apply", adminB.token, applyBody(preview))),
        );
        assert.equal(answer.status, 200);
        // No record moved, so no second sentence.
        assert.equal(
          answer.body.message,
          dictionaryUpdatedMessage("4.20.1", 0),
        );
        assert.equal(
          answer.body.message,
          "Dictionary updated to iso-codes 4.20.1.",
        );
        const sync = (
          answer.body.data as unknown as { sync: Record<string, unknown> }
        ).sync;
        assert.deepEqual(
          { ...sync, syncedAt: typeof sync.syncedAt },
          {
            version: "4.20.1",
            syncedAt: "string",
            countriesAdded: 0,
            countriesRenamed: 1,
            subdivisionsAdded: seedAdds.length,
            countriesRetired: 0,
            countriesRestored: 0,
            subdivisionsRetired: 0,
            subdivisionsRestored: 0,
            recordsBumped: 0,
          },
        );
        // Nothing retired or restored, and no record bumped.
        assert.deepEqual(await recorded(admin), recordedNothing);
        // The previewed release again, and only it: no tag list.
        assert.deepEqual(upstream.paths().sort(), [
          rawPath("4.20.1", 1),
          rawPath("4.20.1", 2),
        ]);
        assert.equal(await countryName(admin, "CI"), "Côte d'Ivoire");
        assert.equal(
          await subdivisionName(admin, "SG-01"),
          "Central Singapore",
        );
        assert.equal(await subdivisionName(admin, "TW-TPE"), "Taipei");
        assert.equal(await subdivisionName(admin, "ID-JW"), "Jawa");
        assert.equal(await subdivisionName(admin, "DE-BY"), "Bavaria");
        assert.equal(await subdivisionName(admin, "ID-JB"), "West Java");
        assert.equal(await subdivisionName(admin, "FR-75C"), null);
        assert.equal(
          await subdivisionName(admin, "HK-NKT"),
          "Kwai Tsing District",
        );
        assert.equal(await countryName(admin, "XK"), "Kosovo");
        assert.equal(await countryName(admin, "TW"), "Taiwan");
        const counts = (
          await admin.query(
            "SELECT (SELECT count(*)::int FROM countries) AS c, (SELECT count(*)::int FROM subdivisions) AS s",
          )
        ).rows[0];
        assert.deepEqual(counts, {
          c: locations.countries.length,
          s: locations.subdivisions.length + seedAdds.length,
        });
        const rowsWritten = (
          await admin.query(
            `SELECT version, synced_by, countries_added, countries_renamed, subdivisions_added,
                    countries_retired, countries_restored, subdivisions_retired, subdivisions_restored
               FROM location_dictionary_syncs`,
          )
        ).rows;
        assert.deepEqual(rowsWritten, [
          {
            version: "4.20.1",
            synced_by: adminB.id,
            countries_added: 0,
            countries_renamed: 1,
            subdivisions_added: seedAdds.length,
            countries_retired: 0,
            countries_restored: 0,
            subdivisions_retired: 0,
            subdivisions_restored: 0,
          },
        ]);
        const audits = (
          await admin.query(
            "SELECT actor_user_id, target_user_id, action, metadata FROM identity_audit_events WHERE action = $1",
            [dictionarySyncAuditAction],
          )
        ).rows;
        assert.deepEqual(audits, [
          {
            actor_user_id: adminB.id,
            target_user_id: adminB.id,
            action: dictionarySyncAuditAction,
            metadata: {
              before: null,
              after: "4.20.1",
              changed: 1 + seedAdds.length,
            },
          },
        ]);
        // The pickers read the public dictionary: the new codes are there now.
        const singaporeList = await reply(
          publicApi.subdivisions(
            new Request(`${origin}/api/locations/subdivisions?country=SG`),
          ),
        );
        assert.deepEqual(
          (
            singaporeList.body.data as unknown as {
              subdivisions: Array<{ code: string; name: string }>;
            }
          ).subdivisions.map((entry) => entry.code),
          ["01", "02", "03", "04", "05"],
        );
        // Nothing a feed is made of moved, and nothing was published.
        assert.deepEqual(await catalog(admin), untouched);
        const state = await dictionary.state(adminA.token);
        assert.equal(state.version, "4.20.1");
        assert.equal(state.syncedBy, adminB.email);
        assert.ok(state.syncedAt instanceof Date);
      });

      await t.test("a stale preview writes nothing", async () => {
        assert.ok(previewA);
        const before = await written(admin);
        const answer = await reply(
          api.apply(
            apiRequest("apply", adminA.token, applyBody(previewA)),
          ),
        );
        assert.equal(answer.status, 409);
        assert.deepEqual(answer.body, {
          code: "stale_preview",
          message: dictionaryStaleMessage,
        });
        assert.deepEqual(await written(admin), before);
      });

      let current: CheckData | undefined;
      await t.test("checking again says it is up to date", async () => {
        const before = await written(admin);
        const answer = await reply(
          api.check(apiRequest("check", adminA.token, {})),
        );
        assert.equal(answer.status, 200);
        assert.equal(answer.body.message, dictionaryCurrentMessage);
        current = checkData(answer);
        assert.equal(current.upToDate, true);
        assert.deepEqual(current.countries, {
          added: [],
          renamed: [],
          retired: [],
          restored: [],
        });
        assert.deepEqual(current.subdivisions, {
          added: [],
          retired: [],
          restored: [],
        });
        assert.deepEqual(await written(admin), before);
      });

      await t.test("applying an empty diff writes nothing", async () => {
        assert.ok(current);
        const before = await written(admin);
        const answer = await reply(
          api.apply(
            apiRequest("apply", adminA.token, applyBody(current)),
          ),
        );
        assert.equal(answer.status, 409);
        assert.deepEqual(answer.body, {
          code: "up_to_date",
          message: dictionaryUpToDateMessage,
        });
        assert.deepEqual(await written(admin), before);
      });

      let next: CheckData | undefined;
      await t.test(
        "one transaction: a failed write leaves nothing",
        async () => {
          releases["4.21.0"] = nextRelease();
          upstream.set(serve(["v4.21.0", "v4.20.1"], releases));
          next = checkData(
            await reply(api.check(apiRequest("check", adminA.token, {}))),
          );
          assert.equal(next.version, "4.21.0");
          assert.deepEqual(next.countries.added, [
            { code: "AA", name: "Testland" },
          ]);
          assert.deepEqual(next.subdivisions.added, [
            { code: "AA-01", name: "Test Province" },
          ]);
          // The sync row's insert fails after the rows were written.
          await admin.query(`CREATE FUNCTION dictionary_fail() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
          await admin.query(`CREATE TRIGGER dictionary_fail BEFORE INSERT ON location_dictionary_syncs
          FOR EACH ROW EXECUTE FUNCTION dictionary_fail()`);
          const before = await written(admin);
          try {
            const answer = await reply(
              api.apply(
                apiRequest("apply", adminA.token, applyBody(next)),
              ),
            );
            assert.equal(answer.status, 503);
            assert.deepEqual(answer.body, {
              code: "unavailable",
              message: dictionaryApplyFailedMessage,
            });
          } finally {
            await admin.query(
              "DROP TRIGGER dictionary_fail ON location_dictionary_syncs",
            );
            await admin.query("DROP FUNCTION dictionary_fail()");
          }
          assert.deepEqual(await written(admin), before);
          assert.equal(await countryName(admin, "AA"), null);
        },
      );

      await t.test(
        "a newer release adds a country and its subdivision",
        async () => {
          assert.ok(next);
          const answer = await reply(
            api.apply(
              apiRequest("apply", adminA.token, applyBody(next)),
            ),
          );
          assert.equal(answer.status, 200);
          assert.equal(await countryName(admin, "AA"), "Testland");
          assert.equal(await subdivisionName(admin, "AA-01"), "Test Province");
          const audit = (
            await admin.query(
              "SELECT actor_user_id, metadata FROM identity_audit_events WHERE action = $1 ORDER BY created_at DESC LIMIT 1",
              [dictionarySyncAuditAction],
            )
          ).rows[0];
          assert.deepEqual(audit, {
            actor_user_id: adminA.id,
            metadata: { before: "4.20.1", after: "4.21.0", changed: 2 },
          });
          assert.deepEqual(await recorded(admin), recordedNothing);
          const state = await dictionary.state(adminB.token);
          assert.equal(state.version, "4.21.0");
          assert.equal(state.syncedBy, adminA.email);
          assert.deepEqual(await catalog(admin), untouched);
        },
      );

      await t.test(
        "an older version is stale, without a download",
        async () => {
          assert.ok(previewA);
          const before = await written(admin);
          upstream.requests.length = 0;
          const answer = await reply(
            api.apply(
              apiRequest("apply", adminA.token, {
                ...applyBody(previewA),
                version: "4.20.1",
              }),
            ),
          );
          assert.equal(answer.status, 409);
          assert.deepEqual(answer.body, {
            code: "stale_preview",
            message: dictionaryStaleMessage,
          });
          assert.equal(upstream.requests.length, 0);
          // A newest tag older than the dictionary's offers nothing to apply.
          upstream.set(serve(["v4.20.1"], releases));
          const check = await reply(
            api.check(apiRequest("check", adminA.token, {})),
          );
          assert.equal(check.status, 200);
          assert.equal(checkData(check).upToDate, true);
          assert.deepEqual(await written(admin), before);
        },
      );

      // A country or region alone: AQ has no subdivision in the dictionary.
      // 4.22.0 leaves it out of ISO 3166-1, and 4.23.0 lists it again. Two
      // prefixes name it, and a feed prints neither: one is not routed, the
      // other is routed on a deleted record.
      await t.test(
        "a country alone is retired, then restored, and no record moves",
        async () => {
          const idle = await rows.prefix(user.id, record.id, "203.0.113.0/24");
          await admin.query(
            "UPDATE prefixes SET country_code = 'AQ', route_active = false WHERE id = $1",
            [idle.id],
          );
          const deleted = await rows.record(user.id, 64501);
          const orphan = await rows.prefix(
            user.id,
            deleted.id,
            "203.0.113.0/24",
          );
          await admin.query(
            "UPDATE prefixes SET country_code = 'AQ' WHERE id = $1",
            [orphan.id],
          );
          await admin.query(
            "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
            [deleted.id],
          );
          const revisions = async () => (await written(admin)).revisions;
          const counters = await revisions();
          const audited = async () =>
            (
              await admin.query(
                "SELECT metadata FROM identity_audit_events WHERE action = $1 ORDER BY created_at DESC LIMIT 1",
                [dictionarySyncAuditAction],
              )
            ).rows[0].metadata;
          const sync = (answer: Reply) =>
            (answer.body.data as unknown as { sync: Record<string, unknown> })
              .sync;
          const check = async () =>
            checkData(
              await reply(api.check(apiRequest("check", adminA.token, {}))),
            );
          releases["4.22.0"] = releaseWithout(nextRelease(), "AQ");
          releases["4.23.0"] = nextRelease();

          upstream.set(serve(["v4.22.0", "v4.21.0"], releases));
          const retiring = await check();
          assert.equal(retiring.version, "4.22.0");
          // One country or region and nothing else: a preview, never "up to
          // date", counted like any other change.
          assert.equal(retiring.upToDate, false);
          assert.deepEqual(retiring.countries, {
            added: [],
            renamed: [],
            retired: [
              {
                code: "AQ",
                name: "Antarctica",
                prefixes: 2,
                routed: 0,
                cities: 0,
                zipcodes: 0,
              },
            ],
            restored: [],
          });
          assert.deepEqual(retiring.subdivisions, {
            added: [],
            retired: [],
            restored: [],
          });
          // Nothing it retires is printed, so no record will get a pending
          // change; a country or region retired still asks for a confirmation.
          assert.deepEqual(retiring.affected, { records: 0, owners: 0 });
          assert.equal(retiring.needsConfirmation, true);
          const retired = await reply(
            api.apply(apiRequest("apply", adminA.token, applyBody(retiring))),
          );
          assert.equal(retired.status, 200, JSON.stringify(retired.body));
          assert.equal(
            retired.body.message,
            "Dictionary updated to iso-codes 4.22.0.",
          );
          assert.equal(sync(retired).countriesRetired, 1);
          assert.equal(sync(retired).recordsBumped, 0);
          assert.deepEqual(await recorded(admin), {
            ...recordedNothing,
            countriesRetired: ["AQ"],
          });
          assert.deepEqual(await audited(), {
            before: "4.21.0",
            after: "4.22.0",
            changed: 1,
          });
          assert.deepEqual(await retiredCodes(admin), ["AQ"]);
          assert.equal(await revisions(), counters);

          upstream.set(serve(["v4.23.0", "v4.22.0", "v4.21.0"], releases));
          const restoring = await check();
          assert.equal(restoring.version, "4.23.0");
          assert.equal(restoring.upToDate, false);
          assert.deepEqual(restoring.countries, {
            added: [],
            renamed: [],
            retired: [],
            restored: [{ code: "AQ", name: "Antarctica" }],
          });
          assert.deepEqual(restoring.subdivisions, {
            added: [],
            retired: [],
            restored: [],
          });
          assert.deepEqual(restoring.affected, { records: 0, owners: 0 });
          assert.equal(restoring.needsConfirmation, false);
          const restored = await reply(
            api.apply(apiRequest("apply", adminA.token, applyBody(restoring))),
          );
          assert.equal(restored.status, 200, JSON.stringify(restored.body));
          assert.equal(sync(restored).countriesRestored, 1);
          assert.equal(sync(restored).recordsBumped, 0);
          assert.deepEqual(await recorded(admin), {
            ...recordedNothing,
            countriesRestored: ["AQ"],
          });
          assert.deepEqual(await audited(), {
            before: "4.22.0",
            after: "4.23.0",
            changed: 1,
          });
          assert.deepEqual(await retiredCodes(admin), []);
          assert.equal(await revisions(), counters);
        },
      );
    } finally {
      await upstream.close();
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);

// ---------------------------------------------------------------------------
// Story 2: the codes no level of a release lists are retired, and the ones a
// later release lists again are restored. The walk starts where production
// stood on 2026-11-18 — the seed with 4.20.1's adds and renames applied — and
// checks 4.20.1 again. Every live record that prints a code whose status moved
// gets a draft, feeds print a retired code empty, and nothing is published.
// ---------------------------------------------------------------------------

/** No registry answer at all: every /24 of a record is its own. */
const nobody: PrefixLookup = {
  async overview() {
    return { relatedPrefixes: [], originAsn: null };
  },
};

/** A release without one country and every subdivision of it. */
function releaseWithout(files: ReleaseFiles, country: string): ReleaseFiles {
  return {
    countries: files.countries.filter((entry) => entry.alpha_2 !== country),
    subdivisions: files.subdivisions.filter(
      (entry) => !(entry.code as string).startsWith(`${country}-`),
    ),
  };
}

const andorraCodes = [
  "AD-02",
  "AD-03",
  "AD-04",
  "AD-05",
  "AD-06",
  "AD-07",
  "AD-08",
];

test(
  "PostgreSQL dictionary retires and restores codes",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    // The races at the end hold a prefix row on one and the dictionary tables
    // on the other, while the store's pool runs the save and the apply.
    const rowHolder = await root.connect();
    const tableHolder = await root.connect();
    const upstream = await startUpstream();
    const storage = await mkdtemp(join(tmpdir(), "geofeed-dictionary-"));
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      name = await testSchema(admin, "dictionary_retire");
      for (const holder of [rowHolder, tableHolder])
        await holder.query(`SET search_path TO ${quoteSchema(name)}`);
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));
      await seedLocations(admin);

      const store = new PostgresIdentityStore(pool);
      const source = new IsoCodesReleaseSource({
        url: upstream.url,
        timeoutMs: 1_000,
        maxRetry: 2,
      });
      const dictionary = new PostgresDictionary(store, () => source);
      const api = dictionaryHandlers(() => ({ dictionary, origin }));
      const files = new FileFeedStore(storage);
      const feeds = new PostgresFeedSource(pool);
      const drafts = new PostgresPendingDiff(store, pool, files);
      const overview = new PostgresOverview(store);
      const prefixes = new PostgresPrefixes(store);
      const jobs = new PostgresFeedJobs(store);
      const queue = new PostgresFeedQueue(pool);
      // 10.1 applied 4.20.1 in production before codes could be retired, so
      // what it wrote is what this release adds and renames: it lists every
      // seed code.
      const releases: Record<string, ReleaseFiles> = {
        "4.20.1": seedRelease(),
      };
      upstream.set(serve(["v4.20.1"], releases));

      const operator = await account(admin, store, "platform_admin");
      const owner = await account(admin, store, "user");
      const rows = catalogRows(admin, store);
      const check = async (): Promise<CheckData> => {
        const answer = await reply(
          api.check(apiRequest("check", operator.token, {})),
        );
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        return checkData(answer);
      };
      /** The page's apply of a preview, or another body for the same route. */
      const apply = (preview: CheckData, body: unknown = applyBody(preview)) =>
        reply(api.apply(apiRequest("apply", operator.token, body)));
      const synced = (answer: Reply) => {
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        const sync = (
          answer.body.data as unknown as { sync: Record<string, unknown> }
        ).sync;
        return { ...sync, syncedAt: typeof sync.syncedAt };
      };
      const counts = {
        syncedAt: "string",
        countriesAdded: 0,
        countriesRenamed: 0,
        subdivisionsAdded: 0,
        countriesRetired: 0,
        countriesRestored: 0,
        subdivisionsRetired: 0,
        subdivisionsRestored: 0,
        recordsBumped: 0,
      };

      // The owner's own city and zipcode on two codes that will be retired.
      const place = async (code: string, city: string, zipcode: string) => {
        const location = [code.slice(0, 2), code.slice(3)];
        const cityId = (
          await admin.query(
            "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1,$2,$3,$4) RETURNING id",
            [owner.id, ...location, city],
          )
        ).rows[0].id as string;
        const zipcodeId = (
          await admin.query(
            "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1,$2,$3,$4,$5) RETURNING id",
            [owner.id, ...location, cityId, zipcode],
          )
        ).rows[0].id as string;
        return { city: cityId, zipcode: zipcodeId };
      };
      const coban = await place("GT-AV", "Cobán", "16001");
      const vella = await place("AD-07", "Andorra la Vella", "AD500");

      const record = async (asNumber: number) =>
        (await rows.record(owner.id, asNumber)).id;
      // One prefix of a record at a location given by its codes, `XX-YYY` or a
      // country or region alone as `XX`, routed unless told otherwise.
      const located = async (
        recordId: string,
        cidr: string,
        code: string,
        options: { active?: boolean; city?: string; zipcode?: string } = {},
      ) => {
        const { id } = await rows.prefix(owner.id, recordId, cidr);
        const [country, subdivision = null] = code.split("-");
        await admin.query(
          `UPDATE prefixes
              SET country_code = $2, subdivision_code = $3, route_active = $4,
                  city_id = $5, zipcode_id = $6
            WHERE id = $1`,
          [
            id,
            country,
            subdivision,
            options.active ?? true,
            options.city ?? null,
            options.zipcode ?? null,
          ],
        );
        return id;
      };
      // HK-NKT as production uses it: 9 prefix rows and no city or zipcode.
      // Six are routed on a live record and one is not, one is not routed on
      // another record, and one is on a deleted record.
      const hk = await record(64500);
      for (let i = 0; i < 6; i++)
        await located(hk, `198.18.${i}.0/24`, "HK-NKT");
      await located(hk, "198.18.6.0/24", "HK-NKT", { active: false });
      await located(hk, "192.0.2.0/24", "DE-BY");
      await located(hk, "203.0.113.0/24", "GT-AV", coban);
      const valid = await record(64501);
      await located(valid, "192.0.2.0/24", "DE-BY");
      const idle = await record(64502);
      await located(idle, "198.51.100.0/24", "HK-NKT", { active: false });
      await located(idle, "192.0.2.0/24", "DE-BY");
      const gone = await record(64503);
      await located(gone, "198.18.0.0/24", "HK-NKT");
      await admin.query(
        "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
        [gone],
      );
      // Moved onto HK-NKT between a check and its apply.
      const moved = await record(64504);
      const movedPrefix = await located(moved, "192.0.2.0/24", "DE-BY");
      // On a country a later release drops.
      const andorra = await record(64505);
      await located(andorra, "198.51.100.0/24", "AD-07", vella);
      // On that country alone, with no subdivision: only the bump's country
      // branch reaches it.
      const andorraOnly = await record(64506);
      await located(andorraOnly, "100.64.0.0/24", "AD");

      const never = new AbortController().signal;
      /** The lines a publish of the record would hold now. */
      const linesOf = async (recordId: string) =>
        buildFeedLines(await feeds.load(recordId), nobody, never);
      /**
       * What the record prints now, published as its version 1 with the input
       * revision it was built from, so the record starts with no draft.
       */
      const publish = async (recordId: string) => {
        const lines = await linesOf(recordId);
        const bytes = Buffer.from(
          lines.map((line) => `${line}\r\n`).join(""),
          "utf8",
        );
        const versionId = randomUUID();
        await files.writeFeedVersion(versionId, bytes);
        await admin.query(
          `INSERT INTO feed_versions
             (id, user_asn_id, version, state, content_sha256, byte_size, line_count, input_revision)
           SELECT $1, id, 1, 'successful', $3, $4, $5, input_revision
             FROM user_asns WHERE id = $2`,
          [
            versionId,
            recordId,
            createHash("sha256").update(bytes).digest("hex"),
            bytes.byteLength,
            lines.length,
          ],
        );
        await admin.query(
          "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
          [recordId, versionId],
        );
        return lines;
      };
      const published = new Map<string, string[]>();
      for (const id of [hk, valid, idle, moved, andorra, andorraOnly])
        published.set(id, await publish(id));
      const hkNkt = (region: string) =>
        [0, 1, 2, 3, 4, 5].map((i) => `198.18.${i}.0/24,HK,${region},,`);
      assert.deepEqual(published.get(hk), [
        "192.0.2.0/24,DE,DE-BY,,",
        ...hkNkt("HK-NKT"),
        "203.0.113.0/24,GT,GT-AV,Cobán,16001",
      ]);
      assert.deepEqual(published.get(andorraOnly), ["100.64.0.0/24,AD,,,"]);

      /** Each record's revision and input revision, as "revision/input". */
      const counters = async (): Promise<Record<string, string>> =>
        Object.fromEntries(
          (
            await admin.query<{ id: string; counters: string }>(
              `SELECT id, revision || '/' || input_revision AS counters
                 FROM user_asns WHERE user_id = $1`,
              [owner.id],
            )
          ).rows.map((row) => [row.id, row.counters]),
        );
      /** Those counters after one feed-input write on each of these records. */
      const bumped = (before: Record<string, string>, ...ids: string[]) => {
        const after = { ...before };
        for (const id of ids) {
          const [revision, input] = after[id].split("/").map(Number);
          after[id] = `${revision + 1}/${input + 1}`;
        }
        return after;
      };
      /** Whether each live record of the owner shows a draft on the Overview. */
      const drafted = async (): Promise<Record<string, boolean>> =>
        Object.fromEntries(
          (await overview.list(owner.token)).asns.map((asn) => [
            asn.id,
            asn.pending,
          ]),
        );
      const quiet = {
        [hk]: false,
        [valid]: false,
        [idle]: false,
        [moved]: false,
        [andorra]: false,
        [andorraOnly]: false,
      };
      assert.deepEqual(await drafted(), quiet);
      // What a retirement must leave alone: every code a row holds, and the
      // published versions and links.
      const kept = [
        "prefixes",
        "cities",
        "zipcodes",
        "feed_versions",
        "feed_pointers",
      ];

      await t.test("adds and renames never bump a record", async () => {
        const preview = await check();
        assert.deepEqual(
          preview.countries.renamed.map((entry) => entry.code),
          ["CI"],
        );
        assert.deepEqual(
          preview.subdivisions.added.map((entry) => entry.code),
          seedAdds,
        );
        for (const list of [
          preview.countries.retired,
          preview.countries.restored,
          preview.subdivisions.retired,
          preview.subdivisions.restored,
        ])
          assert.deepEqual(list, []);
        assert.deepEqual(preview.affected, { records: 0, owners: 0 });
        assert.equal(preview.needsConfirmation, false);
        const before = await catalog(admin);
        assert.deepEqual(synced(await apply(preview)), {
          ...counts,
          version: "4.20.1",
          countriesRenamed: 1,
          subdivisionsAdded: seedAdds.length,
        });
        assert.deepEqual(await recorded(admin), recordedNothing);
        // No feed byte moved, so no record has anything to publish.
        assert.deepEqual(await catalog(admin), before);
        assert.deepEqual(await drafted(), quiet);
      });

      // From here on 4.20.1 is the release as it really is: the seed's 80
      // non-ISO codes are not in it at any level.
      releases["4.20.1"] = isoRelease();
      let preview: CheckData | undefined;

      await t.test(
        "check lists the 80 to retire and what uses each",
        async () => {
          const before = await written(admin);
          const answer = await reply(
            api.check(apiRequest("check", operator.token, {})),
          );
          assert.equal(answer.status, 200);
          assert.equal(
            answer.body.message,
            "iso-codes 4.20.1 has changes to apply.",
          );
          preview = checkData(answer);
          assert.equal(preview.upToDate, false);
          assert.deepEqual(preview.countries, {
            added: [],
            renamed: [],
            retired: [],
            restored: [],
          });
          assert.deepEqual(preview.subdivisions.added, []);
          assert.deepEqual(preview.subdivisions.restored, []);
          const retiring = preview.subdivisions.retired.map(
            (entry) => entry.code,
          );
          assert.deepEqual(retiring, [...nonIsoSeed].sort());
          assert.deepEqual(byCountry(retiring), nonIsoByCountry);
          // Indonesia's provinces are listed one level down, and XK is listed
          // nowhere but kept: neither is retired.
          assert.ok(!retiring.some((code) => /^(ID|XK)-/.test(code)));
          const usage = (code: string) =>
            preview?.subdivisions.retired.find((entry) => entry.code === code);
          // Nine rows name HK-NKT, and a feed prints six of them: the seventh
          // on its record is not routed, nor is the one on another record, and
          // the last is routed on a deleted record.
          assert.deepEqual(usage("HK-NKT"), {
            code: "HK-NKT",
            name: "Kwai Tsing District",
            prefixes: 9,
            routed: 6,
            cities: 0,
            zipcodes: 0,
          });
          assert.deepEqual(usage("GT-AV"), {
            code: "GT-AV",
            name: "Alta Verapaz",
            prefixes: 1,
            routed: 1,
            cities: 1,
            zipcodes: 1,
          });
          // Every count is the plain count in the database, and every routed
          // count the prefixes the bump would match.
          for (const entry of preview.subdivisions.retired)
            assert.deepEqual(
              {
                prefixes: entry.prefixes,
                routed: entry.routed,
                cities: entry.cities,
                zipcodes: entry.zipcodes,
              },
              await usageOf(admin, entry.code),
              entry.code,
            );
          // The six routed HK-NKT prefixes and the GT-AV one share a record.
          assert.deepEqual(preview.affected, { records: 1, owners: 1 });
          // 80 of the 3,563 valid subdivisions, about 2%: no confirmation.
          assert.equal(preview.needsConfirmation, false);
          assert.equal(preview.digest, diffDigest(preview));
          assert.deepEqual(await written(admin), before);
        },
      );

      await t.test(
        "a location edit after the check moves the counts, not the digest",
        async () => {
          assert.ok(preview);
          await prefixes.setLocation(owner.token, moved, movedPrefix, {
            countryCode: "HK",
            subdivisionCode: "NKT",
          });
          const again = await check();
          assert.equal(again.digest, preview.digest);
          const nkt = again.subdivisions.retired.find(
            (entry) => entry.code === "HK-NKT",
          );
          assert.deepEqual([nkt?.prefixes, nkt?.routed], [10, 7]);
          // One more record, of the same owner.
          assert.deepEqual(again.affected, { records: 2, owners: 1 });
        },
      );

      await t.test(
        "apply retires them and drafts every live record that prints one",
        async () => {
          assert.ok(preview);
          // A publish of the HK record is already running.
          await jobs.enqueue(owner.token, hk, randomUUID());
          const claim = await queue.claim();
          assert.ok(claim);
          assert.equal(claim.userAsnId, hk);
          const before = await counters();
          const untouched = await catalog(admin, kept);

          // The preview from before the edit: its digest still holds, and the
          // bump takes the records as they are now, the moved one included.
          const answer = await apply(preview);
          assert.deepEqual(synced(answer), {
            ...counts,
            version: "4.20.1",
            subdivisionsRetired: 80,
            recordsBumped: 2,
          });
          assert.equal(
            answer.body.message,
            "Dictionary updated to iso-codes 4.20.1. 2 records now have a pending change.",
          );
          // The row keeps the codes of the diff and the records the bump
          // returned, each sorted.
          assert.deepEqual(await recorded(admin), {
            ...recordedNothing,
            subdivisionsRetired: preview.subdivisions.retired.map(
              (entry) => entry.code,
            ),
            bumped: [hk, moved].sort(),
          });
          assert.deepEqual(
            (await recorded(admin)).subdivisionsRetired,
            [...nonIsoSeed].sort(),
          );
          // Exactly the 80, marked at the sync row's own instant.
          assert.deepEqual(await retiredCodes(admin), [...nonIsoSeed].sort());
          const syncRow = (
            await admin.query(
              `SELECT version, countries_added, countries_renamed, subdivisions_added,
                      countries_retired, countries_restored, subdivisions_retired,
                      subdivisions_restored,
                      (SELECT count(*)::int FROM subdivisions
                        WHERE retired_at = s.synced_at) AS marked
                 FROM location_dictionary_syncs s
                ORDER BY synced_at DESC, id DESC LIMIT 1`,
            )
          ).rows[0];
          assert.deepEqual(syncRow, {
            version: "4.20.1",
            countries_added: 0,
            countries_renamed: 0,
            subdivisions_added: 0,
            countries_retired: 0,
            countries_restored: 0,
            subdivisions_retired: 80,
            subdivisions_restored: 0,
            marked: 80,
          });
          const audits = (
            await admin.query(
              `SELECT actor_user_id, metadata FROM identity_audit_events
                WHERE action = $1 ORDER BY created_at, id`,
              [dictionarySyncAuditAction],
            )
          ).rows;
          assert.equal(audits.length, 2);
          assert.deepEqual(audits[1], {
            actor_user_id: operator.id,
            metadata: { before: "4.20.1", after: "4.20.1", changed: 80 },
          });
          // The records with a routed HK-NKT prefix moved like a location
          // edit. Valid codes, a prefix no longer routed and a deleted record
          // did not.
          assert.deepEqual(await counters(), bumped(before, hk, moved));
          // Every row keeps its codes; versions and links stay as they were.
          assert.deepEqual(await catalog(admin, kept), untouched);
          assert.equal(
            await subdivisionName(admin, "HK-NKT"),
            "Kwai Tsing District",
          );

          // Generation prints a retired region empty; city and postal stay.
          const hkLines = [
            "192.0.2.0/24,DE,DE-BY,,",
            ...hkNkt(""),
            "203.0.113.0/24,GT,,Cobán,16001",
          ];
          assert.deepEqual(await linesOf(hk), hkLines);
          assert.deepEqual(await linesOf(moved), ["192.0.2.0/24,HK,,,"]);
          assert.deepEqual(await linesOf(valid), published.get(valid));
          assert.deepEqual(await linesOf(idle), published.get(idle));
          // The Inspector card's line says the same.
          const page = await overview.listWithStrips(owner.token);
          const cards = (
            page.asns.find((asn) => asn.id === hk)?.strips.runs ?? []
          ).flatMap((run) => run.details ?? []);
          assert.deepEqual(
            cards.map((card) =>
              [
                card.cidr,
                card.country,
                card.region,
                card.city,
                card.postal,
              ].join(","),
            ),
            hkLines,
          );

          // The owner sees each line leave with its region and come back
          // without it; records without a retired code show no draft.
          const draft = await drafts.get(owner.token, hk);
          assert.deepEqual(draft.removals, published.get(hk)?.slice(1));
          assert.deepEqual(draft.additions, hkLines.slice(1));
          assert.equal(draft.totalRemoved, 7);
          assert.equal(draft.totalAdded, 7);
          assert.deepEqual(await drafted(), {
            ...quiet,
            [hk]: true,
            [moved]: true,
          });

          // The publish that was running when the codes moved ends stale, and
          // the public link keeps serving version 1.
          assert.deepEqual(
            await runClaimedFeedJob(
              {
                queue,
                source: feeds,
                generator: new LegacyFeedGenerator(),
                lookup: nobody,
                files,
              },
              claim,
            ),
            { state: "failed", failureCode: "stale" },
          );
          assert.deepEqual(await catalog(admin, kept), untouched);
        },
      );

      await t.test(
        "checking again is up to date and writes nothing",
        async () => {
          const before = await written(admin);
          const again = await check();
          assert.equal(again.upToDate, true);
          assert.deepEqual(again.subdivisions, {
            added: [],
            retired: [],
            restored: [],
          });
          assert.deepEqual(await written(admin), before);
        },
      );

      // 4.21.0 drops Andorra from ISO 3166-1, and every subdivision with it.
      releases["4.21.0"] = releaseWithout(isoRelease(), "AD");
      upstream.set(serve(["v4.21.0", "v4.20.1"], releases));

      await t.test(
        "a set to retire that moved since the check is stale",
        async () => {
          const stale = await check();
          assert.equal(stale.version, "4.21.0");
          // A country counts every row in it, whatever its subdivision, and
          // the one without a subdivision too.
          assert.deepEqual(stale.countries.retired, [
            {
              code: "AD",
              name: "Andorra",
              prefixes: 2,
              routed: 2,
              cities: 1,
              zipcodes: 1,
            },
          ]);
          assert.deepEqual(
            stale.subdivisions.retired.map((entry) => entry.code),
            andorraCodes,
          );
          for (const entry of [
            ...stale.countries.retired,
            ...stale.subdivisions.retired,
          ])
            assert.deepEqual(
              {
                prefixes: entry.prefixes,
                routed: entry.routed,
                cities: entry.cities,
                zipcodes: entry.zipcodes,
              },
              await usageOf(admin, entry.code),
              entry.code,
            );
          // Two records of one owner print Andorra; retiring a country or
          // region asks for the operator's confirmation.
          assert.deepEqual(stale.affected, { records: 2, owners: 1 });
          assert.equal(stale.needsConfirmation, true);
          // Another writer retires one of them first.
          await admin.query(
            "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'AD' AND code = '02'",
          );
          try {
            const before = await written(admin);
            const answer = await apply(stale);
            assert.equal(answer.status, 409);
            assert.deepEqual(answer.body, {
              code: "stale_preview",
              message: dictionaryStaleMessage,
            });
            assert.deepEqual(await written(admin), before);
          } finally {
            await admin.query(
              "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'AD' AND code = '02'",
            );
          }
        },
      );

      await t.test(
        "a retired country prints its whole location empty",
        async () => {
          const before = await counters();
          const preview = await check();
          assert.equal(preview.needsConfirmation, true);
          const nothing = await written(admin);
          // A tab opened before the counts existed: refused before any
          // download, and nothing changes.
          upstream.requests.length = 0;
          const old = await apply(preview, {
            version: preview.version,
            digest: preview.digest,
          });
          assert.equal(old.status, 400);
          assert.deepEqual(old.body, {
            code: "invalid_request",
            message: dictionaryInvalidRequestMessage,
          });
          assert.equal(upstream.requests.length, 0);
          // A page that dropped a group sends counts the diff does not have.
          const wrong = await apply(preview, {
            ...applyBody(preview),
            counts: {
              ...countsOf(preview),
              subdivisionsRetired: preview.subdivisions.retired.length - 1,
            },
          });
          assert.equal(wrong.status, 409);
          assert.deepEqual(wrong.body, {
            code: "stale_preview",
            message: dictionaryStaleMessage,
          });
          // Without the confirmation the check asked for: refused.
          const unconfirmed = await apply(preview, {
            version: preview.version,
            digest: preview.digest,
            counts: countsOf(preview),
          });
          assert.equal(unconfirmed.status, 400);
          assert.deepEqual(unconfirmed.body, {
            code: "invalid_request",
            message: dictionaryInvalidRequestMessage,
          });
          assert.deepEqual(await written(admin), nothing);
          assert.deepEqual(await counters(), before);

          // With it, the same preview applies.
          const answer = await apply(preview);
          assert.deepEqual(synced(answer), {
            ...counts,
            version: "4.21.0",
            countriesRetired: 1,
            subdivisionsRetired: andorraCodes.length,
            recordsBumped: 2,
          });
          assert.equal(
            answer.body.message,
            "Dictionary updated to iso-codes 4.21.0. 2 records now have a pending change.",
          );
          assert.deepEqual(await recorded(admin), {
            ...recordedNothing,
            countriesRetired: ["AD"],
            subdivisionsRetired: andorraCodes,
            bumped: [andorra, andorraOnly].sort(),
          });
          assert.deepEqual(
            await retiredCodes(admin),
            [...nonIsoSeed, "AD", ...andorraCodes].sort(),
          );
          assert.equal(await countryName(admin, "AD"), "Andorra");
          // A prefix on the country alone moves its record too.
          assert.deepEqual(
            await counters(),
            bumped(before, andorra, andorraOnly),
          );
          // Nothing of the location prints, not even the owner's city and
          // zipcode (review finding A4): RFC 8805's "do not geolocate".
          const line = "198.51.100.0/24,,,,";
          assert.deepEqual(await linesOf(andorra), [line]);
          const draft = await drafts.get(owner.token, andorra);
          assert.deepEqual(draft.removals, published.get(andorra));
          assert.deepEqual(draft.additions, [line]);
          const bare = "100.64.0.0/24,,,,";
          assert.deepEqual(await linesOf(andorraOnly), [bare]);
          const bareDraft = await drafts.get(owner.token, andorraOnly);
          assert.deepEqual(bareDraft.removals, published.get(andorraOnly));
          assert.deepEqual(bareDraft.additions, [bare]);
          assert.equal((await drafted())[andorraOnly], true);
        },
      );

      // 4.22.0 lists Andorra again, and HK-NKT under a name of ISO's own.
      const restoring = isoRelease();
      restoring.subdivisions.push({
        code: "HK-NKT",
        name: "Kwai Tsing",
        type: "District",
      });
      releases["4.22.0"] = restoring;
      upstream.set(serve(["v4.22.0", "v4.21.0", "v4.20.1"], releases));

      await t.test(
        "a code a later release lists again is restored",
        async () => {
          const before = await counters();
          const back = await check();
          assert.equal(back.version, "4.22.0");
          assert.deepEqual(back.countries, {
            added: [],
            renamed: [],
            retired: [],
            restored: [{ code: "AD", name: "Andorra" }],
          });
          // Back under the dictionary's own name: a sync renames no subdivision.
          assert.deepEqual(back.subdivisions.added, []);
          assert.deepEqual(back.subdivisions.retired, []);
          assert.deepEqual(
            back.subdivisions.restored.map((entry) => entry.code),
            [...andorraCodes, "HK-NKT"],
          );
          // ISO's own name rides along to be shown; Andorra's subdivisions
          // have the dictionary's names in the release, so they carry none.
          const seedName = (code: string) =>
            locations.subdivisions[seedSubdivisionCodes.indexOf(code)].name;
          assert.deepEqual(back.subdivisions.restored, [
            ...andorraCodes.map((code) => ({ code, name: seedName(code) })),
            {
              code: "HK-NKT",
              name: "Kwai Tsing District",
              isoName: "Kwai Tsing",
            },
          ]);
          // Every record that prints a restored code: HK-NKT's two and
          // Andorra's two, all of one owner. Nothing is retired.
          assert.deepEqual(back.affected, { records: 4, owners: 1 });
          assert.equal(back.needsConfirmation, false);
          assert.deepEqual(synced(await apply(back)), {
            ...counts,
            version: "4.22.0",
            countriesRestored: 1,
            subdivisionsRestored: andorraCodes.length + 1,
            recordsBumped: 4,
          });
          assert.deepEqual(await recorded(admin), {
            ...recordedNothing,
            countriesRestored: ["AD"],
            subdivisionsRestored: [...andorraCodes, "HK-NKT"],
            bumped: [hk, moved, andorra, andorraOnly].sort(),
          });
          assert.deepEqual(
            await retiredCodes(admin),
            nonIsoSeed.filter((code) => code !== "HK-NKT").sort(),
          );
          assert.equal(
            await subdivisionName(admin, "HK-NKT"),
            "Kwai Tsing District",
          );
          // Every live record that prints a restored code moved; the rest did not.
          assert.deepEqual(
            await counters(),
            bumped(before, hk, moved, andorra, andorraOnly),
          );
          // The restored codes print again.
          assert.deepEqual(await linesOf(andorra), published.get(andorra));
          assert.deepEqual(await linesOf(moved), ["192.0.2.0/24,HK,HK-NKT,,"]);
          // The country alone prints again as it was published, so its draft
          // has nothing left to change.
          assert.deepEqual(
            await linesOf(andorraOnly),
            published.get(andorraOnly),
          );
          const bareDraft = await drafts.get(owner.token, andorraOnly);
          assert.deepEqual(bareDraft.removals, []);
          assert.deepEqual(bareDraft.additions, []);
          // HK's draft is down to the one code that stays retired.
          const draft = await drafts.get(owner.token, hk);
          assert.deepEqual(draft.removals, [
            "203.0.113.0/24,GT,GT-AV,Cobán,16001",
          ]);
          assert.deepEqual(draft.additions, ["203.0.113.0/24,GT,,Cobán,16001"]);
        },
      );

      // The races. An apply and every prefix write share the dictionary lock
      // (`dictionary-lock.ts`): whichever holds it first, the other waits, so
      // no save slips between an apply's bump and its commit.
      const locationApi = prefixHandlers(() => ({ prefixes, origin }));
      /** The owner's location save, through its route. */
      const save = (recordId: string, prefixId: string, body: unknown) =>
        reply(
          locationApi.setLocation(
            new Request(
              `${origin}/api/manage/asns/${recordId}/prefixes/${prefixId}/location`,
              {
                method: "PUT",
                headers: {
                  origin,
                  "content-type": "application/json",
                  cookie: `geofeed_pg_session=${owner.token}`,
                },
                body: JSON.stringify(body),
              },
            ),
            recordId,
            prefixId,
          ),
        );
      // Calls a race leaves running, and whether each has finished yet.
      const inFlight: Promise<unknown>[] = [];
      const running = <T>(promise: Promise<T>) => {
        const call = { settled: false, promise };
        inFlight.push(
          promise.then(
            () => (call.settled = true),
            () => (call.settled = true),
          ),
        );
        return call;
      };
      /** After a race, passed or failed: nothing held, nothing left running. */
      const settle = async () => {
        for (const holder of [rowHolder, tableHolder])
          await holder.query("ROLLBACK");
        await Promise.all(inFlight.splice(0));
      };
      const pidOf = async (client: PoolClient) =>
        (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0].pid;
      /**
       * The backend `call` runs on, once it waits on a lock that the backend
       * `holder` holds, of `locktype` when given. A call that finishes first
       * never waited, and fails the race.
       */
      const queuedBehind = async (
        holder: number,
        call: { settled: boolean },
        locktype?: "advisory" | "relation",
      ): Promise<number> => {
        for (let attempt = 0; attempt < 500; attempt += 1) {
          assert.ok(!call.settled, "the call finished instead of waiting");
          const pid = (
            await admin.query<{ pid: number }>(
              `SELECT pid FROM pg_locks
                WHERE NOT granted AND ($2::text IS NULL OR locktype = $2)
                  AND $1 = ANY(pg_blocking_pids(pid))`,
              [holder, locktype ?? null],
            )
          ).rows[0]?.pid;
          if (pid !== undefined) return pid;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail("the call never waited");
      };
      const codesOf = async (prefixId: string) =>
        (
          await admin.query(
            "SELECT country_code, subdivision_code FROM prefixes WHERE id = $1",
            [prefixId],
          )
        ).rows[0];
      const tags = (...versions: string[]) =>
        serve(
          [...versions, "4.22.0", "4.21.0", "4.20.1"].map((v) => `v${v}`),
          releases,
        );

      // Each race needs an apply that retires HK-NKT: 4.23.0 drops it again,
      // 4.24.0 lists it again and 4.25.0 drops it once more.
      releases["4.23.0"] = isoRelease();
      releases["4.24.0"] = restoring;
      releases["4.25.0"] = isoRelease();
      // Moved onto HK-NKT by a save the apply has to wait for. Published, so
      // it starts with nothing to publish.
      const racing = await record(64507);
      const racingPrefix = await located(racing, "192.0.2.0/24", "DE-BY");
      await publish(racing);

      await t.test(
        "an apply waits for a save in flight and bumps its record too",
        async () => {
          try {
            upstream.set(tags("4.23.0"));
            const preview = await check();
            assert.deepEqual(
              preview.subdivisions.retired.map((entry) => entry.code),
              ["HK-NKT"],
            );
            // As the check sees it: HK-NKT's two records. The save below adds
            // a third before the apply runs, and the apply bumps all three.
            assert.deepEqual(preview.affected, { records: 2, owners: 1 });
            const before = await counters();

            // The save takes its share of the lock and is held up on the
            // prefix row; the apply that starts then waits on that share.
            await rowHolder.query("BEGIN");
            await rowHolder.query(
              "SELECT 1 FROM prefixes WHERE id = $1 FOR UPDATE",
              [racingPrefix],
            );
            // The dictionary tables as well, so the apply can be held after
            // it has the lock and before its bump.
            await tableHolder.query("BEGIN");
            await tableHolder.query(
              "LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE",
            );
            const saving = running(
              save(racing, racingPrefix, {
                countryCode: "HK",
                subdivisionCode: "NKT",
              }),
            );
            const saver = await queuedBehind(await pidOf(rowHolder), saving);
            const applying = running(apply(preview));
            await queuedBehind(saver, applying, "advisory");

            // The save commits first, onto a code still valid.
            await rowHolder.query("COMMIT");
            assert.equal((await saving.promise).status, 200);
            // The apply holds the lock now and waits for the tables. A
            // publish built in this instant prints HK-NKT and completes.
            await queuedBehind(await pidOf(tableHolder), applying, "relation");
            await jobs.enqueue(owner.token, racing, randomUUID());
            const claim = await queue.claim();
            assert.ok(claim);
            assert.equal(claim.userAsnId, racing);
            const publication = await runClaimedFeedJob(
              {
                queue,
                source: feeds,
                generator: new LegacyFeedGenerator(),
                lookup: nobody,
                files,
              },
              claim,
            );
            assert.equal(publication.state, "succeeded");
            await tableHolder.query("COMMIT");
            assert.deepEqual(synced(await applying.promise), {
              ...counts,
              version: "4.23.0",
              subdivisionsRetired: 1,
              recordsBumped: 3,
            });
            assert.deepEqual(
              (await recorded(admin)).bumped,
              [racing, hk, moved].sort(),
            );

            // The save's bump and the apply's: both counters +2.
            assert.deepEqual(
              await counters(),
              bumped(bumped(before, racing), racing, hk, moved),
            );
            // The served feed still has HK-NKT, and the draft says it goes.
            const line = "192.0.2.0/24,HK,,,";
            assert.deepEqual(await linesOf(racing), [line]);
            const draft = await drafts.get(owner.token, racing);
            assert.deepEqual(draft.removals, ["192.0.2.0/24,HK,HK-NKT,,"]);
            assert.deepEqual(draft.additions, [line]);
            assert.equal((await drafted())[racing], true);
          } finally {
            await settle();
          }
        },
      );

      await t.test(
        "a save waits for an apply in flight and is refused",
        async () => {
          try {
            // 4.24.0 lists HK-NKT again, and 4.25.0 drops it once more.
            upstream.set(tags("4.24.0", "4.23.0"));
            assert.deepEqual(synced(await apply(await check())), {
              ...counts,
              version: "4.24.0",
              subdivisionsRestored: 1,
              recordsBumped: 3,
            });
            upstream.set(tags("4.25.0", "4.24.0", "4.23.0"));
            const waiting = await record(64508);
            const waitingPrefix = await located(
              waiting,
              "192.0.2.0/24",
              "DE-BY",
            );
            const preview = await check();
            assert.deepEqual(
              preview.subdivisions.retired.map((entry) => entry.code),
              ["HK-NKT"],
            );
            const before = await counters();

            // The apply takes the lock and is held up before its table lock;
            // the save that starts then waits on the apply's lock.
            await tableHolder.query("BEGIN");
            await tableHolder.query(
              "LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE",
            );
            const applying = running(apply(preview));
            const applier = await queuedBehind(
              await pidOf(tableHolder),
              applying,
              "relation",
            );
            const saving = running(
              save(waiting, waitingPrefix, {
                countryCode: "HK",
                subdivisionCode: "NKT",
              }),
            );
            await queuedBehind(applier, saving, "advisory");

            await tableHolder.query("COMMIT");
            assert.deepEqual(synced(await applying.promise), {
              ...counts,
              version: "4.25.0",
              subdivisionsRetired: 1,
              recordsBumped: 3,
            });
            // The save reads HK-NKT retired, a code the prefix does not
            // store: refused, and nothing moves.
            const refused = await saving.promise;
            assert.equal(refused.status, 400);
            assert.deepEqual(refused.body, {
              code: "invalid_request",
              reason: "retired_code",
              message: locationRetiredMessage,
            });
            assert.deepEqual(await codesOf(waitingPrefix), {
              country_code: "DE",
              subdivision_code: "BY",
            });
            assert.deepEqual(
              await counters(),
              bumped(before, hk, moved, racing),
            );
          } finally {
            await settle();
          }
        },
      );
    } finally {
      for (const holder of [rowHolder, tableHolder]) {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
      await upstream.close();
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------------------
// The lock and the digest: a writer that holds the dictionary, and two admins
// applying one preview at once.
// ---------------------------------------------------------------------------

test(
  "PostgreSQL dictionary apply under the writers' lock",
  { timeout: 120_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const other = await root.connect();
    const upstream = await startUpstream();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      name = await testSchema(admin, "dictionary_race");
      await other.query(`SET search_path TO ${quoteSchema(name)}`);
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));
      await seedLocations(admin);
      const store = new PostgresIdentityStore(pool);
      const source = new IsoCodesReleaseSource({
        url: upstream.url,
        timeoutMs: 5_000,
        maxRetry: 2,
      });
      const dictionary = new PostgresDictionary(store, () => source);
      const api = dictionaryHandlers(() => ({ dictionary, origin }));
      const handler = serve(["v4.20.1"], { "4.20.1": seedRelease() });
      let gate: Promise<void> | null = null;
      upstream.set(async (path) => {
        if (gate && path.includes("/-/raw/")) await gate;
        return handler(path);
      });
      const adminA = await account(admin, store, "platform_admin");
      const adminB = await account(admin, store, "platform_admin");
      const check = async (token: string) =>
        checkData(await reply(api.check(apiRequest("check", token, {}))));
      const apply = (token: string, preview: CheckData) =>
        reply(api.apply(apiRequest("apply", token, applyBody(preview))));
      const until = async (ready: () => Promise<boolean> | boolean) => {
        const deadline = Date.now() + 10_000;
        while (!(await ready())) {
          assert.ok(Date.now() < deadline, "timed out waiting");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };

      await t.test("the diff is recomputed under the lock", async () => {
        const preview = await check(adminA.token);
        // Another writer holds the dictionary and renames CI meanwhile.
        await other.query("BEGIN");
        await other.query(
          "LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE",
        );
        await other.query(
          "UPDATE countries SET name = 'Ivory Coast (held)' WHERE code = 'CI'",
        );
        const pending = apply(adminA.token, preview);
        await until(
          async () =>
            (
              await admin.query(
                `SELECT count(*)::int AS n FROM pg_locks l
                   JOIN pg_class c ON c.oid = l.relation
                  WHERE NOT l.granted AND c.relname = 'countries'
                    AND c.relnamespace = $1::regnamespace`,
                [name],
              )
            ).rows[0].n > 0,
        );
        await other.query("COMMIT");
        const answer = await pending;
        assert.equal(answer.status, 409);
        assert.equal(answer.body.code, "stale_preview");
        assert.equal(await subdivisionName(admin, "SG-01"), null);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM location_dictionary_syncs",
            )
          ).rows[0].n,
          0,
        );
        await admin.query(
          "UPDATE countries SET name = 'Ivory Coast' WHERE code = 'CI'",
        );
      });

      await t.test("two admins race one preview: one writes it", async () => {
        const previewA = await check(adminA.token);
        const previewB = await check(adminB.token);
        assert.equal(previewA.digest, previewB.digest);
        // Both downloads finish before either apply reaches the database.
        let release!: () => void;
        gate = new Promise<void>((resolve) => (release = resolve));
        const raw = () =>
          upstream.paths().filter((path) => path.includes("/-/raw/")).length;
        const already = raw();
        const both = Promise.all([
          apply(adminA.token, previewA),
          apply(adminB.token, previewB),
        ]);
        await until(() => raw() === already + 4);
        release();
        gate = null;
        const answers = await both;
        assert.deepEqual(
          answers.map((answer) => answer.status).sort(),
          [200, 409],
        );
        const refused = answers.find((answer) => answer.status === 409);
        assert.equal(refused?.body.code, "stale_preview");
        const syncs = (
          await admin.query("SELECT version FROM location_dictionary_syncs")
        ).rows;
        assert.deepEqual(syncs, [{ version: "4.20.1" }]);
        const audits = (
          await admin.query(
            "SELECT count(*)::int AS n FROM identity_audit_events WHERE action = $1",
            [dictionarySyncAuditAction],
          )
        ).rows[0].n;
        assert.equal(audits, 1);
        assert.equal(
          await subdivisionName(admin, "SG-01"),
          "Central Singapore",
        );
        assert.equal(await countryName(admin, "CI"), "Côte d'Ivoire");
      });
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
      await upstream.close();
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);

test(
  "syncing an unseeded dictionary and re-seeding after sync are both refused",
  { timeout: 60_000 },
  async () => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const upstream = await startUpstream();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      name = await testSchema(admin, "dictionary_unseeded");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const source = new IsoCodesReleaseSource({
        url: upstream.url,
        timeoutMs: 1_000,
        maxRetry: 2,
      });
      const dictionary = new PostgresDictionary(store, () => source);
      const api = dictionaryHandlers(() => ({ dictionary, origin }));
      upstream.set(serve(["v4.20.1"], { "4.20.1": seedRelease() }));

      const operator = await account(admin, store, "platform_admin");
      const member = await account(admin, store, "user");

      // Authority still precedes the seeded-dictionary check.
      const before = await written(admin);
      const nonAdminCheck = await reply(
        api.check(apiRequest("check", member.token, {})),
      );
      assert.equal(nonAdminCheck.status, 403);
      assert.equal(upstream.requests.length, 0);

      // An unseeded database refuses both check and apply with 409 not_seeded
      // before hitting upstream, writing nothing.
      for (const [path, body] of [
        ["check", {}],
        ["apply", madeUp()],
      ] as const) {
        const answer = await reply(
          api[path](apiRequest(path, operator.token, body)),
        );
        assert.equal(answer.status, 409, path);
        assert.deepEqual(answer.body, {
          code: "not_seeded",
          message: dictionaryNotSeededMessage,
        });
      }
      assert.equal(upstream.requests.length, 0);
      assert.deepEqual(await written(admin), before);

      // Partial seed (countries only, no subdivisions) is still rejected before download.
      await admin.query("INSERT INTO countries (code, name) VALUES ('HK', 'Hong Kong')");
      const partial = await reply(
        api.check(apiRequest("check", operator.token, {})),
      );
      assert.equal(partial.status, 409);
      assert.equal(partial.body.code, "not_seeded");
      assert.equal(upstream.requests.length, 0);
      await admin.query("DELETE FROM countries");

      // Once seeded and synced to 4.20.1 (retiring the 80 non-ISO seed codes),
      // running seedLocations again is refused and cannot re-insert retired codes.
      await seedLocations(admin);
      upstream.set(serve(["v4.20.1"], { "4.20.1": isoRelease() }));
      const preview = checkData(
        await reply(api.check(apiRequest("check", operator.token, {}))),
      );
      assert.equal(preview.subdivisions.retired.length, nonIsoSeed.length);
      const applied = await reply(
        api.apply(apiRequest("apply", operator.token, applyBody(preview))),
      );
      assert.equal(applied.status, 200);
      const beforeReseed = await written(admin);
      const retiredBefore = await retiredCodes(admin);
      assert.ok(retiredBefore.includes("HK-NKT"));

      await assert.rejects(
        seedLocations(admin),
        (error: unknown) =>
          error instanceof DictionaryAlreadySyncedError &&
          error.version === "4.20.1",
      );
      assert.deepEqual(await written(admin), beforeReseed);
      assert.deepEqual(await retiredCodes(admin), retiredBefore);
    } finally {
      await upstream.close();
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);

// ---------------------------------------------------------------------------
// The real latest release, on demand.
// ---------------------------------------------------------------------------

test(
  "live: the latest iso-codes release against the full seed",
  {
    timeout: 300_000,
    skip:
      process.env.ISO_CODES_LIVE === "1"
        ? false
        : "set ISO_CODES_LIVE=1 to download the real release",
  },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      name = await testSchema(admin, "dictionary_live");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));
      await seedLocations(admin);
      const store = new PostgresIdentityStore(pool);
      const source = new IsoCodesReleaseSource(readIsoCodesConfig());
      const dictionary = new PostgresDictionary(store, () => source);
      const api = dictionaryHandlers(() => ({ dictionary, origin }));
      const operator = await account(admin, store, "platform_admin");

      const answer = await reply(
        api.check(apiRequest("check", operator.token, {})),
      );
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const check = checkData(answer);
      t.diagnostic(
        `iso-codes ${check.version}: ${check.countries.added.length} countries to add, ${check.countries.renamed.length} to rename, ${check.countries.retired.length} to retire, ${check.countries.restored.length} to restore; ${check.subdivisions.added.length} subdivisions to add, ${check.subdivisions.retired.length} to retire, ${check.subdivisions.restored.length} to restore`,
      );
      assert.ok(compareVersions(check.version, "4.20.1") >= 0);
      assert.ok(
        check.countries.renamed.some(
          (entry) =>
            entry.code === "CI" &&
            entry.from === "Ivory Coast" &&
            entry.to === "Côte d'Ivoire",
        ),
      );
      const added = new Set(
        check.subdivisions.added.map((entry) => entry.code),
      );
      assert.ok(added.has("SG-01"));
      assert.ok([...added].some((code) => code.startsWith("TW-")));
      assert.ok(!added.has("DE-BY"));
      // Only top-level codes are ever added.
      const release = await source.release(
        check.version,
        AbortSignal.timeout(60_000),
      );
      const topLevel = new Set(
        release.subdivisions
          .filter((entry) => entry.parent === null)
          .map((entry) => entry.code),
      );
      for (const code of added) assert.ok(topLevel.has(code), code);
      // Retired: exactly the seed codes no level of the release lists, XK
      // aside. A code listed only one level down stays valid.
      const parents = new Map(
        release.subdivisions.map((entry) => [entry.code, entry.parent]),
      );
      const isoCountries = new Set(
        release.countries.map((country) => country.code),
      );
      const countriesGone = locations.countries
        .map((country) => country.alpha2)
        .filter((code) => code !== keptCountryCode && !isoCountries.has(code))
        .sort();
      const unlisted = seedSubdivisionCodes
        .filter(
          (code) =>
            !code.startsWith(`${keptCountryCode}-`) && !parents.has(code),
        )
        .sort();
      const lowerLevel = seedSubdivisionCodes.filter(
        (code) => (parents.get(code) ?? null) !== null,
      );
      const retiring = check.subdivisions.retired.map((entry) => entry.code);
      assert.deepEqual(
        check.countries.retired.map((entry) => entry.code),
        countriesGone,
      );
      assert.deepEqual(retiring, unlisted);
      assert.ok(!retiring.some((code) => lowerLevel.includes(code)));
      assert.deepEqual(check.countries.restored, []);
      assert.deepEqual(check.subdivisions.restored, []);
      // Nothing in a fresh schema uses any of them.
      for (const entry of [
        ...check.countries.retired,
        ...check.subdivisions.retired,
      ])
        assert.deepEqual(
          [entry.prefixes, entry.cities, entry.zipcodes],
          [0, 0, 0],
          entry.code,
        );
      if (check.version === "4.20.1") {
        // As the brief counted it on 2026-11-18: the 80, and 149 codes of
        // eight countries one level down.
        assert.deepEqual(countriesGone, []);
        assert.deepEqual(retiring, [...nonIsoSeed].sort());
        assert.deepEqual(byCountry(retiring), nonIsoByCountry);
        assert.equal(lowerLevel.length, 149);
        assert.deepEqual(Object.keys(byCountry(lowerLevel)).sort(), [
          "CV",
          "DO",
          "GQ",
          "GW",
          "ID",
          "IQ",
          "KN",
          "MH",
        ]);
      }
      const indonesia = async () =>
        (
          await admin.query(
            "SELECT code, name FROM subdivisions WHERE country_code = 'ID' ORDER BY code",
          )
        ).rows as Array<{ code: string; name: string }>;
      const provinces = await indonesia();

      // The page's body: the counts it showed, and the confirmation when the
      // release asks for one.
      const applied = await reply(
        api.apply(apiRequest("apply", operator.token, applyBody(check))),
      );
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      assert.equal(await subdivisionName(admin, "SG-01"), "Central Singapore");
      assert.equal(await countryName(admin, "CI"), "Côte d'Ivoire");
      assert.equal(await subdivisionName(admin, "DE-BY"), "Bavaria");
      assert.equal(await countryName(admin, "XK"), "Kosovo");
      assert.deepEqual(
        await retiredCodes(admin),
        [...countriesGone, ...unlisted].sort(),
      );
      // Indonesia's provinces stay as they were; only its top-level units join.
      const after = await indonesia();
      for (const province of provinces)
        assert.deepEqual(
          after.find((entry) => entry.code === province.code),
          province,
        );
      for (const entry of after.filter(
        (row) => !provinces.some((province) => province.code === row.code),
      ))
        assert.ok(topLevel.has(`ID-${entry.code}`), entry.code);

      const again = await reply(
        api.check(apiRequest("check", operator.token, {})),
      );
      assert.equal(again.status, 200);
      assert.equal(checkData(again).upToDate, true);
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
