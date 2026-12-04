// The cutover gate: does the target hold everything the frozen copy holds, and is
// it ready to take the traffic? (FR26, Story 7.3)
//
// Two things are proven, and the report keeps them apart:
//
//   1. The comparison. The frozen copy is read with the same reader the preflight
//      and the import use, and its accounts (by normalised email), records (by
//      number), prefixes (by canonical CIDR) and published feeds (by digest) are
//      compared with the target. A legacy row the target lacks or holds
//      differently is a *blocking* difference; a target row the copy does not have
//      is an *informational* one, because this command never deletes anything and
//      a row added on the new system is somebody's work, not a gap.
//   2. The checks. A login with the supplied account, the MFA key set, two-account
//      isolation and takedown consistency are read from the database; both public
//      address shapes, the miss shape and a withheld record are read over HTTP
//      from the configured base URL. Each check says what it proved — and a check
//      that proved nothing (`none`, `skipped`) is never reported as passed.
//
// Nothing here freezes the old system, switches traffic or authorises anything:
// those are operator steps the runbook prepares (`docs/cutover.md`). This command
// only records what it found and exits non-zero while anything blocks.

import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { createPostgresPool } from "../db/client";
import { readPostgresConfig } from "../db/config";
import { recordAuthority } from "../db/feed-access";
import { legacyGeofeedRoot } from "../feed-store/root";
import {
  normalizeEmail,
  verifyPlainPassword,
} from "../../modules/identity/application/password";
import { decryptTotp, readMfaKeys } from "../security/totp";
import { cidrKey } from "../../modules/catalog/domain/prefix";
import {
  legacyDatabasePath,
  LegacyDatabaseError,
  readLegacyDatabase,
  type LegacySnapshot,
} from "../migration/legacy-sqlite";
import {
  legacyTables,
  legacyIndex,
  planLegacyImport,
  retiredNumbers,
  type ImportPlan,
  type LegacyIndex,
  type LegacyTable,
} from "../migration/import";
import { legacyAsNumber } from "../migration/preflight";
import { readLegacyFeed } from "../migration/feeds";
import {
  legacyAnnotation,
  sameAnnotation,
  targetAnnotation,
  type TargetAnnotationRow,
} from "../migration/annotations";

/** Bumped only when this record's shape changes. */
export const cutoverSchemaVersion = 1;

/**
 * What kind of disagreement a difference is. The first nine can block; the last
 * three are informational and name a target row the copy does not have.
 */
export const cutoverDifferenceKinds = [
  "conflict",
  "missing_account",
  "missing_record",
  "missing_prefix",
  "annotation",
  "missing_feed",
  "stale_feed",
  "alias",
  "import_run",
  "extra_account",
  "extra_record",
  "extra_prefix",
] as const;

export type CutoverDifferenceKind = (typeof cutoverDifferenceKinds)[number];

export type CutoverDifference = {
  kind: CutoverDifferenceKind;
  /** Whether this difference stops the cutover. Informational ones never do. */
  blocking: boolean;
  /** The legacy table, or `Target` for a row only the target has. */
  table: LegacyTable | "Target";
  /** The legacy id, or the target row's id for an informational row. */
  id: string;
  /** Authored wording; never a value read out of either database. */
  detail: string;
};

/**
 * `verified` proved the thing it names, `failed` proved it wrong, `none` found
 * nothing to prove and `skipped` could not run. Only `verified` is a pass; the
 * other three are reported as what they are.
 */
export type CutoverCheckState = "verified" | "none" | "skipped" | "failed";

export type CutoverCheck = {
  state: CutoverCheckState;
  /** Whether this check's state stops the cutover. */
  blocking: boolean;
  /** What this check actually proved, in authored wording. */
  proved: string;
};

export type CutoverReport = {
  schemaVersion: number;
  state: "succeeded" | "failed";
  /** The frozen copy this record is about: path, digest and sidecars. */
  source: { path: string; sha256: string; sidecars: string[] };
  checkedAt: string;
  durationMs: number;
  /** The import run the frozen copy's digest was last replayed by. */
  importRun: {
    id: string | null;
    state: string | null;
    finishedAt: string | null;
  };
  counts: {
    blocking: number;
    informational: number;
    byKind: Record<CutoverDifferenceKind, number>;
  };
  differences: CutoverDifference[];
  checks: {
    /** Read from PostgreSQL: what the database itself can prove. */
    database: {
      login: CutoverCheck & {
        email: string | null;
        accountStatus: string | null;
      };
      mfa: CutoverCheck & {
        /** This account's own factors: TOTP credential and passkey. */
        enrolled: boolean;
        factors: number;
        credentials: number;
        decrypted: number;
      };
      isolation: CutoverCheck & {
        /** Accounts that are live: not soft-deleted and not disabled. */
        accounts: number;
        /** Imported accounts whose rows were compared with the copy. */
        compared: number;
        /** Numbers two live accounts each hold their own record for. */
        sharedNumbers: number;
        /** Accounts holding fewer records or prefixes than the copy has. */
        mismatchedAccounts: number;
      };
      takedown: CutoverCheck & {
        pointers: number;
        served: number;
        withheld: number;
        inconsistent: number;
      };
    };
    /** Read over HTTP from CUTOVER_BASE_URL: what a reader would actually get. */
    http: {
      baseUrl: string | null;
      public: CutoverCheck & { url: string | null; status: number | null };
      legacy: CutoverCheck & { url: string | null; status: number | null };
      /** The `f_` miss: a record with no version. */
      missing: CutoverCheck & { url: string | null; status: number | null };
      /** The digit miss: an unaliased number with no file in the old tree. */
      legacyMissing: CutoverCheck & {
        url: string | null;
        status: number | null;
      };
      withheld: CutoverCheck & { url: string | null; status: number | null };
    };
  };
  /** Authored caveats about what this record is and is not. */
  notes: string[];
};

export const cutoverNotes = [
  "The digest above identifies the frozen copy this record compared against; it is the same value the import prints and stores in migration_runs.",
  "This record proves the copy's rows are present in the target and that the checks it lists ran. It does not freeze the old system, switch traffic or authorise the cutover; those are operator steps.",
  "Informational differences are rows the target holds and the copy does not. Nothing is deleted by this command, and nothing should be deleted because of it.",
  "The HTTP checks prove what this host received from CUTOVER_BASE_URL at the recorded moment. They are not a capacity measurement and not an RPO or RTO statement.",
] as const;

export type CutoverFailureCode =
  "invalid_input" | "unreadable" | "unconfigured";

export class CutoverError extends Error {
  constructor(
    readonly code: CutoverFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "CutoverError";
  }
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------------------
// The comparison: the frozen copy against the target
// ---------------------------------------------------------------------------

type TargetAccount = {
  id: string;
  email: string;
  status: string;
  deleted_at: Date | null;
};

type TargetRecordRow = {
  id: string;
  number: string;
  deleted_at: Date | null;
};

type TargetPrefixRow = TargetAnnotationRow & {
  id: string;
  user_asn_id: string;
  cidr: string;
};

type PointerRow = {
  user_asn_id: string;
  version_id: string;
  content_sha256: string;
};

/** The legacy ids of one table, in the copy's own id order. */
const rowsOf = (snapshot: LegacySnapshot, table: LegacyTable): number[] => {
  const rows =
    table === "Users"
      ? snapshot.users
      : table === "ASNs"
        ? snapshot.asns
        : table === "Prefixes"
          ? snapshot.prefixes
          : [];
  return rows.map((row) => row.id);
};

/** The legacy tables whose rows the plan decides one by one. */
const comparedTables = ["Users", "ASNs", "Prefixes"] as const;

/**
 * The whole comparison. It reads the copy's decisions from the import's own plan,
 * so "unresolved conflict" means exactly what the import would skip, and it never
 * writes: the target is queried only.
 */
async function compareCopy(
  pool: Pool,
  snapshot: LegacySnapshot,
  index: LegacyIndex,
  plan: ImportPlan,
  storageRoot: string,
): Promise<CutoverDifference[]> {
  const differences: CutoverDifference[] = [];
  const add = (
    kind: CutoverDifferenceKind,
    blocking: boolean,
    table: LegacyTable | "Target",
    id: string,
    detail: string,
  ) => differences.push({ kind, blocking, table, id, detail });

  // Rows the plan stops: a duplicate address, an unknown credential, a number or
  // CIDR the target cannot hold, a suspicious annotation, an orphan. Unresolved
  // in the sense that the copy still holds them and the target never will.
  for (const table of comparedTables)
    for (const id of rowsOf(snapshot, table)) {
      const decision = plan.decision(table, id);
      if (decision.kind === "skip")
        add(
          "conflict",
          true,
          table,
          String(id),
          `the copy's row cannot be imported (${decision.reason})`,
        );
    }

  const accounts = new Map<string, TargetAccount>();
  for (const row of (
    await pool.query<TargetAccount>(
      "SELECT id, email, status, deleted_at FROM users",
    )
  ).rows)
    accounts.set(row.email, row);

  const aliasOwners = new Map<string, string>();
  for (const row of (
    await pool.query<{ as_number: string; user_asn_id: string }>(
      "SELECT as_number::text AS as_number, user_asn_id FROM legacy_feed_aliases",
    )
  ).rows)
    aliasOwners.set(row.as_number, row.user_asn_id);

  // Numbers an owner permanently retired. The digit address answers them with the
  // legacy reader's own 404 and never reads a file, so a deleted record and the
  // missing alias are the documented outcome of a legal delete — not a gap the
  // gate should block on.
  const retired = await retiredNumbers(pool);

  const pointers = new Map<string, PointerRow>();
  for (const row of (
    await pool.query<PointerRow>(
      `SELECT p.user_asn_id, p.version_id, v.content_sha256
         FROM feed_pointers p JOIN feed_versions v ON v.id = p.version_id`,
    )
  ).rows)
    pointers.set(row.user_asn_id, row);

  const copyAddresses = new Set(plan.email.values());
  for (const [address, account] of accounts)
    if (!copyAddresses.has(address))
      add(
        "extra_account",
        false,
        "Target",
        account.id,
        "the target holds an account the copy does not have",
      );

  // Every number the copy claims, with the target records it resolved to. The
  // alias check is per *number*, because the alias is unique per number: the
  // second account holding the same number publishes nothing by design (FR22), so
  // demanding an alias for it would fail every copy that has such a pair. The
  // numbers are collected from the copy first, so a number whose record the target
  // lacks is still checked for an alias.
  const numbers = new Map<
    number,
    { legacyIds: string[]; recordIds: Set<string> }
  >();
  for (const user of snapshot.users) {
    if (plan.decision("Users", user.id).kind === "skip") continue;
    for (const asn of index.asnsByUser.get(user.id) ?? []) {
      if (plan.decision("ASNs", asn.id).kind !== "import") continue;
      const claimed = legacyAsNumber(asn.asNumber);
      if (claimed === null) continue;
      // A retired number is answered by the tombstone, so it needs no alias.
      if (retired.has(claimed)) continue;
      const entry = numbers.get(claimed);
      if (entry) entry.legacyIds.push(String(asn.id));
      else
        numbers.set(claimed, {
          legacyIds: [String(asn.id)],
          recordIds: new Set(),
        });
    }
  }

  for (const user of snapshot.users) {
    const decision = plan.decision("Users", user.id);
    if (decision.kind === "skip") continue; // already reported above
    const address = plan.email.get(user.id);
    if (address === undefined) continue; // reported as a conflict above
    const account = accounts.get(address);
    let missing = false;
    if (!account) {
      add(
        "missing_account",
        true,
        "Users",
        String(user.id),
        "the copy's account is not in the target",
      );
      missing = true;
    } else if (account.deleted_at) {
      add(
        "conflict",
        true,
        "Users",
        String(user.id),
        "the target's account is soft-deleted while the copy's is live",
      );
      missing = true;
    } else if (account.status !== (user.isActive ? "active" : "disabled")) {
      // The import reports the same disagreement and never repairs it: a status
      // that differs is somebody's deliberate action on one side, and cutting over
      // with it would either keep a revoked account live or lock out an active one.
      add(
        "conflict",
        true,
        "Users",
        String(user.id),
        "the target's account status disagrees with the copy's",
      );
    }

    const records = new Map<string, TargetRecordRow>();
    if (account && !missing)
      for (const row of (
        await pool.query<TargetRecordRow>(
          "SELECT id, as_number::text AS number, deleted_at FROM user_asns WHERE user_id = $1",
          [account.id],
        )
      ).rows)
        records.set(row.number, row);

    const prefixes = new Map<string, Map<string, TargetPrefixRow>>();
    if (account && !missing)
      for (const row of (
        await pool.query<TargetPrefixRow>(
          `SELECT p.id, p.user_asn_id, p.canonical_cidr::text AS cidr,
                  p.country_code, p.subdivision_code,
                  c.name AS city, z.code AS zipcode
             FROM prefixes p
             LEFT JOIN cities c ON c.id = p.city_id AND c.user_id = p.user_id
             LEFT JOIN zipcodes z ON z.id = p.zipcode_id AND z.user_id = p.user_id
            WHERE p.user_id = $1`,
          [account.id],
        )
      ).rows) {
        const key = cidrKey(row.cidr);
        const group = prefixes.get(row.user_asn_id);
        if (group) group.set(key, row);
        else prefixes.set(row.user_asn_id, new Map([[key, row]]));
      }

    for (const asn of index.asnsByUser.get(user.id) ?? []) {
      const asnDecision = plan.decision("ASNs", asn.id);
      if (asnDecision.kind === "retired") continue;
      if (asnDecision.kind === "skip") continue; // reported above
      const number = legacyAsNumber(asn.asNumber);
      if (number === null) continue; // reported above
      // The target retired this number on purpose: no record, no alias, no feed,
      // and the digit address stays dark. Nothing here is missing.
      if (retired.has(number)) continue;
      if (!account || missing) continue;
      const record = records.get(String(number));
      records.delete(String(number));
      const misplaced = !record || record.deleted_at !== null;
      if (misplaced)
        add(
          "missing_record",
          true,
          "ASNs",
          String(asn.id),
          "the copy's record is not in the target",
        );

      // Prefixes of this record, by canonical CIDR. A record the target does not
      // hold (or holds soft-deleted) has no rows to compare, so each of its
      // prefixes is reported missing by its own legacy id.
      const held = record ? (prefixes.get(record.id) ?? new Map()) : new Map();
      if (record) prefixes.delete(record.id);
      for (const prefix of index.prefixesByUser.get(user.id) ?? []) {
        if (prefix.asnId !== asn.id) continue;
        const prefixDecision = plan.decision("Prefixes", prefix.id);
        if (prefixDecision.kind === "retired") continue;
        if (prefixDecision.kind === "skip") continue; // reported above
        let key: string;
        try {
          key = cidrKey(prefix.prefix);
        } catch {
          continue; // an invalid CIDR is already a reported conflict
        }
        const target = held.get(key);
        held.delete(key);
        if (!target) {
          add(
            "missing_prefix",
            true,
            "Prefixes",
            String(prefix.id),
            "the copy's prefix is not in the target",
          );
          continue;
        }
        const legacyFacts = legacyAnnotation(index, prefix);
        if (
          legacyFacts === null ||
          !sameAnnotation(legacyFacts, targetAnnotation(target))
        )
          add(
            "annotation",
            true,
            "Prefixes",
            String(prefix.id),
            "the copy's location differs from the target's; the target row was not changed",
          );
      }
      if (record)
        for (const extra of held.values())
          add(
            "extra_prefix",
            false,
            "Target",
            extra.id,
            "the target holds a prefix the copy does not have",
          );

      // The published bytes. The number's address belongs to whichever record the
      // alias names; for the *other* claimant of the same number the import's
      // fixed rule says it publishes nothing, which is the documented outcome and
      // not a difference. Unchanged bytes add nothing at all.
      if (record && !misplaced) numbers.get(number)?.recordIds.add(record.id);
      const owner = aliasOwners.get(String(number));
      if (!record || misplaced || owner !== record.id) continue;
      const file = await readLegacyFeed(storageRoot, asn.asNumber, number);
      const pointer = pointers.get(record.id);
      if (file.state !== "bytes") {
        // Nothing published on either side is not a difference: the two agree that
        // this number has no feed (the import reports it as a skip). Only a target
        // that still serves bytes the frozen copy cannot reproduce is a
        // disagreement.
        if (pointer !== undefined)
          add(
            "missing_feed",
            true,
            "Feeds",
            String(asn.id),
            "the copy has no readable file while the target serves a version",
          );
      } else if (!pointer) {
        add(
          "stale_feed",
          true,
          "Feeds",
          String(asn.id),
          "the copy has a published file but the target publishes nothing",
        );
      } else if (pointer.content_sha256 !== file.sha256) {
        add(
          "stale_feed",
          true,
          "Feeds",
          String(asn.id),
          "the copy's file differs from the version the target serves",
        );
      }
    }

    for (const extra of records.values())
      add(
        "extra_record",
        false,
        "Target",
        extra.id,
        "the target holds a record the copy does not have",
      );
  }

  // One alias per number, naming a record the copy actually holds live. A number
  // with no alias answers 404 at the old address after the cutover, and an
  // alias naming a record the copy does not have would serve somebody else's
  // bytes from the old address.
  for (const [number, covered] of numbers) {
    const owner = aliasOwners.get(String(number));
    if (!owner)
      add(
        "alias",
        true,
        "Feeds",
        covered.legacyIds[0],
        "the number has no fixed alias in the target",
      );
    else if (covered.recordIds.size > 0 && !covered.recordIds.has(owner))
      add(
        "alias",
        true,
        "Feeds",
        covered.legacyIds[0],
        "the number's alias names a record the copy does not have",
      );
  }

  return differences.sort(compareDifferences);
}

const compareDifferences = (
  a: CutoverDifference,
  b: CutoverDifference,
): number => {
  if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
  const kind =
    cutoverDifferenceKinds.indexOf(a.kind) -
    cutoverDifferenceKinds.indexOf(b.kind);
  if (kind !== 0) return kind;
  const table =
    (a.table === "Target"
      ? legacyTables.length
      : legacyTables.indexOf(a.table)) -
    (b.table === "Target"
      ? legacyTables.length
      : legacyTables.indexOf(b.table));
  if (table !== 0) return table;
  return Number(a.id) - Number(b.id);
};

// ---------------------------------------------------------------------------
// The database checks
// ---------------------------------------------------------------------------

type LoginCheck = CutoverReport["checks"]["database"]["login"];

async function checkLogin(
  pool: Pool,
  env: Record<string, string | undefined>,
): Promise<LoginCheck> {
  const rawEmail = env.CUTOVER_EMAIL?.trim();
  const password = env.CUTOVER_PASSWORD;
  if (!rawEmail || !password)
    return {
      state: "skipped",
      blocking: true,
      proved:
        "nothing: CUTOVER_EMAIL and CUTOVER_PASSWORD are not set, so no login was attempted",
      email: rawEmail ?? null,
      accountStatus: null,
    };
  let email: string;
  try {
    email = normalizeEmail(rawEmail);
  } catch {
    return {
      state: "failed",
      blocking: true,
      proved: "CUTOVER_EMAIL is not an address the identity layer accepts",
      email: null,
      accountStatus: null,
    };
  }
  const row = (
    await pool.query<{
      password_hash: string;
      credential_scheme: string;
      status: string;
      deleted_at: Date | null;
    }>(
      "SELECT password_hash, credential_scheme, status, deleted_at FROM users WHERE email = $1",
      [email],
    )
  ).rows[0];
  if (!row)
    return {
      state: "failed",
      blocking: true,
      proved: "no account in the target holds the supplied address",
      email,
      accountStatus: null,
    };
  const verified = await verifyPlainPassword(password, {
    passwordHash: row.password_hash,
    credentialScheme: row.credential_scheme as
      "argon2id" | "legacy_double_sha256" | "argon2id_sha256",
  });
  const usable = row.status === "active" && row.deleted_at === null;
  return {
    state: verified && usable ? "verified" : "failed",
    blocking: !(verified && usable),
    proved:
      verified && usable
        ? "the supplied account's stored credential verifies the supplied password and the account is active"
        : !verified
          ? "the supplied password does not verify against the account's stored credential"
          : "the supplied account verifies its password but is not active",
    email,
    accountStatus: row.status,
  };
}

type MfaCheck = CutoverReport["checks"]["database"]["mfa"];

async function checkMfa(
  pool: Pool,
  env: Record<string, string | undefined>,
  email: string | null,
): Promise<MfaCheck> {
  const enrolled = email
    ? ((
        await pool.query<{ factors: number }>(
          `SELECT ((SELECT count(*) FROM mfa_credentials WHERE user_id = u.id)
                 + (SELECT count(*) FROM passkey_credentials WHERE user_id = u.id))::int AS factors
             FROM users u WHERE u.email = $1`,
          [email],
        )
      ).rows[0]?.factors ?? 0)
    : 0;
  const rows = (
    await pool.query<{
      id: string;
      user_id: string;
      key_id: string;
      ciphertext: string;
    }>(
      "SELECT id, user_id, key_id, ciphertext FROM mfa_credentials ORDER BY user_id, id",
    )
  ).rows;
  if (rows.length === 0)
    return {
      state: "none",
      blocking: false,
      proved:
        "no TOTP factor is stored in the target; there is no ciphertext to decrypt under the configured key set",
      enrolled: enrolled > 0,
      factors: enrolled,
      credentials: 0,
      decrypted: 0,
    };
  let keys;
  try {
    keys = readMfaKeys(env);
  } catch {
    return {
      state: "failed",
      blocking: true,
      proved:
        "TOTP material is stored but IDENTITY_MFA_KEY_ID/IDENTITY_MFA_KEYS could not be read",
      enrolled: enrolled > 0,
      factors: enrolled,
      credentials: rows.length,
      decrypted: 0,
    };
  }
  let decrypted = 0;
  for (const row of rows) {
    try {
      decryptTotp(keys, row.user_id, row.id, row.key_id, row.ciphertext);
      decrypted += 1;
    } catch {
      // Counted, not thrown: the report says how many open.
    }
  }
  return {
    state: decrypted === rows.length ? "verified" : "failed",
    blocking: decrypted !== rows.length,
    proved:
      decrypted === rows.length
        ? "every stored TOTP ciphertext decrypts under the configured key set"
        : `${rows.length - decrypted} of ${rows.length} stored TOTP ciphertexts did not decrypt`,
    enrolled: enrolled > 0,
    factors: enrolled,
    credentials: rows.length,
    decrypted,
  };
}

type IsolationCheck = CutoverReport["checks"]["database"]["isolation"];

type AccountExpectation = {
  legacyId: string;
  address: string;
  asns: number;
  prefixes: number;
};

/**
 * What each imported account should hold once the import has run: the AS records
 * and prefixes that account would bring. The rules are the plan's, so a row the
 * import deliberately skipped is not expected in the target.
 */
function accountExpectations(
  index: LegacyIndex,
  plan: ImportPlan,
  retired: ReadonlySet<number>,
): AccountExpectation[] {
  const expectations: AccountExpectation[] = [];
  for (const user of index.users.values()) {
    if (plan.decision("Users", user.id).kind !== "import") continue;
    const address = plan.email.get(user.id);
    if (address === undefined) continue;
    const prefixesByAsn = new Map<number, number>();
    for (const prefix of index.prefixesByUser.get(user.id) ?? [])
      if (plan.decision("Prefixes", prefix.id).kind === "import")
        prefixesByAsn.set(
          prefix.asnId,
          (prefixesByAsn.get(prefix.asnId) ?? 0) + 1,
        );
    let asns = 0;
    let prefixes = 0;
    for (const asn of index.asnsByUser.get(user.id) ?? []) {
      if (plan.decision("ASNs", asn.id).kind !== "import") continue;
      // The target retired this number on purpose: the import skips the record and
      // its prefixes, so the account must not be expected to hold them. Counting
      // them would fail the database-isolation check on a legal delete.
      const number = legacyAsNumber(asn.asNumber);
      if (number !== null && retired.has(number)) continue;
      asns += 1;
      prefixes += prefixesByAsn.get(asn.id) ?? 0;
    }
    expectations.push({ legacyId: String(user.id), address, asns, prefixes });
  }
  return expectations;
}

/**
 * Two-account isolation, as far as the database can show it: two live accounts
 * exist, every imported account holds at least the records and prefixes the copy
 * has for it (so no account's rows ended up under another), and at least one
 * number is held by two live accounts as separate records — that last shape is
 * what "the same AS number under two accounts stays independent" actually means
 * (FR1/FR6), so without it this check reports `none` instead of claiming a proof.
 *
 * Counts are compared as a lower bound: a target row the copy does not have is an
 * informational `extra_*` difference, not an isolation failure.
 */
async function checkIsolation(
  pool: Pool,
  expectations: AccountExpectation[],
): Promise<IsolationCheck> {
  const live = (
    await pool.query<{ accounts: number; sharedNumbers: number }>(
      `SELECT
         (SELECT count(*) FROM users
           WHERE deleted_at IS NULL AND status = 'active')::int AS accounts,
         (SELECT count(*) FROM (
            SELECT a.as_number
              FROM user_asns a JOIN users u ON u.id = a.user_id
             WHERE a.deleted_at IS NULL
               AND u.deleted_at IS NULL AND u.status = 'active'
             GROUP BY a.as_number
            HAVING count(DISTINCT a.user_id) > 1
          ) shared)::int AS "sharedNumbers"`,
    )
  ).rows[0];

  let compared = 0;
  let mismatched = 0;
  if (expectations.length > 0) {
    const held = new Map(
      (
        await pool.query<{ email: string; asns: number; prefixes: number }>(
          `SELECT u.email,
                  (SELECT count(*) FROM user_asns a
                    WHERE a.user_id = u.id AND a.deleted_at IS NULL)::int AS asns,
                  (SELECT count(*) FROM prefixes p WHERE p.user_id = u.id)::int
                    AS prefixes
             FROM users u
            WHERE u.deleted_at IS NULL AND u.email = ANY($1::text[])`,
          [expectations.map((expected) => expected.address)],
        )
      ).rows.map((row) => [row.email, row]),
    );
    for (const expected of expectations) {
      const row = held.get(expected.address);
      // A missing account is already a blocking difference of its own.
      if (!row) continue;
      compared += 1;
      if (row.asns < expected.asns || row.prefixes < expected.prefixes)
        mismatched += 1;
    }
  }

  const fields = {
    accounts: live.accounts,
    compared,
    sharedNumbers: live.sharedNumbers,
    mismatchedAccounts: mismatched,
  };
  if (live.accounts < 2)
    return {
      state: "none",
      blocking: true,
      proved:
        "nothing: fewer than two live accounts exist, so no cross-account isolation could be shown",
      ...fields,
    };
  if (mismatched > 0)
    return {
      state: "failed",
      blocking: true,
      proved: `${mismatched} of ${compared} imported account(s) hold fewer records or prefixes than the copy has for them`,
      ...fields,
    };
  if (live.sharedNumbers === 0)
    return {
      state: "none",
      blocking: true,
      proved:
        "nothing: no number is held by two live accounts, so the same-number isolation shape could not be shown",
      ...fields,
    };
  return {
    state: "verified",
    blocking: false,
    proved: `${compared} imported account(s) hold at least the records and prefixes the copy has for them, and ${live.sharedNumbers} number(s) are held by two live accounts as separate records`,
    ...fields,
  };
}

type TakedownCheck = CutoverReport["checks"]["database"]["takedown"];

/** The read gate's own predicate over every pointer, as one statement. */
async function checkTakedown(pool: Pool): Promise<TakedownCheck> {
  const row = (
    await pool.query<{
      pointers: number;
      served: number;
      withheld: number;
      inconsistent: number;
    }>(
      `SELECT count(*)::int AS pointers,
              count(*) FILTER (WHERE ${recordAuthority})::int AS served,
              count(*) FILTER (WHERE NOT (${recordAuthority}))::int AS withheld,
              count(*) FILTER (
                WHERE v.state <> 'successful'
                   OR v.user_asn_id IS DISTINCT FROM p.user_asn_id
              )::int AS inconsistent
         FROM feed_pointers p
         JOIN user_asns a ON a.id = p.user_asn_id
         JOIN users u ON u.id = a.user_id
         JOIN feed_versions v ON v.id = p.version_id`,
    )
  ).rows[0];
  // With no pointer there is nothing the read gate could answer inconsistently:
  // `inconsistent === 0` would be vacuously true, so this says so instead of
  // claiming a pass.
  if (row.pointers === 0)
    return {
      state: "none",
      blocking: false,
      proved:
        "nothing: no record in the target has a published pointer, so the read gate has nothing to answer",
      pointers: 0,
      served: 0,
      withheld: 0,
      inconsistent: 0,
    };
  const clean = row.inconsistent === 0;
  return {
    state: clean ? "verified" : "failed",
    blocking: !clean,
    proved: clean
      ? "every pointer names a successful version of its own record, so the read gate answers each one consistently"
      : "a pointer names a version the read gate would refuse",
    pointers: row.pointers,
    served: row.served,
    withheld: row.withheld,
    inconsistent: row.inconsistent,
  };
}

// ---------------------------------------------------------------------------
// The HTTP checks
// ---------------------------------------------------------------------------

type HttpCheck = CutoverCheck & { url: string | null; status: number | null };

type HttpTarget = {
  url: string;
  publicId: string;
  recordId: string;
  versionId: string;
  sha256: string;
  byteSize: number;
};

type HttpFixture = {
  served: HttpTarget | null;
  aliased: { url: string; asNumber: string; target: HttpTarget } | null;
  unpublished: { url: string } | null;
  legacyUnpublished: { url: string; asNumber: string } | null;
  withheld: { url: string } | null;
};

/**
 * A number the legacy reader answers with its own 404: no alias, no record and no
 * file in the old tree. Walking down from the top of the range keeps the probe
 * away from numbers a copy could plausibly hold.
 */
async function legacyMissNumber(
  pool: Pool,
  legacyRoot: string,
): Promise<string | null> {
  const candidates = Array.from({ length: 8 }, (_, index) =>
    String(4294967295 - index),
  );
  const taken = new Set(
    (
      await pool.query<{ n: string }>(
        `SELECT as_number::text AS n FROM user_asns
          WHERE as_number::text = ANY($1::text[])
         UNION
         SELECT as_number::text AS n FROM legacy_feed_aliases
          WHERE as_number::text = ANY($1::text[])`,
        [candidates],
      )
    ).rows.map((row) => row.n),
  );
  for (const number of candidates) {
    if (taken.has(number)) continue;
    // Only a number with no file at all is picked, so the miss shape is proven
    // on a number the old tree never served either. The reader answers every
    // unaliased number 404 and no longer reads the tree.
    const file = await readLegacyFeed(legacyRoot, number, Number(number));
    if (file.state === "missing") return number;
  }
  return null;
}

async function readHttpFixture(
  pool: Pool,
  baseUrl: string,
  legacyRoot: string,
): Promise<HttpFixture> {
  const served = (
    await pool.query<{
      public_id: string;
      user_asn_id: string;
      version_id: string;
      content_sha256: string;
      byte_size: number;
      as_number: string | null;
    }>(
      `SELECT a.public_id, a.id AS user_asn_id, v.id AS version_id,
              v.content_sha256, v.byte_size,
              (SELECT g.as_number::text FROM legacy_feed_aliases g
                WHERE g.user_asn_id = a.id ORDER BY g.as_number LIMIT 1) AS as_number
         FROM feed_pointers p
         JOIN user_asns a ON a.id = p.user_asn_id
         JOIN users u ON u.id = a.user_id
         JOIN feed_versions v ON v.id = p.version_id
        WHERE ${recordAuthority} AND v.state = 'successful'
        ORDER BY a.public_id
        LIMIT 1`,
    )
  ).rows[0];
  const target: HttpTarget | null = served
    ? {
        url: `${baseUrl}/geofeed/${served.public_id}/geofeed.csv`,
        publicId: served.public_id,
        recordId: served.user_asn_id,
        versionId: served.version_id,
        sha256: served.content_sha256,
        byteSize: served.byte_size,
      }
    : null;

  // The digit address resolves through the fixed alias, so the shape is only
  // proven when the number is aliased to a record that currently serves: its own
  // pointer's bytes, not the `f_` record's.
  const alias = (
    await pool.query<{
      as_number: string;
      public_id: string;
      user_asn_id: string;
      version_id: string;
      content_sha256: string;
      byte_size: number;
    }>(
      `SELECT g.as_number::text AS as_number, a.public_id, a.id AS user_asn_id,
              v.id AS version_id, v.content_sha256, v.byte_size
         FROM legacy_feed_aliases g
         JOIN feed_pointers p ON p.user_asn_id = g.user_asn_id
         JOIN user_asns a ON a.id = g.user_asn_id
         JOIN users u ON u.id = a.user_id
         JOIN feed_versions v ON v.id = p.version_id
        WHERE ${recordAuthority} AND v.state = 'successful'
        ORDER BY (g.user_asn_id = $1) DESC, g.as_number
        LIMIT 1`,
      [target?.recordId ?? "00000000-0000-0000-0000-000000000000"],
    )
  ).rows[0];

  const unpublished = (
    await pool.query<{ public_id: string }>(
      `SELECT a.public_id
         FROM user_asns a
         JOIN users u ON u.id = a.user_id
         LEFT JOIN feed_pointers p ON p.user_asn_id = a.id
        WHERE p.user_asn_id IS NULL
          AND a.deleted_at IS NULL AND a.moderation_block = false
          AND u.deleted_at IS NULL AND u.status = 'active'
        ORDER BY a.public_id
        LIMIT 1`,
    )
  ).rows[0];

  const legacyUnpublished = await legacyMissNumber(pool, legacyRoot);

  // A record that *has* a version the gate withholds: takedown, deletion or a
  // disabled owner. Its `f_` link must be the same fixed 404.
  const withheld = (
    await pool.query<{ public_id: string }>(
      `SELECT a.public_id
         FROM feed_pointers p
         JOIN user_asns a ON a.id = p.user_asn_id
         JOIN users u ON u.id = a.user_id
         JOIN feed_versions v ON v.id = p.version_id
        WHERE NOT (${recordAuthority}) AND v.state = 'successful'
        ORDER BY a.public_id
        LIMIT 1`,
    )
  ).rows[0];

  return {
    served: target,
    aliased: alias
      ? {
          url: `${baseUrl}/geofeed/${alias.as_number}/geofeed.csv`,
          asNumber: alias.as_number,
          target: {
            url: `${baseUrl}/geofeed/${alias.as_number}/geofeed.csv`,
            publicId: alias.public_id,
            recordId: alias.user_asn_id,
            versionId: alias.version_id,
            sha256: alias.content_sha256,
            byteSize: alias.byte_size,
          },
        }
      : null,
    unpublished: unpublished
      ? { url: `${baseUrl}/geofeed/${unpublished.public_id}/geofeed.csv` }
      : null,
    legacyUnpublished: legacyUnpublished
      ? {
          url: `${baseUrl}/geofeed/${legacyUnpublished}/geofeed.csv`,
          asNumber: legacyUnpublished,
        }
      : null,
    withheld: withheld
      ? { url: `${baseUrl}/geofeed/${withheld.public_id}/geofeed.csv` }
      : null,
  };
}

const publicContentType = "application/geofeed+csv";
// The `f_` link and the digit address are two published contracts with two
// different cache headers; each shape is asserted against its own.
const publicCacheControl = "no-cache, must-revalidate";
const legacyCacheControl = "public, max-age=0, must-revalidate";
// Both miss shapes are uncacheable: the `f_` link answers `no-store` and the
// legacy reader's 404 carries no cache header at all. Anything a cache could keep
// would outlive a takedown, which is the one thing a miss must not do.
const publicMissCacheControl = "no-store";

/** One GET, with the outcome reduced to what the checks below assert. */
async function read(
  url: string,
  timeoutMs: number,
): Promise<
  | {
      ok: true;
      status: number;
      type: string | null;
      cache: string | null;
      body: Buffer;
    }
  | { ok: false; error: string }
> {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = Buffer.from(await response.arrayBuffer());
    return {
      ok: true,
      status: response.status,
      type: response.headers.get("content-type"),
      cache: response.headers.get("cache-control"),
      body,
    };
  } catch {
    return { ok: false, error: "the request failed or timed out" };
  }
}

const nothingToProve = (what: string, why: string): HttpCheck => ({
  state: "none",
  blocking: false,
  proved: `nothing: ${why}, so no ${what} was requested`,
  url: null,
  status: null,
});

const unconfigured = (what: string): HttpCheck => ({
  state: "skipped",
  blocking: true,
  proved: `nothing: CUTOVER_BASE_URL is not set, so no ${what} was requested`,
  url: null,
  status: null,
});

/**
 * Both public shapes, the miss shape and one withheld record, read over HTTP.
 * The published shapes assert the status, the two headers the reader depends on
 * and the bytes against the version row; a body that differs is a failure even
 * when the status is 200.
 */
async function checkHttp(
  pool: Pool,
  baseUrl: string | null,
  timeoutMs: number,
  legacyRoot: string,
): Promise<CutoverReport["checks"]["http"]> {
  if (baseUrl === null)
    return {
      baseUrl: null,
      public: unconfigured("public feed address"),
      legacy: unconfigured("legacy digit address"),
      missing: unconfigured("public miss shape"),
      legacyMissing: unconfigured("legacy digit miss shape"),
      withheld: unconfigured("withheld record"),
    };
  const fixture = await readHttpFixture(pool, baseUrl, legacyRoot);

  let published: HttpCheck;
  let legacy: HttpCheck;
  if (!fixture.served) {
    published = nothingToProve(
      "public feed address",
      "the target serves no published version",
    );
    legacy = nothingToProve(
      "legacy digit address",
      "no aliased record serves a version",
    );
  } else {
    const target = fixture.served;
    const result = await read(target.url, timeoutMs);
    published = assertPublished(
      result,
      target,
      "public feed address",
      publicCacheControl,
    );
    legacy = fixture.aliased
      ? assertPublished(
          await read(fixture.aliased.url, timeoutMs),
          fixture.aliased.target,
          "legacy digit address",
          legacyCacheControl,
        )
      : nothingToProve(
          "legacy digit address",
          "no migrated number is aliased to a record that currently serves",
        );
  }

  let missing: HttpCheck;
  if (!fixture.unpublished) {
    missing = nothingToProve(
      "miss shape",
      "every record in the target has a pointer",
    );
  } else {
    const result = await read(fixture.unpublished.url, timeoutMs);
    const cacheless = result.ok && result.cache === publicMissCacheControl;
    missing =
      result.ok && result.status === 404 && cacheless
        ? {
            state: "verified",
            blocking: false,
            proved:
              "a record with no version answers 404 with no-store, so an unpublished feed is never served from a cache",
            url: fixture.unpublished.url,
            status: result.status,
          }
        : {
            state: "failed",
            blocking: true,
            proved: result.ok
              ? `an unpublished record answered ${result.status} with cache-control ${result.cache ?? "absent"}`
              : result.error,
            url: fixture.unpublished.url,
            status: result.ok ? result.status : null,
          };
  }

  let withheld: HttpCheck;
  if (!fixture.withheld) {
    withheld = nothingToProve(
      "withheld record",
      "no pointer in the target is withheld by the read gate",
    );
  } else {
    const result = await read(fixture.withheld.url, timeoutMs);
    const cacheless = result.ok && result.cache === publicMissCacheControl;
    withheld =
      result.ok && result.status === 404 && cacheless
        ? {
            state: "verified",
            blocking: false,
            proved:
              "a record the read gate withholds answers 404 with no-store, so a takedown or a disabled owner is respected over HTTP",
            url: fixture.withheld.url,
            status: result.status,
          }
        : {
            state: "failed",
            blocking: true,
            proved: result.ok
              ? `a withheld record answered ${result.status} with cache-control ${result.cache ?? "absent"}`
              : result.error,
            url: fixture.withheld.url,
            status: result.ok ? result.status : null,
          };
  }

  let legacyMissing: HttpCheck;
  if (!fixture.legacyUnpublished) {
    legacyMissing = nothingToProve(
      "legacy digit miss shape",
      "no unaliased number in the probe range is free of a legacy file",
    );
  } else {
    const result = await read(fixture.legacyUnpublished.url, timeoutMs);
    // E1-F3 fix (2026-12-04): the digit miss now carries `no-store` itself —
    // a shared cache must never keep an answer that can become a takedown —
    // so that exact header is the verified shape, not a bare absence.
    legacyMissing =
      result.ok && result.status === 404 && result.cache === "no-store"
        ? {
            state: "verified",
            blocking: false,
            proved: `the digit address of an unaliased number with no file answers 404 with cache-control no-store`,
            url: fixture.legacyUnpublished.url,
            status: result.status,
          }
        : {
            state: "failed",
            blocking: true,
            proved: result.ok
              ? `the digit address of an unaliased number answered ${result.status} with cache-control ${result.cache ?? "absent"}`
              : result.error,
            url: fixture.legacyUnpublished.url,
            status: result.ok ? result.status : null,
          };
  }

  return {
    baseUrl,
    public: published,
    legacy,
    missing,
    legacyMissing,
    withheld,
  };
}

function assertPublished(
  result: Awaited<ReturnType<typeof read>>,
  target: HttpTarget,
  what: string,
  cacheControl: string,
): HttpCheck {
  const url = target.url;
  if (!result.ok)
    return {
      state: "failed",
      blocking: true,
      proved: result.error,
      url,
      status: null,
    };
  if (result.status !== 200)
    return {
      state: "failed",
      blocking: true,
      proved: `the ${what} answered ${result.status} instead of 200`,
      url,
      status: result.status,
    };
  if (result.type !== publicContentType)
    return {
      state: "failed",
      blocking: true,
      proved: `the ${what} answered with content-type ${result.type ?? "absent"} instead of ${publicContentType}`,
      url,
      status: result.status,
    };
  if (result.cache !== cacheControl)
    return {
      state: "failed",
      blocking: true,
      proved: `the ${what} answered with cache-control ${result.cache ?? "absent"} instead of ${cacheControl}`,
      url,
      status: result.status,
    };
  if (result.body.byteLength !== target.byteSize)
    return {
      state: "failed",
      blocking: true,
      proved: `the ${what} returned ${result.body.byteLength} bytes but the version row records ${target.byteSize}`,
      url,
      status: result.status,
    };
  if (sha256(result.body) !== target.sha256)
    return {
      state: "failed",
      blocking: true,
      proved: `the ${what} returned bytes whose digest is not the version row's`,
      url,
      status: result.status,
    };
  return {
    state: "verified",
    blocking: false,
    proved: `the ${what} answered 200 with ${publicContentType}, ${cacheControl} and the version's exact bytes`,
    url,
    status: result.status,
  };
}

// ---------------------------------------------------------------------------
// One check
// ---------------------------------------------------------------------------

export type CutoverOptions = {
  /** In-process test schema only; never read from the environment. */
  searchPath?: string;
  /** Overrides `CUTOVER_BASE_URL`, so a test can point it at a local server. */
  baseUrl?: string;
  /** In-process test hook for the HTTP timeout. */
  httpTimeoutMs?: number;
};

/**
 * Compares the frozen copy with the target and runs the go-live checks. It
 * refuses to guess: an unreadable copy, a missing database configuration or a base
 * URL that is not http(s) throws before anything is compared.
 */
export async function runCutoverCheck(
  env: Record<string, string | undefined> = process.env,
  options: CutoverOptions = {},
): Promise<CutoverReport> {
  const startedAt = new Date();
  const source = legacyDatabasePath(env);
  const rawBaseUrl = options.baseUrl ?? env.CUTOVER_BASE_URL?.trim();
  let baseUrl: string | null = null;
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (!["http:", "https:"].includes(parsed.protocol))
        throw new Error("not http");
      baseUrl = parsed.toString().replace(/\/$/, "");
    } catch {
      throw new CutoverError(
        "invalid_input",
        "CUTOVER_BASE_URL must be an http(s) URL; nothing was compared.",
      );
    }
  }

  let snapshot: LegacySnapshot;
  try {
    snapshot = await readLegacyDatabase(source);
  } catch (error) {
    throw new CutoverError(
      "unreadable",
      error instanceof LegacyDatabaseError
        ? error.message
        : `the legacy database could not be read: ${source}`,
    );
  }

  const config = readPostgresConfig(env, "migration", {
    searchPath: options.searchPath,
  });
  const pool = createPostgresPool(config);
  try {
    const run = (
      await pool.query<{ id: string; state: string; finished_at: Date | null }>(
        `SELECT id, state, finished_at FROM migration_runs
          WHERE source_sha256 = $1 ORDER BY started_at DESC LIMIT 1`,
        [snapshot.sha256],
      )
    ).rows[0];

    const index = legacyIndex(snapshot);
    const plan = planLegacyImport(snapshot, index, source);
    const differences = await compareCopy(
      pool,
      snapshot,
      index,
      plan,
      legacyGeofeedRoot(env),
    );
    if (!run)
      differences.unshift({
        kind: "import_run",
        blocking: true,
        table: "Target",
        id: snapshot.sha256.slice(0, 12),
        detail:
          "this exact copy has never been imported into the target (no migration_runs row carries its digest)",
      });
    else if (run.state !== "succeeded")
      differences.unshift({
        kind: "import_run",
        blocking: true,
        table: "Target",
        id: run.id,
        detail: `the import of this copy finished ${run.state}`,
      });
    differences.sort(compareDifferences);

    const login = await checkLogin(pool, env);
    const mfa = await checkMfa(pool, env, login.email);
    const isolation = await checkIsolation(
      pool,
      accountExpectations(index, plan, await retiredNumbers(pool)),
    );
    const takedown = await checkTakedown(pool);
    const http = await checkHttp(
      pool,
      baseUrl,
      options.httpTimeoutMs ?? 10_000,
      legacyGeofeedRoot(env),
    );

    const counts = {
      blocking: differences.filter((row) => row.blocking).length,
      informational: differences.filter((row) => !row.blocking).length,
      byKind: Object.fromEntries(
        cutoverDifferenceKinds.map((kind) => [kind, 0]),
      ) as Record<CutoverDifferenceKind, number>,
    };
    for (const row of differences) counts.byKind[row.kind] += 1;

    const checks = { database: { login, mfa, isolation, takedown }, http };
    const blocked =
      counts.blocking > 0 ||
      [
        login,
        mfa,
        isolation,
        takedown,
        http.public,
        http.legacy,
        http.missing,
        http.legacyMissing,
        http.withheld,
      ].some((check) => check.blocking);

    const finishedAt = new Date();
    return {
      schemaVersion: cutoverSchemaVersion,
      state: blocked ? "failed" : "succeeded",
      source: {
        path: source,
        sha256: snapshot.sha256,
        sidecars: snapshot.sidecars,
      },
      checkedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      importRun: {
        id: run?.id ?? null,
        state: run?.state ?? null,
        finishedAt: run?.finished_at?.toISOString() ?? null,
      },
      counts,
      differences,
      checks,
      notes: [...cutoverNotes],
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** The bytes written to stdout and to `CUTOVER_REPORT_PATH`. */
export function serializeCutoverReport(report: CutoverReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
