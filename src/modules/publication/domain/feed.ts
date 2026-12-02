// Publication domain rules: what a feed line prints, and the anonymous public
// feed. Pure functions and shapes only: no HTTP, ORM, filesystem or session
// access. Visibility is decided by the store's SQL, never here.

// Commas and line breaks would change the column or the row count of a file that
// has neither quoting nor escaping. A lone carriage return counts as a break: a
// strict CSV reader reads `a\rb` as two lines, which is exactly the corruption
// this function exists to prevent. Generation cleans every field it writes, and
// `printedLocation` cleans the fields it prints with the same function, so the
// inspector card's line can never differ from the file's.
export const clean = (value: string): string => value.replace(/[,\r\n]/g, "");

/**
 * A prefix's location as the database stores it: its country or region and
 * subdivision codes, the names of the owner's city and zipcode rows it points
 * at, and whether an ISO 3166 sync retired the country or region or the
 * subdivision (epic 10).
 */
export type StoredLocation = {
  countryCode: string;
  subdivisionCode: string | null;
  city: string | null;
  postal: string | null;
  countryRetired: boolean;
  subdivisionRetired: boolean;
};

/** The four location columns of a feed line, the ones after its prefix. */
export type PrintedLocation = {
  countryCode: string;
  /** `US-CA` shape. */
  region: string;
  city: string;
  postal: string;
};

/**
 * What a feed line prints for a stored location. This is the one rule: feed
 * generation (`PostgresFeedSource`, read by the worker and the pending diff)
 * and the inspector card (`stripPrefixViewOf`) both print through it.
 *
 * - A retired country or region prints all four columns empty, city and
 *   zipcode too: that is RFC 8805's explicit "do not geolocate".
 * - A retired subdivision prints an empty region; the country or region, city
 *   and zipcode print as stored.
 * - Otherwise the region is the country or region and the subdivision, `US-CA`,
 *   or empty without a subdivision.
 *
 * The prefix keeps its codes either way, so a restore prints them again. Every
 * column is cleaned (`clean`).
 */
export function printedLocation(stored: StoredLocation): PrintedLocation {
  if (stored.countryRetired)
    return { countryCode: "", region: "", city: "", postal: "" };
  return {
    countryCode: clean(stored.countryCode),
    region:
      stored.subdivisionCode && !stored.subdivisionRetired
        ? clean(`${stored.countryCode}-${stored.subdivisionCode}`)
        : "",
    city: clean(stored.city ?? ""),
    postal: clean(stored.postal ?? ""),
  };
}

// The public id is `f_` plus a lowercase UUID, the same shape the database
// CHECK enforces on `user_asns.public_id`. Matching is exact: no trimming, no
// case folding, no braces — anything else could name a different row than the
// one the database would accept.
const publicIdPattern =
  /^f_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * How many published versions a record keeps: the pointed version plus the four
 * newest others (FR18). Older ones are not deleted — they are marked `deleting`,
 * which takes them out of the list and out of restore; physical GC is Epic 6's.
 */
export const feedHistoryLimit = 5;

export type PublicationFailureCode = "invalid_request" | "not_found";

export class PublicationFailure extends Error {
  constructor(readonly code: PublicationFailureCode) {
    super(`Publication ${code}.`);
    this.name = "PublicationFailure";
  }
}

// What a hit needs in order to serve bytes: the immutable version's id. The
// digest and counts are carried for later publication steps (verification, the
// version list); the reader itself serves the file untransformed.
export type PublishedFeed = {
  versionId: string;
  contentSha256: string;
  byteSize: number;
  lineCount: number;
};

export type PublicFeedMiss = {
  code: "not_found";
  message: string;
};

/**
 * One body for every miss — unknown id, never published, disabled owner,
 * soft-deleted owner, soft-deleted ASN, blocked ASN, pointer to a version that
 * is not `successful`. Callers must not add detail: a distinguishable answer
 * would turn the public path into an existence oracle.
 */
export function feedNotFound(): PublicFeedMiss {
  return {
    code: "not_found",
    message: "No feed is published at this address.",
  };
}

// The dynamic segment serves two readers, so one pure predicate decides which
// one: only an `f_` prefix names a public feed id. Everything else — all-digit
// AS numbers and any other malformed segment — stays with the legacy reader, so
// its published answers (including its own 400 body) are frozen.
export function isPublicFeedSegment(value: string): boolean {
  return value.startsWith("f_");
}

export function parsePublicFeedId(value: string): string {
  if (!publicIdPattern.test(value))
    throw new PublicationFailure("invalid_request");
  return value;
}

/**
 * What the legacy digit address may serve for one AS number (FR22). The store
 * still tells three empty answers apart: `unknown` means no record carries the
 * number, `file` means no alias exists but at least one record still passes the
 * public gate, and `hidden` means PostgreSQL manages the number and nothing of it
 * may be served. Since the SQLite-era files stopped being served (2026-11-21)
 * the reader answers all three with the same frozen 404.
 *
 * `version` is the migrated case: an alias names one record, so the address
 * serves that record's current pointer — never the bytes of any same-number
 * record added later. A gate failure is not modelled here: the reader turns one
 * into its own frozen 503.
 */
export type LegacyFeedAddress =
  | { kind: "unknown" }
  | { kind: "file" }
  | { kind: "hidden" }
  | { kind: "version"; versionId: string; byteSize: number };

// `user_asns.as_number` is int8 CHECKed to 1..4294967295, so anything outside
// that range cannot name a row and must not cost a database round trip.
const asNumberMax = 4294967295;

/**
 * The AS number a legacy digit address names, or `null` when the value cannot
 * name any record (`0`, a non-digit segment, or a value beyond the column's
 * range). Leading zeros are normalized on purpose: `064500` and `64500` are the
 * same AS number, and treating the padded form as unknown would let one extra
 * character reach a different answer for a number a takedown already hid.
 */
export function parseLegacyAsNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber) || asNumber < 1 || asNumber > asNumberMax)
    return null;
  return asNumber;
}

// The link a user hands out. Kept next to the parser so the segment name and
// the accepted shape cannot drift apart between the UI and the route.
export function publicFeedPath(publicId: string): string {
  return `/geofeed/${publicId}/geofeed.csv`;
}

/**
 * One retained version as its owner sees it: the row, not the bytes. `current`
 * marks the one `feed_pointers` names; at most one row of a record carries it.
 */
export type FeedVersionSummary = {
  id: string;
  version: number;
  createdAt: Date;
  lineCount: number;
  current: boolean;
};

/**
 * A restore names its target in the path and nowhere else. The body must be an
 * empty object, so no second client-supplied value can disagree with the path
 * and a cross-site form has nothing to smuggle through a write.
 */
export function parseFeedRestoreRequest(body: Record<string, unknown>): void {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new PublicationFailure("invalid_request");
  if (Object.keys(body).length !== 0)
    throw new PublicationFailure("invalid_request");
}
