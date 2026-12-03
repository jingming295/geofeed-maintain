import type {
  ApplyRequest,
  DictionaryDiff,
  DictionaryEntry,
  IsoRelease,
} from "../domain/dictionary";

/**
 * The one network edge of the dictionary sync: the official Debian iso-codes
 * releases. Only the adapter knows where they live (server configuration,
 * never request input). An adapter that cannot read an answer within the
 * caller's signal throws `DictionaryFailure("upstream_unavailable")`; one that
 * reads an answer that does not pass validation throws `invalid_release`. It
 * never returns part of a release.
 */
export interface IsoCodesReleases {
  /** The newest official release's version ("4.20.1"), from the repository's tags. */
  latest(signal: AbortSignal): Promise<string>;
  /** Both ISO 3166 files at that version's tag, validated as one release. */
  release(version: string, signal: AbortSignal): Promise<IsoRelease>;
}

/**
 * Which release the dictionary follows, and who applied it when; all three are
 * `null` while the dictionary was never synced (it then still holds the bundled
 * GeoNames snapshot).
 */
export type DictionaryState = {
  version: string | null;
  syncedAt: Date | null;
  /** The email of the platform admin who applied the newest sync. */
  syncedBy: string | null;
};

/**
 * How many rows reference a code: every prefix, city and zipcode row that names
 * it, whatever its route state or its record's deletion, so the numbers match a
 * plain count in the database. A country counts every row in it, whatever its
 * subdivision. `routed` is how many of those prefixes a feed prints: route
 * active, in a record that is not deleted, which is exactly what an apply's
 * bump matches.
 */
export type CodeUsage = {
  prefixes: number;
  routed: number;
  cities: number;
  zipcodes: number;
};

/** A code a sync would retire, and the rows that use it. */
export type RetiringEntry = DictionaryEntry & CodeUsage;

/** One side of a diff, with the usage of every code it would retire. */
type WithUsage<T extends { retired: DictionaryEntry[] }> = Omit<
  T,
  "retired"
> & { retired: RetiringEntry[] };

/**
 * The live records an apply would give a pending change, and how many owners
 * they belong to: the records its bump matches (a routed prefix on a code it
 * retires or restores, in a record that is not deleted).
 */
export type AffectedRecords = { records: number; owners: number };

/**
 * What a check found: the diff between the newest release and the dictionary
 * as it is now, and the digest an apply has to carry back. `upToDate` is an
 * empty diff; nothing was written either way. The usage of each code to retire,
 * the ISO name of a restored subdivision, the records the apply would bump and
 * whether it needs the operator's confirmation are information only, outside
 * the digest: a location edit between the check and the apply changes the
 * numbers, not what the apply writes.
 */
export type DictionaryCheck = {
  version: string;
  countries: WithUsage<DictionaryDiff["countries"]>;
  subdivisions: WithUsage<DictionaryDiff["subdivisions"]>;
  digest: string;
  upToDate: boolean;
  affected: AffectedRecords;
  needsConfirmation: boolean;
};

/**
 * What one apply wrote, as its sync row records it, and how many live records
 * it gave a pending change. The row also keeps which codes it retired and
 * restored and which records it bumped.
 */
export type DictionarySync = {
  version: string;
  syncedAt: Date;
  countriesAdded: number;
  countriesRenamed: number;
  subdivisionsAdded: number;
  countriesRetired: number;
  countriesRestored: number;
  subdivisionsRetired: number;
  subdivisionsRestored: number;
  recordsBumped: number;
};

export interface DictionaryStore {
  /** The newest sync row and its admin's email. Platform admins only. */
  state(token: string): Promise<DictionaryState>;

  /**
   * Downloads and validates the newest official release and previews what a
   * sync would write, with the usage of every code it would retire, the
   * records the apply would bump and whether it needs a confirmation. The
   * admin capability and seeded dictionary check happen before the download, no
   * network call happens inside a transaction, and nothing is ever written.
   */
  check(token: string): Promise<DictionaryCheck>;

  /**
   * Re-downloads the previewed release, then, under the lock that serializes
   * dictionary writers, recomputes the diff and writes it only when its digest
   * is the previewed one, its seven counts are the ones the page sent, and the
   * confirmation is there when the diff needs one: the added and renamed rows,
   * the retired and restored marks, a revision bump of every live record that
   * prints a retired or restored code, one sync row (with the codes and the
   * bumped records) and one `location_dictionary_sync` audit row, in one
   * transaction. An unseeded dictionary throws `not_seeded`; a release older
   * than the one the dictionary follows, a different diff or different counts
   * throw `stale_preview`; an empty diff throws `up_to_date`; a missing
   * confirmation throws `invalid_request`; all of them write nothing.
   */
  apply(token: string, request: ApplyRequest): Promise<DictionarySync>;
}
