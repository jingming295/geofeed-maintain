// Catalog domain rules for refreshing one record's prefixes from the routing
// registry (FR10/FR11). Pure functions only: no HTTP, ORM, network or session
// access. Ownership is decided by the identity layer, never here.

import { createHash } from "node:crypto";
import { parseCidr } from "./prefix";
import { CatalogFailure } from "./user-asn";

/**
 * How recently the registry must have seen a prefix for it to count as routed.
 * The legacy `announced-prefixes` refresh kept exactly the prefixes whose latest
 * timeline ended within the last 48 hours, and deactivation compares the stored
 * rows against that same set, so the window is one constant rather than a literal
 * per caller.
 */
export const syncWindowMs = 48 * 60 * 60 * 1000;

/**
 * The whole upstream conversation for one click, retries and the pauses between
 * them included. A registry that has not answered inside it is unavailable, not
 * slow: the record stays exactly as it was instead of the request hanging on.
 */
export const upstreamBudgetMs = 30_000;

/**
 * How long a zero-active candidate stays actionable (FR12). Long enough that the
 * owner can read the banner and decide, short enough that a stale snapshot cannot
 * be applied much later; a confirmation after it answers `candidate_expired` and
 * asks for a fresh refresh.
 */
export const candidateTtlMs = 10 * 60 * 1000;

// `not_found` covers record ids that are unknown or owned by someone else, and a
// record that was deleted or moderated: the four cases must stay
// indistinguishable. `sync_in_progress` is the single-flight refusal and
// `upstream_unavailable` is every failure of the registry read, including a body
// that cannot be parsed. The two candidate codes are the refusals of a
// confirmation: the snapshot expired, or the record/answer it was built from
// moved since.
export type PrefixSyncFailureCode =
  | "not_found"
  | "sync_in_progress"
  | "upstream_unavailable"
  | "candidate_expired"
  | "stale_candidate";

export class PrefixSyncFailure extends Error {
  constructor(readonly code: PrefixSyncFailureCode) {
    super(`Prefix sync ${code}.`);
    this.name = "PrefixSyncFailure";
  }
}

/**
 * One prefix the registry has seen announced, reduced to the two facts the sync
 * writes. `cidr` is validated text; it is canonical text only where a caller says
 * so (see `planPrefixSync`).
 */
export type AnnouncedPrefix = {
  cidr: string;
  /** When the registry last saw this prefix announced. */
  lastSeenAt: Date;
};

/** One existing row of the record, as the plan sees it. */
export type StoredPrefix = {
  id: string;
  /** Canonical text, as `canonical_cidr::text` renders it. */
  cidr: string;
  routeActive: boolean;
  lastSeenAt: Date | null;
  /** It has a location, so while it is active the feed prints it. */
  located: boolean;
};

/**
 * What one refresh would do: the networks this record does not have yet, the rows
 * whose route state or last-seen time moves, the active rows the registry no
 * longer announces, and how many announced networks are already recorded exactly
 * as they are.
 */
export type PrefixSyncPlan = {
  added: AnnouncedPrefix[];
  refreshed: Array<{ id: string; cidr: string; lastSeenAt: Date }>;
  /**
   * Active rows of this record that the announced set does not contain. They are
   * only ever flipped to `route_active = false`: `last_seen_at` keeps the last
   * sighting and every annotation column stays as it is, so a later announcement
   * revives the same row instead of inserting a second one.
   */
  deactivated: Array<{ id: string; cidr: string }>;
  unchanged: number;
  /**
   * True when a located prefix goes away or comes back: the only thing a refresh
   * writes that a feed is built from, so only then do the record's counters move.
   * A newer sighting, a new prefix and one without a location are in no feed.
   */
  inputMoved: boolean;
};

/**
 * Whether the registry has seen this network announced inside the window. A
 * missing or unreadable instant is never "announced": the sync only ever adds or
 * refreshes what it can prove, and a row it cannot see announced here is
 * deactivated by `planPrefixSync` when the announced set is non-empty.
 */
export function isAnnounced(lastSeenAt: Date | null, now: Date): boolean {
  if (!(lastSeenAt instanceof Date) || Number.isNaN(lastSeenAt.getTime()))
    return false;
  // The registry can round a `now` announcement a few seconds into the future, so
  // only the age is bounded, exactly like the legacy comparison.
  return now.getTime() - lastSeenAt.getTime() <= syncWindowMs;
}

/**
 * One timeline instant as a `Date`. The registry renders UTC without a zone
 * designator, which `Date` would otherwise read as local time; an explicit zone
 * is taken as written and anything unreadable is a malformed answer.
 */
function registryTime(value: unknown): Date {
  if (typeof value !== "string")
    throw new PrefixSyncFailure("upstream_unavailable");
  const zoned = /(?:[zZ]|[+-]\d{2}:\d{2})$/.test(value);
  const parsed = new Date(zoned ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime()))
    throw new PrefixSyncFailure("upstream_unavailable");
  return parsed;
}

/** The CIDR text of one announcement, refused unless the column would accept it. */
function announcedCidr(value: string): string {
  try {
    return parseCidr(value);
  } catch {
    // A body that carries a network PostgreSQL would reject is a malformed
    // answer, not a 400: the caller sent no CIDR at all.
    throw new PrefixSyncFailure("upstream_unavailable");
  }
}

/**
 * Reads one `announced-prefixes` body into the prefixes announced inside the
 * window ending at `now`, following the legacy rules: an entry with no timeline
 * was never seen announced and is dropped, and the *last* timeline is the one that
 * counts. Every entry's network is validated first, so an illegally written CIDR
 * fails the whole answer even when that entry would have been outside the window.
 * A timeline without an end is the registry saying "still announced", so `now` is
 * the freshest fact available; anything else that cannot be read makes the whole
 * answer unusable instead of being silently treated as "nothing is announced",
 * which would look exactly like an ASN that stopped routing.
 */
export function parseAnnouncedPrefixes(
  body: unknown,
  now: Date,
): AnnouncedPrefix[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object")
    throw new PrefixSyncFailure("upstream_unavailable");
  const entries = (data as { prefixes?: unknown }).prefixes;
  if (!Array.isArray(entries))
    throw new PrefixSyncFailure("upstream_unavailable");
  const announced: AnnouncedPrefix[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object")
      throw new PrefixSyncFailure("upstream_unavailable");
    const prefix = (entry as { prefix?: unknown }).prefix;
    if (typeof prefix !== "string")
      throw new PrefixSyncFailure("upstream_unavailable");
    // The network is validated before the timeline decides anything, so an
    // unreadable or misplaced CIDR fails the sync whether or not that entry would
    // have fallen outside the window (Story 4.4: an illegally written answer is
    // never silently dropped).
    const cidr = announcedCidr(prefix);
    const timelines = (entry as { timelines?: unknown }).timelines;
    if (!Array.isArray(timelines) || timelines.length === 0) continue;
    const last = timelines[timelines.length - 1];
    if (!last || typeof last !== "object")
      throw new PrefixSyncFailure("upstream_unavailable");
    const endtime = (last as { endtime?: unknown }).endtime;
    const lastSeenAt =
      endtime === undefined || endtime === null || endtime === ""
        ? now
        : registryTime(endtime);
    if (!isAnnounced(lastSeenAt, now)) continue;
    announced.push({ cidr, lastSeenAt });
  }
  return announced;
}

/**
 * Classifies the announced set against the record's rows. Both sides must be
 * keyed by the database's canonical text: PostgreSQL is the only CIDR
 * canonicalizer in this codebase, so the store casts the registry's text once
 * (`unnest(...)::cidr::text`) before asking this question and the comparison here
 * can be plain equality.
 *
 * Nothing is ever removed. An announced row is added or revived; an active row
 * the registry no longer announces is deactivated, which keeps its annotation for
 * the day the network comes back. The empty announced set is the one exception:
 * "this ASN announces nothing" is indistinguishable from a registry that lost its
 * data, so the decision belongs to the owner — the store records a candidate and
 * waits for a confirmation (Story 4.3) — and this plan changes no row at all.
 */
export function planPrefixSync(
  stored: readonly StoredPrefix[],
  announced: readonly AnnouncedPrefix[],
): PrefixSyncPlan {
  // Two announcements of one network collapse to the latest sighting, so the
  // counts cannot depend on the registry's ordering or on spelling differences
  // that canonicalization merged.
  const latest = new Map<string, Date>();
  for (const { cidr, lastSeenAt } of announced) {
    const seen = latest.get(cidr);
    if (!seen || seen.getTime() < lastSeenAt.getTime())
      latest.set(cidr, lastSeenAt);
  }
  const rows = new Map(stored.map((row) => [row.cidr, row]));
  const plan: PrefixSyncPlan = {
    added: [],
    refreshed: [],
    deactivated: [],
    unchanged: 0,
    inputMoved: false,
  };
  for (const [cidr, lastSeenAt] of latest) {
    const row = rows.get(cidr);
    if (!row) {
      plan.added.push({ cidr, lastSeenAt });
      continue;
    }
    // A row that is already active with the same or a later sighting has nothing
    // to learn from this answer. `route_active` is raised even when the new
    // instant is older, because a network that reappears is routed again and must
    // not be treated as absent by a later refresh.
    if (
      !row.routeActive ||
      row.lastSeenAt === null ||
      row.lastSeenAt.getTime() < lastSeenAt.getTime()
    ) {
      plan.refreshed.push({ id: row.id, cidr: row.cidr, lastSeenAt });
      if (row.located && !row.routeActive) plan.inputMoved = true;
      continue;
    }
    plan.unchanged += 1;
  }
  // The zero-active guard: an empty announced set is not evidence that every
  // prefix went away (4.3 asks the owner first), so it deactivates nothing. A
  // non-empty set is evidence about the active rows it omits; a row that is
  // already inactive has nothing left to write and is skipped.
  if (latest.size > 0) {
    for (const row of stored)
      if (row.routeActive && !latest.has(row.cidr)) {
        plan.deactivated.push({ id: row.id, cidr: row.cidr });
        if (row.located) plan.inputMoved = true;
      }
  }
  return plan;
}

/**
 * A refresh names its record in the path and nowhere else. The body must be an
 * empty object, so no second client-supplied value can disagree with the path and
 * a cross-site form has nothing to smuggle through a write.
 */
export function parsePrefixSyncRequest(body: Record<string, unknown>): void {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new CatalogFailure("invalid_request");
  if (Object.keys(body).length !== 0)
    throw new CatalogFailure("invalid_request");
}

/**
 * The digest of the upstream answer a zero-active candidate was built from: the
 * announced networks' text, sorted and newline-joined, hashed with SHA-256. The
 * registry's order and a duplicate sighting cannot change it, so the confirmation
 * proves it is acting on the same answer the sync recorded rather than on a body
 * the client made up. A zero-active answer announces nothing, so its digest is
 * the hash of the empty text; it is still recorded and still has to be echoed —
 * the value is an opaque token of "this sync's answer", not a description of it.
 */
export function inputDigest(entries: readonly AnnouncedPrefix[]): string {
  // The announced *set*: a network the registry lists twice is one fact, and the
  // registry's ordering is none. Both collapse here, so the digest answers only
  // "is this the same answer?".
  const text = [...new Set(entries.map((entry) => entry.cidr))]
    .sort()
    .join("\n");
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Whether a candidate may still be acted on. `now` is the database's clock, not
 * the process's: the expiry was written by that clock, so only that one can say
 * whether it has passed.
 */
export function candidateIsFresh(expiresAt: Date, now: Date): boolean {
  return expiresAt.getTime() > now.getTime();
}

/** What a confirmation must prove: the record version and the answer it saw. */
export type CandidateConfirmation = {
  recordRevision: number;
  inputDigest: string;
};

const confirmationFields: readonly string[] = ["recordRevision", "inputDigest"];
const sha256Hex = /^[0-9a-f]{64}$/;

/**
 * The confirmation body, strictly: the revision the sync recorded and the digest
 * it returned, and nothing else. A body the client cannot have derived from a sync
 * response is a malformed request, not a stale candidate.
 */
export function parseCandidateConfirmation(
  body: Record<string, unknown>,
): CandidateConfirmation {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new CatalogFailure("invalid_request");
  if (Object.keys(body).some((key) => !confirmationFields.includes(key)))
    throw new CatalogFailure("invalid_request");
  const { recordRevision, inputDigest: digest } = body;
  if (
    typeof recordRevision !== "number" ||
    !Number.isSafeInteger(recordRevision) ||
    recordRevision < 1 ||
    typeof digest !== "string" ||
    !sha256Hex.test(digest)
  )
    throw new CatalogFailure("invalid_request");
  return { recordRevision, inputDigest: digest };
}
