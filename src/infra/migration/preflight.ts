// The migration preflight turns a read-only snapshot of the legacy database into
// a deterministic conflict report. It reports and never repairs: nothing here
// deduplicates, normalises, rehashes or chooses a winner, because those decisions
// belong to the operator reading the report (FR21). Every rule mirrors a
// PostgreSQL constraint or the catalog domain, so a finding means exactly what
// the importer would meet.

import { cidrKey } from "../../modules/catalog/domain/prefix";
import {
  asNumberMax,
  asNumberMin,
} from "../../modules/catalog/domain/user-asn";
import type {
  LegacyAsn,
  LegacyDictionaryRow,
  LegacyPrefix,
  LegacySnapshot,
  LegacyUser,
} from "./legacy-sqlite";

/** Bumped only when the report shape changes; a rerun on one copy never does. */
export const preflightSchemaVersion = 1;

/**
 * The conflict kinds, in the order `counts` lists them. `findings` is sorted
 * separately (by kind, table and legacy id) so a reader can group either way.
 */
export const findingKinds = [
  "duplicateEmail",
  "duplicateAsNumber",
  "badAsNumber",
  "badPrefix",
  "orphanPrefix",
  "unknownCredential",
  "suspiciousAnnotation",
] as const;

export type FindingKind = (typeof findingKinds)[number];

/** `argon2id_sha256` hashes are indistinguishable from `argon2id`; both verify. */
export type CredentialScheme = "legacy_double_sha256" | "argon2id" | "unknown";

export type OrphanReason =
  | "asn_missing"
  | "asn_deleted"
  | "asn_inactive"
  | "user_missing"
  | "user_inactive";

export type PrefixProblem = "invalid_cidr" | "duplicate_cidr";

export type AnnotationField = "country" | "subdivision" | "city" | "zipcode";

export type AnnotationReason =
  "missing_country" | "missing_dictionary_row" | "deleted_dictionary_row";

export type PreflightFinding =
  | {
      kind: "duplicateEmail";
      table: "Users";
      id: string;
      relatedIds: string[];
    }
  | {
      kind: "duplicateAsNumber";
      table: "ASNs";
      id: string;
      relatedIds: string[];
      asNumber: string;
    }
  | { kind: "badAsNumber"; table: "ASNs"; id: string; asNumber: string }
  | {
      kind: "badPrefix";
      table: "Prefixes";
      id: string;
      prefix: string;
      reason: PrefixProblem;
    }
  | {
      kind: "orphanPrefix";
      table: "Prefixes";
      id: string;
      reason: OrphanReason;
    }
  | { kind: "unknownCredential"; table: "Users"; id: string }
  | {
      kind: "suspiciousAnnotation";
      table: "Prefixes";
      id: string;
      field: AnnotationField;
      reason: AnnotationReason;
    };

export type PreflightReport = {
  schemaVersion: number;
  source: { path: string; sha256: string; sidecars: string[] };
  counts: Record<FindingKind, number>;
  findings: PreflightFinding[];
};

/**
 * Which known scheme a legacy password hash belongs to. The legacy scheme is the
 * double SHA-256 the old backend wrote (`legacy_double_sha256` in the identity
 * layer); Argon2 hashes are the other shape the new system writes. Anything else
 * is unknown, and the report flags it for manual review instead of guessing.
 */
export function classifyCredential(password: string): CredentialScheme {
  if (/^[a-f0-9]{64}$/.test(password)) return "legacy_double_sha256";
  if (password.startsWith("$argon2id$")) return "argon2id";
  return "unknown";
}

/**
 * The AS number as PostgreSQL would accept it, or `null` when it could not hold
 * it at all: the legacy column is TEXT, the target is `bigint` bounded by the
 * shared range constants. Digits only — `Number(" 64500 ")`, `"1e3"` and
 * `"0x40"` must not slip through a coercion.
 */
export function legacyAsNumber(value: string): number | null {
  if (!/^[0-9]+$/.test(value)) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return null;
  return number >= asNumberMin && number <= asNumberMax ? number : null;
}

const id = (value: number): string => String(value);

/**
 * The duplicate-email key, mirroring `lower(btrim(email))` from
 * `users_email_normalized`: `btrim` without a character set strips spaces only,
 * and the case folding is ASCII. So a tab-padded address is *malformed*, not the
 * same address as its trimmed form, and must not be merged into a duplicate group
 * the target would reject for a different reason.
 */
function emailKey(email: string): string {
  return email
    .replace(/^ +/, "")
    .replace(/ +$/, "")
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * A retired prefix row (soft-deleted or inactive) is never imported, so it neither
 * competes for a CIDR nor carries an annotation into the target. Its own orphan
 * checks still apply: the row it hangs off may be gone even if the row itself is not
 * coming across.
 */
const retired = (prefix: LegacyPrefix): boolean =>
  prefix.isDeleted || !prefix.isActive;

function dictionary(
  rows: LegacyDictionaryRow[],
): Map<number, LegacyDictionaryRow> {
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Why this prefix's owner or record would not survive the import, in the order
 * that matters: the record has to exist and be live before its owner does.
 * A soft-deleted or inactive prefix row itself is not an orphan — it is simply
 * not imported.
 *
 * `user_inactive` is reported and stops nothing: a disabled account is imported
 * as `disabled` together with its records and prefixes (`runMigrationImport`),
 * so this reason only tells the operator that the owner cannot sign in yet.
 */
function orphanReason(
  prefix: LegacyPrefix,
  asns: Map<number, LegacyAsn>,
  users: Map<number, LegacyUser>,
): OrphanReason | null {
  const asn = asns.get(prefix.asnId);
  if (!asn) return "asn_missing";
  if (asn.isDeleted) return "asn_deleted";
  if (!asn.isActive) return "asn_inactive";
  const user = users.get(asn.userId);
  if (!user) return "user_missing";
  if (!user.isActive) return "user_inactive";
  return null;
}

/**
 * What PostgreSQL would refuse about this annotation, and nothing wider: a child
 * reference without a country (the `prefixes_location_country` CHECK) or a
 * reference to a dictionary row that is missing or soft-deleted (the composite
 * foreign keys). A hierarchy mismatch that is not one of those two is not a
 * finding, and neither is a prefix without any annotation.
 */
function annotationProblems(
  prefix: LegacyPrefix,
  dictionaries: Record<AnnotationField, Map<number, LegacyDictionaryRow>>,
): { field: AnnotationField; reason: AnnotationReason }[] {
  const hasCountry = prefix.countryId !== null;
  const references: [AnnotationField, number | null][] = [
    ["country", prefix.countryId],
    ["subdivision", prefix.subdivisionId],
    ["city", prefix.cityId],
    ["zipcode", prefix.zipcodeId],
  ];
  const problems: { field: AnnotationField; reason: AnnotationReason }[] = [];
  for (const [field, reference] of references) {
    if (reference === null) continue;
    if (field !== "country" && !hasCountry) {
      problems.push({ field, reason: "missing_country" });
      continue;
    }
    const row = dictionaries[field].get(reference);
    if (!row) problems.push({ field, reason: "missing_dictionary_row" });
    else if (row.isDeleted)
      problems.push({ field, reason: "deleted_dictionary_row" });
  }
  return problems;
}

/** Ascending by kind, table and legacy id, with reason/field breaking ties. */
function compareFindings(a: PreflightFinding, b: PreflightFinding): number {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.table !== b.table) return a.table < b.table ? -1 : 1;
  const ordered = Number(a.id) - Number(b.id);
  if (ordered !== 0) return ordered;
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left === right ? 0 : left < right ? -1 : 1;
}

export function buildPreflightReport(
  source: { path: string; sha256: string; sidecars: string[] },
  snapshot: LegacySnapshot,
): PreflightReport {
  const findings: PreflightFinding[] = [];

  // Emails: PostgreSQL keeps one row per `lower(btrim(email))`, so two spellings
  // of one address cannot both be imported. Soft-deleted and inactive accounts
  // still hold the address and are therefore still part of the comparison.
  const usersByEmail = new Map<string, LegacyUser[]>();
  for (const user of snapshot.users) {
    const key = emailKey(user.email);
    const group = usersByEmail.get(key);
    if (group) group.push(user);
    else usersByEmail.set(key, [user]);
  }
  for (const group of usersByEmail.values()) {
    if (group.length < 2) continue;
    const ids = group.map((user) => user.id).sort((a, b) => a - b);
    findings.push({
      kind: "duplicateEmail",
      table: "Users",
      id: id(ids[0]),
      relatedIds: ids.slice(1).map(id),
    });
  }

  // AS numbers: `user_asns(user_id, as_number)` is unique per account, including
  // its soft-deleted rows. A number the target cannot hold is a separate finding
  // and never joins a duplicate group.
  const asnsByNumber = new Map<string, { number: number; asns: LegacyAsn[] }>();
  for (const asn of snapshot.asns) {
    const number = legacyAsNumber(asn.asNumber);
    if (number === null) {
      findings.push({
        kind: "badAsNumber",
        table: "ASNs",
        id: id(asn.id),
        asNumber: asn.asNumber,
      });
      continue;
    }
    const key = `${asn.userId}/${number}`;
    const group = asnsByNumber.get(key);
    if (group) group.asns.push(asn);
    else asnsByNumber.set(key, { number, asns: [asn] });
  }
  for (const { number, asns: group } of asnsByNumber.values()) {
    if (group.length < 2) continue;
    const ids = group.map((asn) => asn.id).sort((a, b) => a - b);
    findings.push({
      kind: "duplicateAsNumber",
      table: "ASNs",
      id: id(ids[0]),
      relatedIds: ids.slice(1).map(id),
      asNumber: String(number),
    });
  }

  const asns = new Map(snapshot.asns.map((asn) => [asn.id, asn]));
  const users = new Map(snapshot.users.map((user) => [user.id, user]));
  const dictionaries: Record<
    AnnotationField,
    Map<number, LegacyDictionaryRow>
  > = {
    country: dictionary(snapshot.countries),
    subdivision: dictionary(snapshot.subdivisions),
    city: dictionary(snapshot.cities),
    zipcode: dictionary(snapshot.zipcodes),
  };

  // Prefixes: each row is checked against every rule independently, so one row
  // may appear under more than one kind. Collisions are grouped per legacy ASN
  // record, because `prefixes(user_asn_id, canonical_cidr)` is what the importer
  // would collide with, and every live row of the group is flagged for the
  // operator. A retired row is left out of the grouping and out of the annotation
  // checks below: it is not imported, so it can neither occupy a CIDR nor carry a
  // location. Its own CIDR validity and its own orphan reason are still reported.
  const prefixesByCidr = new Map<string, LegacyPrefix[]>();
  for (const prefix of snapshot.prefixes) {
    const skip = retired(prefix);
    let key: string | null = null;
    try {
      key = cidrKey(prefix.prefix);
    } catch {
      findings.push({
        kind: "badPrefix",
        table: "Prefixes",
        id: id(prefix.id),
        prefix: prefix.prefix,
        reason: "invalid_cidr",
      });
    }
    if (key !== null && !skip) {
      const groupKey = `${prefix.asnId}/${key}`;
      const group = prefixesByCidr.get(groupKey);
      if (group) group.push(prefix);
      else prefixesByCidr.set(groupKey, [prefix]);
    }

    const orphan = orphanReason(prefix, asns, users);
    if (orphan)
      findings.push({
        kind: "orphanPrefix",
        table: "Prefixes",
        id: id(prefix.id),
        reason: orphan,
      });

    if (skip) continue;
    for (const problem of annotationProblems(prefix, dictionaries))
      findings.push({
        kind: "suspiciousAnnotation",
        table: "Prefixes",
        id: id(prefix.id),
        ...problem,
      });
  }
  for (const group of prefixesByCidr.values()) {
    if (group.length < 2) continue;
    for (const prefix of group)
      findings.push({
        kind: "badPrefix",
        table: "Prefixes",
        id: id(prefix.id),
        prefix: prefix.prefix,
        reason: "duplicate_cidr",
      });
  }

  // Credentials: only an unrecognised hash becomes a finding — the report never
  // repeats the hash itself, only the account that needs manual review.
  for (const user of snapshot.users) {
    if (classifyCredential(user.password) === "unknown")
      findings.push({
        kind: "unknownCredential",
        table: "Users",
        id: id(user.id),
      });
  }

  findings.sort(compareFindings);

  const counts = Object.fromEntries(
    findingKinds.map((kind) => [kind, 0]),
  ) as Record<FindingKind, number>;
  for (const finding of findings) counts[finding.kind] += 1;

  return {
    schemaVersion: preflightSchemaVersion,
    source,
    counts,
    findings,
  };
}

/** The bytes written to stdout and to `MIGRATION_REPORT_PATH`. */
export function serializePreflightReport(report: PreflightReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
