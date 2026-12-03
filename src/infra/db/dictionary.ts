import type { PostgresIdentityStore } from "./identity-store";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  changeCount,
  compareVersions,
  dictionaryDiff,
  diffDigest,
  DictionaryFailure,
  needsConfirmation,
  upstreamBudgetMs,
  verifyApplyRequest,
  type ApplyRequest,
  type DictionaryDiff,
  type DictionaryEntry,
  type DictionarySnapshot,
} from "../../modules/catalog/domain/dictionary";
import type {
  AffectedRecords,
  CodeUsage,
  DictionaryCheck,
  DictionaryState,
  DictionaryStore,
  DictionarySync,
  IsoCodesReleases,
} from "../../modules/catalog/ports/dictionary";
import { dictionaryLockExclusive } from "./dictionary-lock";
import { insertCountries, insertSubdivisions } from "./location-seed";

/** The audit row of one apply: `{before, after, changed}`. */
export const dictionarySyncAuditAction = "location_dictionary_sync";

type StateRow = { version: string; syncedAt: Date; syncedBy: string };

/** One dictionary row as the snapshot reads it: `[code, name, retired]`. */
type SnapshotRowEntry = [string, string, boolean];

type SnapshotRow = {
  version: string | null;
  countries: SnapshotRowEntry[];
  subdivisions: SnapshotRowEntry[];
};

type UsageRow = {
  source: "prefixes" | "cities" | "zipcodes";
  country_code: string;
  subdivision_code: string | null;
  n: number;
  routed: number;
};

/** The newest sync row and the email of the admin who applied it. */
async function latestSync(tx: IdentityTransaction): Promise<DictionaryState> {
  const row = (
    await tx.query<StateRow>(
      `SELECT s.version, s.synced_at AS "syncedAt", u.email AS "syncedBy"
         FROM location_dictionary_syncs s JOIN users u ON u.id = s.synced_by
        ORDER BY s.synced_at DESC, s.id DESC
        LIMIT 1`,
    )
  ).rows[0];
  return row
    ? { version: row.version, syncedAt: row.syncedAt, syncedBy: row.syncedBy }
    : { version: null, syncedAt: null, syncedBy: null };
}

/**
 * Refuses check and apply while either public dictionary table is still empty
 * (`npm run locations:seed` has not run): otherwise a sync would write an
 * iso-codes version onto an incomplete catalog missing `XK` and lower-level
 * subdivisions, and running `locations:seed` afterward would re-introduce
 * retired non-ISO codes.
 */
async function requireSeeded(tx: IdentityTransaction): Promise<void> {
  const row = (
    await tx.query<{ seeded: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM countries)
          AND EXISTS (SELECT 1 FROM subdivisions) AS seeded`,
    )
  ).rows[0];
  if (!row.seeded) throw new DictionaryFailure("not_seeded");
}

/**
 * The dictionary as a diff needs it, in one statement and therefore one
 * snapshot: a check takes no lock, and two statements could straddle another
 * admin's apply. The version is the newest sync row's; every subdivision is
 * read in its ISO form, `XX-` and the stored code, and every row with its name
 * and whether it is retired.
 */
async function readSnapshot(
  tx: IdentityTransaction,
): Promise<{ recorded: string | null; dictionary: DictionarySnapshot }> {
  const row = (
    await tx.query<SnapshotRow>(
      `SELECT
         (SELECT version FROM location_dictionary_syncs
           ORDER BY synced_at DESC, id DESC LIMIT 1) AS version,
         (SELECT coalesce(json_agg(json_build_array(code, name, retired_at IS NOT NULL)
                                   ORDER BY code), '[]'::json)
            FROM countries) AS countries,
         (SELECT coalesce(json_agg(json_build_array(country_code || '-' || code, name, retired_at IS NOT NULL)
                                   ORDER BY country_code, code), '[]'::json)
            FROM subdivisions) AS subdivisions`,
    )
  ).rows[0];
  const entry = ([code, name, retired]: SnapshotRowEntry) => ({
    code,
    name,
    retired,
  });
  return {
    recorded: row.version,
    dictionary: {
      countries: row.countries.map(entry),
      subdivisions: row.subdivisions.map(entry),
    },
  };
}

/**
 * Every prefix, city and zipcode row in the given countries, grouped by the
 * code it names. `n` filters on nothing, neither route state nor the record's
 * deletion: it is the plain number of rows that reference a code. `routed`
 * counts the prefixes among them that a feed prints, route active in a record
 * that is not deleted: exactly the prefixes `bumpRecords` matches.
 */
const usageSql = `
  SELECT source, country_code, subdivision_code, count(*)::int AS n,
         (count(*) FILTER (WHERE routed))::int AS routed
    FROM (SELECT 'prefixes' AS source, p.country_code, p.subdivision_code,
                 p.route_active AND r.deleted_at IS NULL AS routed
            FROM prefixes p JOIN user_asns r ON r.id = p.user_asn_id
          UNION ALL
          SELECT 'cities', country_code, subdivision_code, false FROM cities
          UNION ALL
          SELECT 'zipcodes', country_code, subdivision_code, false FROM zipcodes) used
   WHERE country_code = ANY($1::text[])
   GROUP BY source, country_code, subdivision_code`;

const unused = (): CodeUsage => ({
  prefixes: 0,
  routed: 0,
  cities: 0,
  zipcodes: 0,
});

/**
 * How many rows use each code a diff would retire, from one grouped statement
 * over the countries the retirements touch. A retired country adds up every row
 * in it, whatever its subdivision; a retired subdivision only the rows that name
 * it. Information for the operator only, never part of the digest.
 */
async function retiringUsage(
  tx: IdentityTransaction,
  diff: DictionaryDiff,
): Promise<(code: string) => CodeUsage> {
  const countries = new Set([
    ...diff.countries.retired.map(({ code }) => code),
    ...diff.subdivisions.retired.map(({ code }) => code.slice(0, 2)),
  ]);
  const usage = new Map<string, CodeUsage>();
  if (countries.size > 0) {
    const rows = (await tx.query<UsageRow>(usageSql, [[...countries]])).rows;
    const add = (code: string, row: UsageRow) => {
      const counts = usage.get(code) ?? unused();
      counts[row.source] += row.n;
      counts.routed += row.routed;
      usage.set(code, counts);
    };
    for (const row of rows) {
      add(row.country_code, row);
      if (row.subdivision_code !== null)
        add(`${row.country_code}-${row.subdivision_code}`, row);
    }
  }
  return (code) => usage.get(code) ?? unused();
}

/** A release older than the dictionary's is never applied: nothing to preview. */
const nothingFrom = (version: string): DictionaryDiff => ({
  version,
  countries: { added: [], renamed: [], retired: [], restored: [] },
  subdivisions: { added: [], retired: [], restored: [] },
});

const olderThan = (version: string, recorded: string | null): boolean =>
  recorded !== null && compareVersions(version, recorded) < 0;

// A retirement only updates a row that is still valid and a restore only one
// that is still retired, and the caller holds each row count to the diff's.
// Under the writers' lock nothing else changes the dictionary, so a mismatch is
// a defect, and throwing rolls the whole apply back.
const retireCountries = `
  UPDATE countries SET retired_at = $2::timestamptz
   WHERE code = ANY($1::text[]) AND retired_at IS NULL`;
const restoreCountries = `
  UPDATE countries SET retired_at = NULL
   WHERE code = ANY($1::text[]) AND retired_at IS NOT NULL`;
const retireSubdivisions = `
  UPDATE subdivisions s SET retired_at = $3::timestamptz
    FROM unnest($1::text[], $2::text[]) AS r(country_code, code)
   WHERE s.country_code = r.country_code AND s.code = r.code
     AND s.retired_at IS NULL`;
const restoreSubdivisions = `
  UPDATE subdivisions s SET retired_at = NULL
    FROM unnest($1::text[], $2::text[]) AS r(country_code, code)
   WHERE s.country_code = r.country_code AND s.code = r.code
     AND s.retired_at IS NOT NULL`;

/*
 * Every live record that prints a code whose status the apply changes: a
 * record that is not deleted, with a prefix still routed that names a retired
 * or restored country, or a retired or restored (country, subdivision) pair.
 * The bump and the check's count of the records it would bump share this one
 * predicate, so the number the page shows is the bump's own.
 */
const changedRecords = `
  deleted_at IS NULL
     AND id IN (SELECT p.user_asn_id
                  FROM prefixes p
                 WHERE p.route_active
                   AND (p.country_code = ANY($1::text[])
                        OR (p.country_code, p.subdivision_code) IN (
                             SELECT * FROM unnest($2::text[], $3::text[]))))`;

/*
 * Both counters of every record `changedRecords` matches move, exactly like a
 * location edit (`prefixes.ts`), so the change waits in the owner's pending
 * diff until they publish, and a publish already running for the record ends
 * stale. Adds and renames never bump: no feed line prints a name. The apply
 * holds the dictionary lock exclusive (`dictionary-lock.ts`), so no prefix
 * write commits between this statement's read and the apply's commit. The ids
 * it returns are the ones the sync row records.
 */
const bumpRecords = `
  UPDATE user_asns
     SET revision = revision + 1, input_revision = input_revision + 1
   WHERE ${changedRecords}
  RETURNING id`;

/** How many records the bump would move, and how many owners they have. */
const affectedRecords = `
  SELECT count(*)::int AS records, count(DISTINCT user_id)::int AS owners
    FROM user_asns
   WHERE ${changedRecords}`;

const codes = (entries: readonly DictionaryEntry[]) =>
  entries.map(({ code }) => code);

/** A subdivision as its table keys it: the country and the part after `XX-`. */
const subdivisionKeys = (entries: readonly DictionaryEntry[]) => [
  entries.map(({ code }) => code.slice(0, 2)),
  entries.map(({ code }) => code.slice(3)),
];

/**
 * The bump's three parameters for a diff: the countries it retires or
 * restores, then the (country, subdivision) pairs; null when its status
 * changes are none, and no record can move.
 */
function changedCodes(diff: DictionaryDiff): string[][] | null {
  const countries = [...diff.countries.retired, ...diff.countries.restored];
  const subdivisions = [
    ...diff.subdivisions.retired,
    ...diff.subdivisions.restored,
  ];
  if (countries.length === 0 && subdivisions.length === 0) return null;
  return [codes(countries), ...subdivisionKeys(subdivisions)];
}

/**
 * The records an apply of this diff would bump, counted with the bump's own
 * predicate. Information for the operator only, never part of the digest: a
 * location edit before the apply moves the number, and the apply bumps what
 * holds when it runs.
 */
async function affectedBy(
  tx: IdentityTransaction,
  diff: DictionaryDiff,
): Promise<AffectedRecords> {
  const values = changedCodes(diff);
  if (!values) return { records: 0, owners: 0 };
  return (await tx.query<AffectedRecords>(affectedRecords, values)).rows[0];
}

/**
 * One guarded status write: it must touch exactly as many rows as the diff
 * lists, or it throws and the apply rolls back. An empty list writes nothing.
 */
async function exactly(
  tx: IdentityTransaction,
  sql: string,
  values: unknown[],
  expected: number,
  failure: string,
): Promise<number> {
  if (expected === 0) return 0;
  const { rowCount } = await tx.query(sql, values);
  if (rowCount !== expected) throw new Error(failure);
  return expected;
}

/**
 * Platform-admin sync of the public country and subdivision dictionary to the
 * official iso-codes releases (epic 10, stories 1 and 2). Every database step
 * runs in the identity store's authorized transaction with `administrative:
 * true`, so the admin capability is re-checked from the users row each time;
 * the download always happens between transactions, never inside one, and only
 * after that check has passed.
 */
export class PostgresDictionary implements DictionaryStore {
  constructor(
    private readonly identity: PostgresIdentityStore,
    // A factory, so the page's read of the version never needs the upstream
    // configured, and an unauthorized caller cannot learn that it is not:
    // authority precedes configuration.
    private readonly releases: () => IsoCodesReleases,
  ) {}

  state(token: string): Promise<DictionaryState> {
    return this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      latestSync(tx),
    );
  }

  async check(token: string): Promise<DictionaryCheck> {
    // The capability and seeded check first: nobody else ever causes a
    // download, and an unseeded dictionary stops before hitting upstream.
    await this.identity.authorizedRead(
      token,
      { administrative: true },
      async (tx) => {
        await requireSeeded(tx);
      },
    );
    const releases = this.releases();
    const signal = AbortSignal.timeout(upstreamBudgetMs);
    const release = await releases.release(
      await releases.latest(signal),
      signal,
    );
    return this.identity.authorizedRead(
      token,
      { administrative: true },
      async (tx) => {
        const { recorded, dictionary } = await readSnapshot(tx);
        if (
          dictionary.countries.length === 0 ||
          dictionary.subdivisions.length === 0
        )
          throw new DictionaryFailure("not_seeded");
        // A newest tag older than the version the dictionary already follows
        // (a retracted tag, a lagging mirror) offers nothing to apply: an apply
        // of it would be refused, so the check says the dictionary is current.
        const diff = olderThan(release.version, recorded)
          ? nothingFrom(release.version)
          : dictionaryDiff(release, dictionary);
        const usage = await retiringUsage(tx, diff);
        const retiring = (entries: DictionaryEntry[]) =>
          entries.map((entry) => ({ ...entry, ...usage(entry.code) }));
        return {
          version: diff.version,
          countries: {
            ...diff.countries,
            retired: retiring(diff.countries.retired),
          },
          subdivisions: {
            ...diff.subdivisions,
            retired: retiring(diff.subdivisions.retired),
          },
          digest: diffDigest(diff),
          upToDate: changeCount(diff) === 0,
          affected: await affectedBy(tx, diff),
          needsConfirmation: needsConfirmation(diff, dictionary),
        };
      },
    );
  }

  async apply(token: string, request: ApplyRequest): Promise<DictionarySync> {
    // The capability, seeded-dictionary check, and the cheap refusal of a
    // release older than the one the dictionary follows, before anything is
    // downloaded.
    const recorded = await this.identity.authorizedRead(
      token,
      { administrative: true },
      async (tx) => {
        await requireSeeded(tx);
        return (await latestSync(tx)).version;
      },
    );
    if (olderThan(request.version, recorded))
      throw new DictionaryFailure("stale_preview");
    // The previewed release again, outside every transaction: a preview is
    // never trusted to describe a release, only to name one.
    const release = await this.releases().release(
      request.version,
      AbortSignal.timeout(upstreamBudgetMs),
    );
    // The store writes this audit row after the callback, in the same
    // transaction; every refusal below throws, so it rolls back with nothing
    // written, the audit row included.
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: dictionarySyncAuditAction,
    };
    return this.identity.authorizedWrite(
      token,
      { administrative: true, audit },
      async (tx, actor) => {
        // Every write that can move a routed prefix onto or off a code holds
        // the dictionary lock shared until it commits (`dictionary-lock.ts`).
        // Taking it exclusive before anything else waits for the writes in
        // flight and holds off the ones that start later, so the bump below
        // covers every record that prints a changed code when this commits.
        await tx.query(dictionaryLockExclusive);
        // One dictionary writer at a time: the mode conflicts with itself and
        // with every INSERT/UPDATE/DELETE (the seed's included), while reads and
        // the foreign-key checks of cities, zipcodes and prefixes go on.
        await tx.query(
          "LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE",
        );
        const current = await readSnapshot(tx);
        if (
          current.dictionary.countries.length === 0 ||
          current.dictionary.subdivisions.length === 0
        )
          throw new DictionaryFailure("not_seeded");
        if (olderThan(request.version, current.recorded))
          throw new DictionaryFailure("stale_preview");
        const diff = dictionaryDiff(release, current.dictionary);
        if (diffDigest(diff) !== request.digest)
          throw new DictionaryFailure("stale_preview");
        // The digest pins what is written; the counts pin what the page
        // showed, and the confirmation that a large retirement was read.
        verifyApplyRequest(diff, current.dictionary, request);
        const changed = changeCount(diff);
        if (changed === 0) throw new DictionaryFailure("up_to_date");
        // One instant for the whole apply, read under the lock: the sync row's
        // time, and the retirement time of every code it retires. It travels as
        // text, so it comes back to the database with every digit.
        const at = (
          await tx.query<{ at: string }>("SELECT clock_timestamp()::text AS at")
        ).rows[0].at;

        // Countries first: a subdivision of a country added here needs its row.
        const countriesAdded = await insertCountries(tx, diff.countries.added);
        if (countriesAdded !== diff.countries.added.length)
          throw new Error("A country to add already existed under the lock.");
        if (diff.countries.renamed.length > 0) {
          // Guarded on the name the diff was computed from, so a rename can only
          // ever replace the name that was previewed.
          const renamed = await tx.query(
            `UPDATE countries c SET name = r.name
               FROM unnest($1::text[], $2::text[], $3::text[]) AS r(code, previous, name)
              WHERE c.code = r.code AND c.name = r.previous`,
            [
              diff.countries.renamed.map((entry) => entry.code),
              diff.countries.renamed.map((entry) => entry.from),
              diff.countries.renamed.map((entry) => entry.to),
            ],
          );
          if (renamed.rowCount !== diff.countries.renamed.length)
            throw new Error("A country to rename moved under the lock.");
        }
        // A subdivision is stored as its country and the part after `XX-`.
        const subdivisionsAdded = await insertSubdivisions(
          tx,
          diff.subdivisions.added.map(({ code, name }) => ({
            countryCode: code.slice(0, 2),
            code: code.slice(3),
            name,
          })),
        );
        if (subdivisionsAdded !== diff.subdivisions.added.length)
          throw new Error(
            "A subdivision to add already existed under the lock.",
          );

        // Only the status moves: the rows, their names and every reference to
        // them stay, and nothing replaces a retired code.
        const { countries, subdivisions } = diff;
        const countriesRestored = await exactly(
          tx,
          restoreCountries,
          [codes(countries.restored)],
          countries.restored.length,
          "A country to restore moved under the lock.",
        );
        const countriesRetired = await exactly(
          tx,
          retireCountries,
          [codes(countries.retired), at],
          countries.retired.length,
          "A country to retire moved under the lock.",
        );
        const subdivisionsRestored = await exactly(
          tx,
          restoreSubdivisions,
          subdivisionKeys(subdivisions.restored),
          subdivisions.restored.length,
          "A subdivision to restore moved under the lock.",
        );
        const subdivisionsRetired = await exactly(
          tx,
          retireSubdivisions,
          [...subdivisionKeys(subdivisions.retired), at],
          subdivisions.retired.length,
          "A subdivision to retire moved under the lock.",
        );
        const changing = changedCodes(diff);
        const bumped = changing
          ? (await tx.query<{ id: string }>(bumpRecords, changing)).rows
              .map(({ id }) => id)
              .sort()
          : [];

        // The counts, and which codes moved and which records the bump took,
        // each list sorted: the codes by code as the diff lists them, the
        // records by id.
        const row = (
          await tx.query<{ syncedAt: Date }>(
            `INSERT INTO location_dictionary_syncs
               (version, synced_by, synced_at, countries_added, countries_renamed, subdivisions_added,
                countries_retired, countries_restored, subdivisions_retired, subdivisions_restored,
                countries_retired_codes, countries_restored_codes,
                subdivisions_retired_codes, subdivisions_restored_codes, bumped_record_ids)
             VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9, $10,
                     $11::text[], $12::text[], $13::text[], $14::text[], $15::uuid[])
             RETURNING synced_at AS "syncedAt"`,
            [
              request.version,
              actor.user.id,
              at,
              countriesAdded,
              countries.renamed.length,
              subdivisionsAdded,
              countriesRetired,
              countriesRestored,
              subdivisionsRetired,
              subdivisionsRestored,
              codes(countries.retired),
              codes(countries.restored),
              codes(subdivisions.retired),
              codes(subdivisions.restored),
              bumped,
            ],
          )
        ).rows[0];
        // Both versions and how many entries moved; the sync row has the rest.
        audit.metadata = {
          before: current.recorded,
          after: request.version,
          changed,
        };
        return {
          version: request.version,
          syncedAt: row.syncedAt,
          countriesAdded,
          countriesRenamed: countries.renamed.length,
          subdivisionsAdded,
          countriesRetired,
          countriesRestored,
          subdivisionsRetired,
          subdivisionsRestored,
          recordsBumped: bumped.length,
        };
      },
    );
  }
}
