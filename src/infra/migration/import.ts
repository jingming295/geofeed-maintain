// The import replays a read-only legacy copy into PostgreSQL once, idempotently,
// and without overwriting anything (FR21/FR23, AD-17).
//
// One transaction per legacy account: the account, its ASN records, the private
// dictionary copies its annotations reference and the prefixes themselves either
// all land or none of them do, and one account's failure cannot take another's
// rows with it. Every created entity also gets one `legacy_id_map` row, written
// from the id the insert returned, so the second run finds its own work. The one
// merge: legacy cities or zipcodes identical ignoring case land on one row of the
// account (its unique index), so their map rows share a target whose id may come
// from the follow-up SELECT instead of the insert. And an
// account the first run imported is *reconciled*, not skipped: records, prefixes
// and published files that appeared since are added, a target row that already
// matches is adopted by writing its map row, and a row that differs is reported
// as a difference with its legacy id and left exactly as it is.
//
// Everything the preflight calls a conflict is skipped and reported with the same
// legacy id, never merged, renamed, repaired or enriched: a silent fix would make
// the second run disagree with the first.

import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../db/client";
import { readPostgresConfig } from "../db/config";
import { dictionaryLockShared } from "../db/dictionary-lock";
import { resolveLocation, type LocationShape } from "../db/locations";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import {
  parseCityInput,
  parseCountryCode,
  parseSubdivisionCode,
  parseZipcodeInput,
} from "../../modules/catalog/domain/location";
import { cidrKey, parseCidr } from "../../modules/catalog/domain/prefix";
import { normalizeEmail } from "../../modules/identity/application/password";
import {
  legacyAnnotation,
  sameAnnotation,
  targetAnnotation,
} from "./annotations";
import {
  legacyDatabasePath,
  LegacyDatabaseError,
  readLegacyDatabase,
  type LegacyAsn,
  type LegacyCity,
  type LegacyCountry,
  type LegacyPrefix,
  type LegacySnapshot,
  type LegacySubdivision,
  type LegacyUser,
  type LegacyZipcode,
} from "./legacy-sqlite";
import {
  buildPreflightReport,
  classifyCredential,
  legacyAsNumber,
  type FindingKind,
} from "./preflight";
import { legacyFeedImporter, type FeedImporter } from "./feeds";

/**
 * The AS numbers an owner has permanently retired by hard-deleting the last
 * record of them. A tombstone is the stronger terminal state: an import must
 * never recreate a record or an alias for such a number, even from a frozen copy
 * that still holds one. Read from the caller's transaction, so a delete that
 * commits while the run is in progress is respected by the accounts that follow.
 */
export async function retiredNumbers(
  client: Pool | PoolClient,
): Promise<Set<number>> {
  const rows = (
    await client.query<{ as_number: string }>(
      "SELECT as_number::text AS as_number FROM retired_as_numbers",
    )
  ).rows;
  return new Set(rows.map((row) => Number(row.as_number)));
}

/** Bumped only when the report shape changes; a rerun on one copy never does. */
export const importSchemaVersion = 4;

/** The legacy tables `legacy_id_map` can name, in report order. */
export const legacyTables = [
  "Users",
  "ASNs",
  "Prefixes",
  "Cities",
  "Zipcodes",
  "Feeds",
] as const;

export type LegacyTable = (typeof legacyTables)[number];

/**
 * Why a legacy row was not imported. `exists` and `conflict` are about the
 * target, `credential`, `orphan` and `invalid` mirror the preflight's findings,
 * `missing` is a published feed whose file is not in the copy, and `failed` means
 * that account's transaction (or that one feed) was rolled back.
 */
export const importSkipReasons = [
  "exists",
  "conflict",
  "credential",
  "orphan",
  "invalid",
  "missing",
  "failed",
  // The target has retired this number: an owner hard-deleted its last record, so
  // the copy's row (and any alias or feed under it) is deliberately not brought
  // back. It is not a conflict — nothing is wrong with the row — and it is not
  // `counts.retired`, which counts the rows the *copy* retired.
  "retired",
] as const;

export type ImportSkipReason = (typeof importSkipReasons)[number];

export type ImportSkip = {
  table: LegacyTable;
  /** The legacy id, as the copy stores it — a feed's is its legacy `ASNs.id`. */
  id: string;
  reason: ImportSkipReason;
};

/**
 * What a reconciliation found that it deliberately did not repair. `annotation`
 * is a prefix both sides hold with a different location, `missing_feed` is an
 * aliased record whose file is gone while the target still serves a version, and
 * `conflict` is a row that disagrees about identity (a mapped row that vanished,
 * a number whose alias names another record, an account whose status changed).
 * None of them is written over; the target row stays exactly as it is.
 */
export const importDifferenceKinds = [
  "annotation",
  "missing_feed",
  "conflict",
] as const;

export type ImportDifferenceKind = (typeof importDifferenceKinds)[number];

export type ImportDifference = {
  table: LegacyTable;
  /** The legacy id, as the copy stores it. */
  id: string;
  kind: ImportDifferenceKind;
};

export type EntityCounts = {
  users: number;
  asns: number;
  prefixes: number;
  cities: number;
  zipcodes: number;
  /** Published feed versions imported from the copy's files. */
  feeds: number;
};

export const importRunStates = ["running", "succeeded", "failed"] as const;
export type ImportRunState = (typeof importRunStates)[number];

export type ImportReport = {
  schemaVersion: number;
  source: { path: string; sha256: string; sidecars: string[] };
  /** The `migration_runs` row this report describes. */
  runId: string;
  /**
   * `succeeded` when the run finished without a failed account, `failed` when at
   * least one account's transaction was rolled back or the run could not finish.
   * The report always names what did or did not land.
   */
  state: Exclude<ImportRunState, "running">;
  counts: {
    /** Rows this run inserted. A rerun leaves every one of these at zero. */
    created: EntityCounts;
    /** Rows an earlier run created, found through their `legacy_id_map` row. */
    existing: EntityCounts;
    /**
     * Rows a reconciliation found in the target without a map row and linked
     * instead of duplicating: one record matched by `(owner, number)`, one prefix
     * matched by canonical CIDR. Adopting writes the map row only.
     */
    adopted: { asns: number; prefixes: number };
    /**
     * Legacy rows deliberately not imported because the copy retired them
     * (soft-deleted or inactive). They are counted, not reported as conflicts:
     * the preflight calls them retired too.
     */
    retired: { asns: number; prefixes: number };
    /**
     * The legacy published files, counted separately because a file that was not
     * published still leaves a fixed alias behind: `aliases` is one per newly
     * aliased number, `missing` and `invalid` are the files this run could not
     * turn into a version, `unchanged` are the aliased numbers whose file is
     * already the pointed version, and `republished` are the changed files that
     * became a new version of the record the alias already named.
     * `created.feeds` is the versions themselves.
     */
    feeds: {
      aliases: number;
      missing: number;
      invalid: number;
      unchanged: number;
      republished: number;
    };
    skipped: number;
  };
  skipped: ImportSkip[];
  /** Everything a reconciliation found and left untouched, sorted. */
  differences: ImportDifference[];
};

/** Safe to print: authored wording, never a driver message, SQL or a value. */
export class MigrationImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationImportError";
  }
}

const noCounts = (): EntityCounts => ({
  users: 0,
  asns: 0,
  prefixes: 0,
  cities: 0,
  zipcodes: 0,
  feeds: 0,
});

const noFeedCounts = (): ImportReport["counts"]["feeds"] => ({
  aliases: 0,
  missing: 0,
  invalid: 0,
  unchanged: 0,
  republished: 0,
});

// ---------------------------------------------------------------------------
// What the copy says: which legacy rows may be imported at all
// ---------------------------------------------------------------------------

export type ImportDecision =
  | { kind: "import" }
  | { kind: "retired" }
  | { kind: "skip"; reason: ImportSkipReason };

const importable: ImportDecision = { kind: "import" };

/** The preflight kind that stops a row, and the reason the report gives it. */
const skipFor: Record<FindingKind, ImportSkipReason> = {
  duplicateEmail: "conflict",
  duplicateAsNumber: "conflict",
  badAsNumber: "invalid",
  badPrefix: "invalid",
  orphanPrefix: "orphan",
  unknownCredential: "credential",
  suspiciousAnnotation: "invalid",
};

export type LegacyIndex = {
  users: Map<number, LegacyUser>;
  asns: Map<number, LegacyAsn>;
  countries: Map<number, LegacyCountry>;
  subdivisions: Map<number, LegacySubdivision>;
  cities: Map<number, LegacyCity>;
  zipcodes: Map<number, LegacyZipcode>;
  asnsByUser: Map<number, LegacyAsn[]>;
  prefixesByUser: Map<number, LegacyPrefix[]>;
};

const byId = <T extends { id: number }>(rows: T[]): Map<number, T> =>
  new Map(rows.map((row) => [row.id, row]));

function push<T>(groups: Map<number, T[]>, key: number, value: T): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

/** The copy, indexed by legacy id and by owner, never mutated. */
export function legacyIndex(snapshot: LegacySnapshot): LegacyIndex {
  const asns = byId(snapshot.asns);
  const index: LegacyIndex = {
    users: byId(snapshot.users),
    asns,
    countries: byId(snapshot.countries),
    subdivisions: byId(snapshot.subdivisions),
    cities: byId(snapshot.cities),
    zipcodes: byId(snapshot.zipcodes),
    asnsByUser: new Map(),
    prefixesByUser: new Map(),
  };
  for (const asn of snapshot.asns) push(index.asnsByUser, asn.userId, asn);
  for (const prefix of snapshot.prefixes) {
    const asn = asns.get(prefix.asnId);
    // A prefix whose record is gone is reported by the preflight and never
    // reaches an account; there is no owner to file it under.
    if (asn) push(index.prefixesByUser, asn.userId, prefix);
  }
  return index;
}

export type ImportPlan = {
  decision: (table: LegacyTable, id: number) => ImportDecision;
  /** The target address of each importable legacy account. */
  email: Map<number, string>;
};

/**
 * The same rules the preflight reports, applied as decisions. Findings come
 * first, so a row the operator was warned about keeps the row-level reason; the
 * retired flags and the "this account is not coming across" cascade only fill in
 * what no finding named.
 *
 * Exported because the cutover gate has to answer "what would the import bring
 * across" with the very same rules; a second copy of them would let the gate and
 * the import disagree about the copy they just reconciled.
 */
export function planLegacyImport(
  snapshot: LegacySnapshot,
  index: LegacyIndex,
  path: string,
): ImportPlan {
  const decisions = new Map<string, ImportDecision>();
  const key = (table: LegacyTable, id: number) => `${table}:${id}`;
  const mark = (
    table: LegacyTable,
    id: number,
    decision: ImportDecision,
  ): void => {
    if (!decisions.has(key(table, id))) decisions.set(key(table, id), decision);
  };
  const skip = (table: LegacyTable, id: number, reason: ImportSkipReason) =>
    mark(table, id, { kind: "skip", reason });

  const report = buildPreflightReport(
    { path, sha256: snapshot.sha256, sidecars: snapshot.sidecars },
    snapshot,
  );
  for (const finding of report.findings) {
    // A disabled owner still comes across, so its prefixes do too: the preflight
    // reports them as orphans of an inactive owner, and the import deliberately
    // does not treat that reason as a conflict (the account arrives `disabled`).
    if (finding.kind === "orphanPrefix" && finding.reason === "user_inactive")
      continue;
    const reason = skipFor[finding.kind];
    skip(finding.table, Number(finding.id), reason);
    if ("relatedIds" in finding)
      for (const id of finding.relatedIds)
        skip(finding.table, Number(id), reason);
  }

  // The target's address rule is the identity layer's, not the report's: an
  // address that layer would reject cannot sign in, and two that normalise onto
  // one address cannot both exist. A group is skipped whole — no winner is
  // picked here either.
  const email = new Map<number, string>();
  const byAddress = new Map<string, number[]>();
  for (const user of snapshot.users) {
    let address: string;
    try {
      address = normalizeEmail(user.email);
    } catch {
      skip("Users", user.id, "invalid");
      continue;
    }
    email.set(user.id, address);
    const members = byAddress.get(address);
    if (members) members.push(user.id);
    else byAddress.set(address, [user.id]);
  }
  for (const members of byAddress.values())
    if (members.length > 1)
      for (const id of members) skip("Users", id, "conflict");

  for (const asn of snapshot.asns)
    if (asn.isDeleted || !asn.isActive)
      mark("ASNs", asn.id, { kind: "retired" });
  for (const prefix of snapshot.prefixes)
    if (prefix.isDeleted || !prefix.isActive)
      mark("Prefixes", prefix.id, { kind: "retired" });

  // Nothing can be imported under an account that is not coming across.
  for (const asn of snapshot.asns) {
    const owner = index.users.get(asn.userId);
    const ownerDecision: ImportDecision = owner
      ? (decisions.get(key("Users", owner.id)) ?? importable)
      : { kind: "skip", reason: "orphan" };
    if (!owner || ownerDecision.kind === "skip")
      mark("ASNs", asn.id, { kind: "skip", reason: "orphan" });
  }
  for (const prefix of snapshot.prefixes) {
    const asn = index.asns.get(prefix.asnId);
    const asnDecision: ImportDecision = asn
      ? (decisions.get(key("ASNs", asn.id)) ?? importable)
      : { kind: "skip", reason: "orphan" };
    if (!asn || asnDecision.kind !== "import")
      mark("Prefixes", prefix.id, { kind: "skip", reason: "orphan" });
  }

  return {
    decision: (table, id) => decisions.get(key(table, id)) ?? importable,
    email,
  };
}

// ---------------------------------------------------------------------------
// Writing one account
// ---------------------------------------------------------------------------

const entityKey = <T extends { id: number }>(row: T) => String(row.id);

/** The credential scheme the target must store for this legacy hash. */
function credentialScheme(
  password: string,
): "legacy_double_sha256" | "argon2id_sha256" | null {
  const scheme = classifyCredential(password);
  if (scheme === "unknown") return null;
  // The old backend stored Argon2 over `sha256(plain)`, which is exactly what
  // `argon2id_sha256` verifies; labelling it `argon2id` would reject every such
  // password on its first login.
  return scheme === "legacy_double_sha256" ? scheme : "argon2id_sha256";
}

async function transaction<T>(
  pool: Pool,
  callback: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const result = await callback(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}

const mapRow = (
  tx: PoolClient,
  runId: string,
  table: LegacyTable,
  legacyId: number,
  userId: string,
  targetId: string,
) =>
  tx.query(
    `INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [table, legacyId, userId, targetId, runId],
  );

/** The id a new row was given. */
type Inserted = { id: string };

/** A dictionary copy's row, and whether this insert made it. */
type Resolved = { id: string; inserted: boolean };

/**
 * One dictionary copy: the insert, or, when the account already holds an
 * identical row (its unique index's conflict), that row. Both statements run
 * in the account's transaction, so a row the insert just stood back from is
 * the one the select finds.
 */
async function insertOrReuse(
  tx: PoolClient,
  insert: string,
  select: string,
  values: unknown[],
): Promise<Resolved> {
  const created = (await tx.query<Inserted>(insert, values)).rows[0];
  if (created) return { id: created.id, inserted: true };
  const existing = (await tx.query<Inserted>(select, values)).rows[0];
  // The conflict named a row this transaction can see; a miss would be a
  // broken index, and the account's transaction stops on it.
  if (!existing) throw new Error("A conflicting dictionary row was not found");
  return { id: existing.id, inserted: false };
}

/**
 * The directory of private copies this account's annotations need. A legacy city
 * or zipcode belongs to no account (the old dictionary was global), so the copy
 * this account gets is its own: the same legacy row referenced by two accounts is
 * two target rows with two mappings.
 */
class DictionaryCopies {
  private readonly made = new Map<string, string>();
  // Copies resolved since the current prefix attempt began. A prefix that is
  // refused takes its copies with it, and the tally has to follow the rows: a
  // counter that kept the rolled-back copy would report a row that is not there.
  // `inserted` is false for a legacy row mapped onto one the account already
  // had, which the tally does not count as created.
  private attempt: {
    key: string;
    table: "Cities" | "Zipcodes";
    inserted: boolean;
  }[] = [];

  constructor(
    private readonly tx: PoolClient,
    private readonly runId: string,
    private readonly userId: string,
    private readonly index: LegacyIndex,
    private readonly created: EntityCounts,
  ) {}

  begin(): void {
    this.attempt = [];
  }

  /**
   * The copies an earlier run already made for this account. A reconciliation has
   * to reuse them: a second copy of the same legacy city would leave two identical
   * rows in one account's dictionary and point the new prefix at the newer one,
   * which is a duplicate nobody asked for.
   */
  async preload(): Promise<void> {
    const rows = await this.tx.query<{
      legacy_table: string;
      legacy_id: string;
      target_id: string;
    }>(
      `SELECT legacy_table, legacy_id, target_id FROM legacy_id_map
        WHERE user_id = $1 AND legacy_table IN ('Cities', 'Zipcodes')`,
      [this.userId],
    );
    for (const row of rows.rows)
      this.made.set(
        `${row.legacy_table}:${Number(row.legacy_id)}`,
        row.target_id,
      );
  }

  /** The prefix landed: its copies count. */
  accept(): void {
    for (const entry of this.attempt) {
      if (!entry.inserted) continue;
      if (entry.table === "Cities") this.created.cities += 1;
      else this.created.zipcodes += 1;
    }
    this.attempt = [];
  }

  /** The prefix was refused: forget the copies the savepoint just undid. */
  discard(): void {
    for (const entry of this.attempt) this.made.delete(entry.key);
    this.attempt = [];
  }

  private keep(
    key: string,
    row: Resolved,
    table: "Cities" | "Zipcodes",
  ): string {
    this.made.set(key, row.id);
    this.attempt.push({ key, table, inserted: row.inserted });
    return row.id;
  }

  /**
   * A city's own country and subdivision, which the old app wrote as
   * "subdivision when present, otherwise country".
   */
  cityLocation(city: LegacyCity): {
    countryCode: string;
    subdivisionCode: string | null;
  } {
    if (city.subdivisionId !== null) {
      const subdivision = this.index.subdivisions.get(city.subdivisionId);
      if (!subdivision || subdivision.isDeleted)
        throw new CatalogFailure("invalid_request");
      const country = this.index.countries.get(subdivision.countryId);
      if (!country || country.isDeleted)
        throw new CatalogFailure("invalid_request");
      return {
        countryCode: parseCountryCode(country.alpha2Code),
        subdivisionCode: parseSubdivisionCode(subdivision.code),
      };
    }
    if (city.countryId === null) throw new CatalogFailure("invalid_request");
    const country = this.index.countries.get(city.countryId);
    if (!country || country.isDeleted)
      throw new CatalogFailure("invalid_request");
    return {
      countryCode: parseCountryCode(country.alpha2Code),
      subdivisionCode: null,
    };
  }

  async city(legacy: LegacyCity): Promise<string> {
    const known = this.made.get(`Cities:${legacy.id}`);
    if (known) return known;
    const location = this.cityLocation(legacy);
    const parsed = parseCityInput({
      name: legacy.name,
      countryCode: location.countryCode,
      ...(location.subdivisionCode === null
        ? {}
        : { subdivisionCode: location.subdivisionCode }),
    });
    // The name is normalised by the parser above (`normalizeLocationText`: NFC,
    // one space per whitespace run, trimmed), the same rule as the app's add,
    // so "Kowloon " and "kowloon" meet below as one name ignoring case.
    // An account holds one city per name and place, ignoring case
    // (`cities_name_unique`): a legacy city identical to one it already has,
    // from this run or an earlier one, maps onto that row, so the first
    // spelling imported wins and the import never fails on legacy duplicates.
    const row = await insertOrReuse(
      this.tx,
      `INSERT INTO cities (user_id, country_code, subdivision_code, name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, country_code, subdivision_key, lower(name))
       DO NOTHING RETURNING id`,
      `SELECT id FROM cities
        WHERE user_id = $1 AND country_code = $2
          AND subdivision_key = coalesce($3, '') AND lower(name) = lower($4)`,
      [this.userId, parsed.countryCode, parsed.subdivisionCode, parsed.name],
    );
    await mapRow(this.tx, this.runId, "Cities", legacy.id, this.userId, row.id);
    return this.keep(`Cities:${legacy.id}`, row, "Cities");
  }

  async zipcode(legacy: LegacyZipcode): Promise<string> {
    const known = this.made.get(`Zipcodes:${legacy.id}`);
    if (known) return known;
    // A legacy zipcode only knows its city; the country and subdivision it must
    // agree with come through that city.
    const city = this.index.cities.get(legacy.cityId);
    if (!city) throw new CatalogFailure("invalid_request");
    const cityId = await this.city(city);
    const location = this.cityLocation(city);
    const parsed = parseZipcodeInput({
      code: legacy.code,
      countryCode: location.countryCode,
      cityId,
      ...(location.subdivisionCode === null
        ? {}
        : { subdivisionCode: location.subdivisionCode }),
    });
    // The same rule for zipcodes (`zipcodes_code_unique`), the city included,
    // on the code the parser normalised.
    const row = await insertOrReuse(
      this.tx,
      `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, country_code, subdivision_key, city_key, lower(code))
       DO NOTHING RETURNING id`,
      `SELECT id FROM zipcodes
        WHERE user_id = $1 AND country_code = $2
          AND subdivision_key = coalesce($3, '')
          AND city_key = coalesce($4::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
          AND lower(code) = lower($5)`,
      [
        this.userId,
        parsed.countryCode,
        parsed.subdivisionCode,
        parsed.cityId,
        parsed.code,
      ],
    );
    await mapRow(
      this.tx,
      this.runId,
      "Zipcodes",
      legacy.id,
      this.userId,
      row.id,
    );
    return this.keep(`Zipcodes:${legacy.id}`, row, "Zipcodes");
  }

  /**
   * The target location of one legacy prefix, copying the private dictionary rows
   * it references first. Absent columns stay absent: a location PostgreSQL would
   * refuse, or one whose hierarchy disagrees, throws `CatalogFailure` and the
   * prefix is skipped — nothing is invented to make it fit.
   */
  async annotation(prefix: LegacyPrefix): Promise<LocationShape> {
    const country =
      prefix.countryId === null
        ? null
        : (this.index.countries.get(prefix.countryId) ?? null);
    const subdivision =
      prefix.subdivisionId === null
        ? null
        : (this.index.subdivisions.get(prefix.subdivisionId) ?? null);
    if (
      (country !== null && country.isDeleted) ||
      (subdivision !== null && subdivision.isDeleted) ||
      (prefix.countryId !== null && !country) ||
      (prefix.subdivisionId !== null && !subdivision)
    )
      throw new CatalogFailure("invalid_request");
    const cityId =
      prefix.cityId === null
        ? null
        : await this.city(this.index.cities.get(prefix.cityId) ?? missing());
    const zipcodeId =
      prefix.zipcodeId === null
        ? null
        : await this.zipcode(
            this.index.zipcodes.get(prefix.zipcodeId) ?? missing(),
          );
    const shape: LocationShape = {
      countryCode: country ? parseCountryCode(country.alpha2Code) : null,
      subdivisionCode: subdivision
        ? parseSubdivisionCode(subdivision.code)
        : null,
      cityId,
      zipcodeId,
    };
    // A child reference without a country is what `prefixes_location_country`
    // refuses; the preflight already reported it, and the same rule applies here.
    if (!shape.countryCode && (shape.subdivisionCode || cityId || zipcodeId))
      throw new CatalogFailure("invalid_request");
    return shape;
  }
}

function missing(): never {
  throw new CatalogFailure("invalid_request");
}

/**
 * The records and prefixes an account would have brought. When the account is
 * not imported they are reported by legacy id instead of disappearing from the
 * report: the operator has to be able to see everything the copy held.
 */
function stranded(
  index: LegacyIndex,
  plan: ImportPlan,
  userId: number,
): ImportSkip[] {
  const rows: ImportSkip[] = [];
  for (const asn of index.asnsByUser.get(userId) ?? [])
    if (plan.decision("ASNs", asn.id).kind === "import")
      rows.push({ table: "ASNs", id: entityKey(asn), reason: "orphan" });
  for (const prefix of index.prefixesByUser.get(userId) ?? [])
    if (plan.decision("Prefixes", prefix.id).kind === "import")
      rows.push({ table: "Prefixes", id: entityKey(prefix), reason: "orphan" });
  return rows;
}

type FeedCounts = ImportReport["counts"]["feeds"];

type UserOutcome =
  | {
      outcome: "created";
      created: EntityCounts;
      /** The files this account's feeds turned into versions plus the misses. */
      feedCounts: FeedCounts;
      skipped: ImportSkip[];
    }
  | {
      outcome: "reconciled";
      /** Rows an earlier run created, found through their map row. */
      existing: EntityCounts;
      created: EntityCounts;
      adopted: { asns: number; prefixes: number };
      feedCounts: FeedCounts;
      skipped: ImportSkip[];
      differences: ImportDifference[];
    }
  | { outcome: "skipped"; reason: ImportSkipReason };

/**
 * One account and everything that hangs off it, in one transaction. An account
 * the first run imported is reconciled through its map row: what appeared since
 * is added, a matching target row is adopted, and a row that differs is reported
 * and left alone.
 */
async function importUser(
  pool: Pool,
  runId: string,
  user: LegacyUser,
  address: string,
  index: LegacyIndex,
  plan: ImportPlan,
  feeds: FeedImporter,
): Promise<UserOutcome> {
  const scheme = credentialScheme(user.password);
  // The plan already stopped an unknown hash; this keeps the invariant local.
  if (scheme === null) return { outcome: "skipped", reason: "credential" };

  // Files written for this account. The file tree cannot join the transaction, so
  // a rollback after a feed published must remove them by hand: an id no row
  // names would only be garbage, and a rerun could never reuse it.
  const written: string[] = [];
  try {
    return await transaction(pool, (tx) =>
      importAccount(
        tx,
        runId,
        user,
        scheme,
        address,
        index,
        plan,
        feeds,
        written,
      ),
    );
  } catch (error) {
    await feeds.discard(written);
    throw error;
  }
}

async function importAccount(
  tx: PoolClient,
  runId: string,
  user: LegacyUser,
  scheme: "legacy_double_sha256" | "argon2id_sha256",
  address: string,
  index: LegacyIndex,
  plan: ImportPlan,
  feeds: FeedImporter,
  written: string[],
): Promise<UserOutcome> {
  const mapped = await tx.query<{ target_id: string }>(
    `SELECT target_id FROM legacy_id_map
        WHERE legacy_table = 'Users' AND legacy_id = $1`,
    [user.id],
  );
  const userId = mapped.rows[0]?.target_id;
  // An account an earlier run imported is re-read, not skipped: the final import
  // before a cutover has to bring across what changed in the copy since then.
  if (userId)
    return reconcileAccount(
      tx,
      runId,
      user,
      userId,
      index,
      plan,
      feeds,
      written,
    );

  // An account that already owns this address stays exactly as it is:
  // reported, never merged, never enriched.
  const taken = await tx.query("SELECT 1 FROM users WHERE email = $1", [
    address,
  ]);
  if (taken.rowCount) return { outcome: "skipped", reason: "exists" };

  // Verified on arrival, sourced from the migration, never an administrator,
  // and with no MFA factor: the mandatory first login still applies. A legacy
  // account the copy had disabled arrives disabled — importing it as active
  // would undo a revocation.
  const created = (
    await tx.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, credential_scheme, status, role, email_verified_at, verification_source)
         VALUES ($1, $2, $3, $4, 'user', clock_timestamp(), 'migration')
         RETURNING id`,
      [address, user.password, scheme, user.isActive ? "active" : "disabled"],
    )
  ).rows[0];
  await mapRow(tx, runId, "Users", user.id, created.id, created.id);

  const counts = noCounts();
  counts.users = 1;
  const skipped: ImportSkip[] = [];

  // The prefixes below arrive routed, on the codes the copy stored: the
  // dictionary lock, shared like every prefix write takes it, after the
  // account's row and before its first record (`dictionary-lock.ts`), so an
  // apply never misses them.
  await tx.query(dictionaryLockShared);

  // Read once per account, inside this account's transaction: a number retired
  // since the run started must not come back through this account either.
  const retired = await retiredNumbers(tx);
  const asnTargets = new Map<number, string>();
  for (const asn of index.asnsByUser.get(user.id) ?? []) {
    if (plan.decision("ASNs", asn.id).kind !== "import") continue;
    const number = legacyAsNumber(asn.asNumber);
    if (number === null) {
      skipped.push({ table: "ASNs", id: entityKey(asn), reason: "invalid" });
      continue;
    }
    // The tombstone outranks migration: the number is permanently dark, so no
    // record is created and its prefixes are reported as orphans below.
    if (retired.has(number)) {
      skipped.push({ table: "ASNs", id: entityKey(asn), reason: "retired" });
      continue;
    }
    const row = (
      await tx.query<Inserted>(
        `INSERT INTO user_asns (user_id, as_number) VALUES ($1, $2) RETURNING id`,
        [created.id, number],
      )
    ).rows[0];
    await mapRow(tx, runId, "ASNs", asn.id, created.id, row.id);
    counts.asns += 1;
    asnTargets.set(asn.id, row.id);
  }

  const copies = new DictionaryCopies(tx, runId, created.id, index, counts);
  for (const prefix of index.prefixesByUser.get(user.id) ?? []) {
    if (plan.decision("Prefixes", prefix.id).kind !== "import") continue;
    const userAsnId = asnTargets.get(prefix.asnId);
    if (!userAsnId) {
      skipped.push({
        table: "Prefixes",
        id: entityKey(prefix),
        reason: "orphan",
      });
      continue;
    }
    let cidr: string;
    try {
      cidr = parseCidr(prefix.prefix);
    } catch {
      skipped.push({
        table: "Prefixes",
        id: entityKey(prefix),
        reason: "invalid",
      });
      continue;
    }
    // The annotation, its dictionary copies and the prefix are one unit: a
    // copy made for a prefix that turns out unimportable is rolled back with
    // it, so the account never keeps a dictionary row nothing points at.
    copies.begin();
    await tx.query("SAVEPOINT prefix");
    try {
      const location = await copies.annotation(prefix);
      // The legacy annotation is the row's stored value, carried over as it is:
      // a code ISO has since retired stays, exactly like on a prefix already
      // here (epic 10, story 3), and its owner's Overview counts it.
      await resolveLocation(tx, created.id, location, location);
      // PostgreSQL canonicalises the text; the unique key is per record, so an
      // equivalent spelling can never become a second row.
      const row = (
        await tx.query<Inserted>(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1, $2, $3::cidr, $4, $5, $6, $7)
             ON CONFLICT (user_asn_id, canonical_cidr) DO NOTHING
             RETURNING id`,
          [
            created.id,
            userAsnId,
            cidr,
            location.countryCode,
            location.subdivisionCode,
            location.cityId,
            location.zipcodeId,
          ],
        )
      ).rows[0];
      if (!row) {
        copies.discard();
        await tx.query("ROLLBACK TO SAVEPOINT prefix");
        await tx.query("RELEASE SAVEPOINT prefix");
        skipped.push({
          table: "Prefixes",
          id: entityKey(prefix),
          reason: "conflict",
        });
        continue;
      }
      await mapRow(tx, runId, "Prefixes", prefix.id, created.id, row.id);
      copies.accept();
      await tx.query("RELEASE SAVEPOINT prefix");
      counts.prefixes += 1;
    } catch (error) {
      if (!(error instanceof CatalogFailure)) throw error;
      copies.discard();
      await tx.query("ROLLBACK TO SAVEPOINT prefix");
      await tx.query("RELEASE SAVEPOINT prefix");
      skipped.push({
        table: "Prefixes",
        id: entityKey(prefix),
        reason: "invalid",
      });
    }
  }

  // Every published file becomes a version of the record this run created, and
  // the number is aliased to that record once and for all (FR21/FR22). It runs
  // after the prefixes so an account that could not finish never publishes, and
  // each file is its own unit: a file this run cannot import is reported and the
  // account keeps everything else.
  //
  // Ownership is settled here, at write time, and not from the plan: two legacy
  // rows may claim one number (across accounts that is not a preflight conflict),
  // and which of them can actually import is only known while writing — the
  // claimant the plan would prefer may belong to an account the target already
  // holds. So every imported record attempts its number, and the alias's own
  // unique key decides: the first claimant to import owns the address (accounts
  // and their records are replayed in legacy id order, so that is the lowest
  // legacy record that actually lands), and every later one is reported
  // `conflict` without touching it.
  const feedCounts = noFeedCounts();
  for (const [legacyAsnId, userAsnId] of asnTargets) {
    const asn = index.asns.get(legacyAsnId);
    if (!asn) continue;
    const number = legacyAsNumber(asn.asNumber);
    if (number === null) continue;
    const id = entityKey(asn);
    try {
      const result = await feeds.import({
        tx,
        runId,
        userId: created.id,
        userAsnId,
        legacyAsnId,
        asNumber: number,
        asNumberText: asn.asNumber,
      });
      if (result.outcome === "conflict") {
        skipped.push({ table: "Feeds", id, reason: "conflict" });
        continue;
      }
      if (result.outcome === "retired") {
        skipped.push({ table: "Feeds", id, reason: "retired" });
        continue;
      }
      if (result.alias === "written") feedCounts.aliases += 1;
      if (result.outcome === "published") {
        counts.feeds += 1;
        written.push(result.versionId);
      } else if (result.outcome !== "unchanged") {
        feedCounts[result.outcome] += 1;
        skipped.push({ table: "Feeds", id, reason: result.outcome });
      }
    } catch {
      // The unit rolled back on its own savepoint, so the rest of the account —
      // and its other feeds — still land. The run's state reports the failure.
      skipped.push({ table: "Feeds", id, reason: "failed" });
    }
  }

  return { outcome: "created", created: counts, feedCounts, skipped };
}

// ---------------------------------------------------------------------------
// Reconciling an account an earlier run already imported
// ---------------------------------------------------------------------------

type TargetRecord = {
  id: string;
  number: string;
  deleted_at: Date | null;
};

type TargetPrefixRow = {
  id: string;
  user_asn_id: string;
  cidr: string;
  country_code: string | null;
  subdivision_code: string | null;
  city: string | null;
  zipcode: string | null;
};

/**
 * The second and every later run over one account. Nothing here overwrites: a
 * record, prefix or feed the target lacks is created and mapped; a target row
 * that already matches is adopted by writing its map row; a row that disagrees
 * about identity or location becomes a difference with its legacy id and is left
 * exactly as it is. `counts.existing` is read before any write, so it stays the
 * "found through a map row" tally the first run reports.
 */
async function reconcileAccount(
  tx: PoolClient,
  runId: string,
  user: LegacyUser,
  userId: string,
  index: LegacyIndex,
  plan: ImportPlan,
  feeds: FeedImporter,
  written: string[],
): Promise<UserOutcome> {
  const created = noCounts();
  const existing = noCounts();
  for (const row of (
    await tx.query<{ legacy_table: LegacyTable; n: number }>(
      // Target rows, not map rows: merged legacy cities or zipcodes share one.
      `SELECT legacy_table, count(DISTINCT target_id)::int AS n FROM legacy_id_map
          WHERE user_id = $1 GROUP BY legacy_table`,
      [userId],
    )
  ).rows) {
    if (row.legacy_table === "Users") existing.users = row.n;
    else if (row.legacy_table === "ASNs") existing.asns = row.n;
    else if (row.legacy_table === "Prefixes") existing.prefixes = row.n;
    else if (row.legacy_table === "Cities") existing.cities = row.n;
    else if (row.legacy_table === "Zipcodes") existing.zipcodes = row.n;
    else existing.feeds = row.n;
  }

  const adopted = { asns: 0, prefixes: 0 };
  const feedCounts = noFeedCounts();
  const skipped: ImportSkip[] = [];
  const differences: ImportDifference[] = [];
  const differ = (table: LegacyTable, id: string, kind: ImportDifferenceKind) =>
    differences.push({ table, id, kind });

  const done = () => ({
    outcome: "reconciled" as const,
    existing,
    created,
    adopted,
    feedCounts,
    skipped,
    differences,
  });

  // The mapped account is the anchor. A soft-deleted account is reported and left
  // alone: reconciling it would put rows back under an account an operator
  // deleted, and this import never undoes a revocation. A status the two sides
  // disagree about is somebody's deliberate action on one side; it is reported,
  // never repaired.
  const account = (
    await tx.query<{ status: string; deleted_at: Date | null }>(
      "SELECT status, deleted_at FROM users WHERE id = $1 FOR UPDATE",
      [userId],
    )
  ).rows[0];
  if (!account || account.deleted_at) {
    differ("Users", entityKey(user), "conflict");
    return done();
  }
  // What follows can add routed prefixes: the dictionary lock, as the first
  // import takes it, after the account's row and before any record.
  await tx.query(dictionaryLockShared);
  if (account.status !== (user.isActive ? "active" : "disabled"))
    differ("Users", entityKey(user), "conflict");

  const records = (
    await tx.query<TargetRecord>(
      `SELECT id, as_number::text AS number, deleted_at FROM user_asns WHERE user_id = $1`,
      [userId],
    )
  ).rows;
  const recordById = new Map(records.map((row) => [row.id, row]));
  const recordByNumber = new Map(records.map((row) => [row.number, row]));
  // A number the target retired stays retired. Its mapped record was hard-deleted
  // and the map row is dangling, which would otherwise be reported as a conflict
  // the operator can never resolve — the copy can not bring the number back.
  const retired = await retiredNumbers(tx);
  const mappedAsns = new Map<number, string>();
  for (const row of (
    await tx.query<{ legacy_id: string; target_id: string }>(
      `SELECT legacy_id, target_id FROM legacy_id_map
        WHERE user_id = $1 AND legacy_table = 'ASNs'`,
      [userId],
    )
  ).rows)
    mappedAsns.set(Number(row.legacy_id), row.target_id);
  const takenRecords = new Set(mappedAsns.values());

  const asnTargets = new Map<number, string>();
  for (const asn of index.asnsByUser.get(user.id) ?? []) {
    // Retired and refused rows are already named by the run's preflight pass
    // (`stopped()`), so a reconciliation never repeats them: it reports only what
    // it decided while writing.
    if (plan.decision("ASNs", asn.id).kind !== "import") continue;
    const number = legacyAsNumber(asn.asNumber);
    if (number === null) {
      skipped.push({ table: "ASNs", id: entityKey(asn), reason: "invalid" });
      continue;
    }
    const id = entityKey(asn);
    if (retired.has(number)) {
      // Reported as a skip, never as a difference: the target's answer is the
      // operator's own earlier delete, and the gate must not treat it as a gap.
      skipped.push({ table: "ASNs", id, reason: "retired" });
      continue;
    }
    const known = mappedAsns.get(asn.id);
    if (known) {
      const target = recordById.get(known);
      // A map row that names a row which is gone, soft-deleted or now carries a
      // different number is a disagreement about identity: reported, untouched.
      if (!target || target.deleted_at || target.number !== String(number)) {
        differ("ASNs", id, "conflict");
        continue;
      }
      asnTargets.set(asn.id, known);
      continue;
    }
    const candidate = recordByNumber.get(String(number));
    if (candidate && !candidate.deleted_at && !takenRecords.has(candidate.id)) {
      // The target already holds this record (a row added by hand, or one an
      // earlier run's partial view left behind): adopt it instead of duplicating.
      await mapRow(tx, runId, "ASNs", asn.id, userId, candidate.id);
      takenRecords.add(candidate.id);
      adopted.asns += 1;
      asnTargets.set(asn.id, candidate.id);
      continue;
    }
    if (candidate) {
      // Already named by another legacy record, or soft-deleted here: the number
      // is not free, and nothing is taken over.
      differ("ASNs", id, "conflict");
      continue;
    }
    await tx.query("SAVEPOINT reconcile_asn");
    try {
      const row = (
        await tx.query<Inserted>(
          `INSERT INTO user_asns (user_id, as_number) VALUES ($1, $2) RETURNING id`,
          [userId, number],
        )
      ).rows[0];
      await mapRow(tx, runId, "ASNs", asn.id, userId, row.id);
      takenRecords.add(row.id);
      await tx.query("RELEASE SAVEPOINT reconcile_asn");
      created.asns += 1;
      asnTargets.set(asn.id, row.id);
    } catch (error) {
      await tx.query("ROLLBACK TO SAVEPOINT reconcile_asn");
      await tx.query("RELEASE SAVEPOINT reconcile_asn");
      if (!isDataError(error)) throw error;
      differ("ASNs", id, "conflict");
    }
  }

  const targetPrefixes = new Map<string, Map<string, TargetPrefixRow>>();
  for (const row of (
    await tx.query<TargetPrefixRow>(
      `SELECT p.id, p.user_asn_id, p.canonical_cidr::text AS cidr,
              p.country_code, p.subdivision_code, c.name AS city, z.code AS zipcode
         FROM prefixes p
         LEFT JOIN cities c ON c.id = p.city_id AND c.user_id = p.user_id
         LEFT JOIN zipcodes z ON z.id = p.zipcode_id AND z.user_id = p.user_id
        WHERE p.user_id = $1`,
      [userId],
    )
  ).rows) {
    const key = cidrKey(row.cidr);
    const group = targetPrefixes.get(row.user_asn_id);
    if (group) group.set(key, row);
    else targetPrefixes.set(row.user_asn_id, new Map([[key, row]]));
  }
  const mappedPrefixes = new Map<number, string>();
  for (const row of (
    await tx.query<{ legacy_id: string; target_id: string }>(
      `SELECT legacy_id, target_id FROM legacy_id_map
        WHERE user_id = $1 AND legacy_table = 'Prefixes'`,
      [userId],
    )
  ).rows)
    mappedPrefixes.set(Number(row.legacy_id), row.target_id);
  const takenPrefixes = new Set(mappedPrefixes.values());

  const copies = new DictionaryCopies(tx, runId, userId, index, created);
  await copies.preload();
  for (const prefix of index.prefixesByUser.get(user.id) ?? []) {
    // As above: a row the plan stops is the preflight pass's to name.
    if (plan.decision("Prefixes", prefix.id).kind !== "import") continue;
    const id = entityKey(prefix);
    const userAsnId = asnTargets.get(prefix.asnId);
    if (!userAsnId) {
      skipped.push({ table: "Prefixes", id, reason: "orphan" });
      continue;
    }
    let cidr: string;
    try {
      cidr = parseCidr(prefix.prefix);
    } catch {
      skipped.push({ table: "Prefixes", id, reason: "invalid" });
      continue;
    }
    const key = cidrKey(cidr);
    const known = mappedPrefixes.get(prefix.id);
    if (known) {
      // Still the row this legacy prefix was mapped to, and still under the same
      // record? Anything else is a disagreement, not something to re-create.
      const group = targetPrefixes.get(userAsnId);
      const row = group?.get(key);
      if (!row || row.id !== known) {
        differ("Prefixes", id, "conflict");
        continue;
      }
      // The row is the right one; its location may still have been edited in the
      // copy since. That is recorded, never written over.
      const facts = legacyAnnotation(index, prefix);
      if (facts === null || !sameAnnotation(facts, targetAnnotation(row)))
        differ("Prefixes", id, "annotation");
      continue;
    }
    const match = targetPrefixes.get(userAsnId)?.get(key);
    if (match) {
      if (takenPrefixes.has(match.id)) {
        differ("Prefixes", id, "conflict");
        continue;
      }
      const legacyFacts = legacyAnnotation(index, prefix);
      if (
        legacyFacts !== null &&
        sameAnnotation(legacyFacts, targetAnnotation(match))
      ) {
        await mapRow(tx, runId, "Prefixes", prefix.id, userId, match.id);
        takenPrefixes.add(match.id);
        adopted.prefixes += 1;
        continue;
      }
      // Same network, different location: the copy's annotation is recorded and
      // the target row is left exactly as it is.
      differ("Prefixes", id, "annotation");
      continue;
    }
    // The network is new to the target: it is created and mapped, with its own
    // copies of the dictionary rows it references (reusing the ones this account
    // already has).
    copies.begin();
    await tx.query("SAVEPOINT reconcile_prefix");
    try {
      const location = await copies.annotation(prefix);
      // Carried over as stored, like the first import (a retired code stays).
      await resolveLocation(tx, userId, location, location);
      const row = (
        await tx.query<Inserted>(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1, $2, $3::cidr, $4, $5, $6, $7)
             ON CONFLICT (user_asn_id, canonical_cidr) DO NOTHING
             RETURNING id`,
          [
            userId,
            userAsnId,
            cidr,
            location.countryCode,
            location.subdivisionCode,
            location.cityId,
            location.zipcodeId,
          ],
        )
      ).rows[0];
      if (!row) {
        copies.discard();
        await tx.query("ROLLBACK TO SAVEPOINT reconcile_prefix");
        await tx.query("RELEASE SAVEPOINT reconcile_prefix");
        differ("Prefixes", id, "conflict");
        continue;
      }
      await mapRow(tx, runId, "Prefixes", prefix.id, userId, row.id);
      copies.accept();
      await tx.query("RELEASE SAVEPOINT reconcile_prefix");
      created.prefixes += 1;
    } catch (error) {
      if (!(error instanceof CatalogFailure)) throw error;
      copies.discard();
      await tx.query("ROLLBACK TO SAVEPOINT reconcile_prefix");
      await tx.query("RELEASE SAVEPOINT reconcile_prefix");
      skipped.push({ table: "Prefixes", id, reason: "invalid" });
    }
  }

  // Each number is one unit again: an alias that names another record is a
  // conflict, an unchanged file adds nothing, and a changed one becomes a new
  // successful version of the record the alias already names.
  for (const [legacyAsnId, userAsnId] of asnTargets) {
    const asn = index.asns.get(legacyAsnId);
    if (!asn) continue;
    const number = legacyAsNumber(asn.asNumber);
    if (number === null) continue;
    const id = entityKey(asn);
    try {
      const result = await feeds.reconcile({
        tx,
        runId,
        userId,
        userAsnId,
        legacyAsnId,
        asNumber: number,
        asNumberText: asn.asNumber,
      });
      if (result.outcome === "conflict") {
        skipped.push({ table: "Feeds", id, reason: "conflict" });
        continue;
      }
      if (result.outcome === "retired") {
        skipped.push({ table: "Feeds", id, reason: "retired" });
        continue;
      }
      if (result.alias === "written") feedCounts.aliases += 1;
      if (result.outcome === "published") {
        created.feeds += 1;
        written.push(result.versionId);
        if (result.replaced) feedCounts.republished += 1;
        continue;
      }
      if (result.outcome === "unchanged") {
        feedCounts.unchanged += 1;
        continue;
      }
      feedCounts[result.outcome] += 1;
      // A file the copy no longer holds while the target still serves a version
      // is a disagreement — the served bytes cannot be reproduced from the frozen
      // copy. With nothing published on either side the two agree, and the row is
      // reported as a skip only.
      if (result.serving) differ("Feeds", id, "missing_feed");
      skipped.push({ table: "Feeds", id, reason: result.outcome });
    } catch {
      skipped.push({ table: "Feeds", id, reason: "failed" });
    }
  }

  return done();
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** `22xxx`/`23xxx` is this account's data; anything else is the target itself. */
function isDataError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  return /^2[23]/.test(code);
}

const lockKey =
  "SELECT pg_try_advisory_lock(194736, hashtext(current_database() || ':' || coalesce(current_schema(), 'public') || ':migration-import')) AS locked";

const compareSkips = (a: ImportSkip, b: ImportSkip): number => {
  const table = legacyTables.indexOf(a.table) - legacyTables.indexOf(b.table);
  if (table !== 0) return table;
  const id = Number(a.id) - Number(b.id);
  if (id !== 0) return id;
  return (
    importSkipReasons.indexOf(a.reason) - importSkipReasons.indexOf(b.reason)
  );
};

const compareDifferences = (
  a: ImportDifference,
  b: ImportDifference,
): number => {
  const table = legacyTables.indexOf(a.table) - legacyTables.indexOf(b.table);
  if (table !== 0) return table;
  const id = Number(a.id) - Number(b.id);
  if (id !== 0) return id;
  return (
    importDifferenceKinds.indexOf(a.kind) -
    importDifferenceKinds.indexOf(b.kind)
  );
};

async function requireDictionaries(pool: Pool): Promise<void> {
  // Without the seeded reference data every annotated prefix would be refused as
  // invalid and the import would look like it worked: fail before any write and
  // say what is missing.
  const seeded = await pool.query<{ countries: number; subdivisions: number }>(
    `SELECT (SELECT count(*) FROM countries)::int AS countries,
            (SELECT count(*) FROM subdivisions)::int AS subdivisions`,
  );
  const { countries, subdivisions } = seeded.rows[0];
  if (!countries || !subdivisions)
    throw new MigrationImportError(
      "the target country/subdivision dictionary is empty; run npm run locations:seed before importing. No rows were written.",
    );
}

export type ImportOptions = {
  /** In-process test schema only; never read from the environment. */
  searchPath?: string;
};

/**
 * Imports one legacy copy into the configured PostgreSQL database and returns the
 * report. The copy is read through `readLegacyDatabase` and never opened for
 * writing; only the target is written, one transaction per account.
 */
export async function runMigrationImport(
  env: Record<string, string | undefined> = process.env,
  options: ImportOptions = {},
): Promise<ImportReport> {
  const source = legacyDatabasePath(env);

  let snapshot: LegacySnapshot;
  try {
    snapshot = await readLegacyDatabase(source);
  } catch (error) {
    throw new MigrationImportError(
      error instanceof LegacyDatabaseError
        ? error.message
        : `the legacy database could not be read: ${source}`,
    );
  }

  const config = readPostgresConfig(env, "migration", {
    searchPath: options.searchPath,
  });
  const pool = createPostgresPool(config);
  let holder: PoolClient | undefined;
  let locked = false;
  try {
    holder = await pool.connect();
    const lock = await holder.query<{ locked: boolean }>(lockKey);
    locked = lock.rows[0].locked;
    if (!locked)
      throw new MigrationImportError(
        "another migration import is already running against this database; no rows were written.",
      );

    await requireDictionaries(pool);

    const index = legacyIndex(snapshot);
    const plan = planLegacyImport(snapshot, index, source);
    // The published files live beside the copy, not in it: the old app wrote
    // `<DATA_DIR>/geofeed/<asn>/geofeed.csv`, and this run reads exactly that tree.
    const importer = legacyFeedImporter(env);

    const run = (
      await pool.query<{ id: string }>(
        `INSERT INTO migration_runs (source_sha256, state) VALUES ($1, 'running') RETURNING id`,
        [snapshot.sha256],
      )
    ).rows[0];

    const counts: ImportReport["counts"] = {
      created: noCounts(),
      existing: noCounts(),
      adopted: { asns: 0, prefixes: 0 },
      retired: { asns: 0, prefixes: 0 },
      feeds: noFeedCounts(),
      skipped: 0,
    };
    const runtime: ImportSkip[] = [];
    const found: ImportDifference[] = [];
    let failed = false;

    // Every row the preflight stopped, from the same decision list. Safe to call
    // twice: it replaces the retired tally instead of adding to it.
    const stopped = (): ImportSkip[] => {
      const retired = { asns: 0, prefixes: 0 };
      const rows: ImportSkip[] = [];
      for (const table of legacyTables)
        for (const id of rowsOf(snapshot, table)) {
          const decision = plan.decision(table, id);
          if (decision.kind === "retired") {
            if (table === "ASNs") retired.asns += 1;
            else if (table === "Prefixes") retired.prefixes += 1;
          } else if (decision.kind === "skip")
            rows.push({ table, id: String(id), reason: decision.reason });
        }
      counts.retired = retired;
      return rows;
    };

    try {
      for (const user of snapshot.users) {
        const decision = plan.decision("Users", user.id);
        const address = plan.email.get(user.id);
        if (decision.kind !== "import" || address === undefined) continue;
        try {
          const result = await importUser(
            pool,
            run.id,
            user,
            address,
            index,
            plan,
            importer,
          );
          if (result.outcome === "skipped") {
            runtime.push({
              table: "Users",
              id: entityKey(user),
              reason: result.reason,
            });
            // The account did not come across, so nothing under it did either;
            // those rows still have to be named, by legacy id.
            if (result.reason === "exists")
              runtime.push(...stranded(index, plan, user.id));
          } else {
            for (const key of Object.keys(
              counts.created,
            ) as (keyof EntityCounts)[])
              counts.created[key] += result.created[key];
            for (const key of Object.keys(
              counts.feeds,
            ) as (keyof ImportReport["counts"]["feeds"])[])
              counts.feeds[key] += result.feedCounts[key];
            runtime.push(...result.skipped);
            if (result.outcome === "reconciled") {
              for (const key of Object.keys(
                counts.existing,
              ) as (keyof EntityCounts)[])
                counts.existing[key] += result.existing[key];
              counts.adopted.asns += result.adopted.asns;
              counts.adopted.prefixes += result.adopted.prefixes;
              found.push(...result.differences);
            }
          }
        } catch (error) {
          // The account's transaction is gone; the others still import.
          if (!isDataError(error)) throw error;
          runtime.push({
            table: "Users",
            id: entityKey(user),
            reason: "failed",
          });
          failed = true;
        }
      }

      const skipped = [...stopped(), ...runtime].sort(compareSkips);
      counts.skipped = skipped.length;
      if (runtime.some((row) => row.reason === "failed")) failed = true;
      const differences = found.sort(compareDifferences);

      const state = failed ? "failed" : "succeeded";
      await finishRun(pool, run.id, state, counts);

      return {
        schemaVersion: importSchemaVersion,
        source: {
          path: source,
          sha256: snapshot.sha256,
          sidecars: snapshot.sidecars,
        },
        runId: run.id,
        state,
        counts,
        skipped,
        differences,
      };
    } catch (error) {
      // Whatever went wrong, the run row says how far it got: a row left at
      // `running` would hide a half-finished import from the next operator.
      counts.skipped = [...stopped(), ...runtime].length;
      await finishRun(pool, run.id, "failed", counts).catch(() => undefined);
      throw error;
    }
  } finally {
    if (holder) {
      // Releasing a session-scoped lock is belt and braces: the connection going
      // back to the pool would keep it, so it is unlocked before the release.
      if (locked)
        await holder
          .query(
            "SELECT pg_advisory_unlock(194736, hashtext(current_database() || ':' || coalesce(current_schema(), 'public') || ':migration-import'))",
          )
          .catch(() => undefined);
      holder.release();
    }
    await pool.end().catch(() => undefined);
  }
}

/**
 * The legacy ids of one table in the copy. `Feeds` has none of its own: there was
 * no feed table, only a file per AS number, so a feed row is keyed by the legacy
 * `ASNs.id` it belonged to and is reported from the run, never from the copy.
 */
const rowsOf = (snapshot: LegacySnapshot, table: LegacyTable): number[] => {
  const rows =
    table === "Users"
      ? snapshot.users
      : table === "ASNs"
        ? snapshot.asns
        : table === "Prefixes"
          ? snapshot.prefixes
          : table === "Cities"
            ? snapshot.cities
            : table === "Zipcodes"
              ? snapshot.zipcodes
              : [];
  return rows.map((row) => row.id);
};

function finishRun(
  pool: Pool,
  runId: string,
  state: Exclude<ImportRunState, "running">,
  counts: ImportReport["counts"],
): Promise<unknown> {
  return pool.query(
    `UPDATE migration_runs SET state = $2, counts = $3::jsonb, finished_at = clock_timestamp() WHERE id = $1`,
    [runId, state, JSON.stringify(counts)],
  );
}

/** The bytes written to stdout and to `MIGRATION_REPORT_PATH`. */
export function serializeImportReport(report: ImportReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
