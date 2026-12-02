// Catalog domain rules for the platform-administrator slice: the safe user
// directory page, the target user id in the path, and the record shapes the
// admin adapters return. Pure functions only: no HTTP, ORM or session access.
// Authority is decided by the identity layer, never here.

import { CatalogFailure } from "./user-asn";
import { mfaResetNoteMax } from "../../shared/limits";
import type { CityRecord, ZipcodeRecord } from "./location";

export const userListLimitDefault = 50;
export const userListLimitMax = 200;

// The longest operator note an MFA reset audit row may carry, per field. It is
// a rule of this admin surface, not of the identity domain: the parser below
// rejects a longer value with 400, the store refuses to write one, and the page
// uses it as each field's `maxLength`. Keeping it here means the catalog domain
// depends on no other module's domain.

// The directory exposes exactly these columns. Nothing about credentials,
// factors, recovery material or sessions belongs here, and a field added to
// `users` later must not reach an admin response by accident.
export type AdminUserRecord = {
  id: string;
  email: string;
  role: "user" | "platform_admin";
  status: "pending" | "active" | "disabled";
  emailVerifiedAt: string | null;
  createdAt: string;
};

export type AdminUserPage = {
  users: AdminUserRecord[];
  /** Cursor for the next page: the last email of this page, or `null` at the end. */
  nextAfter: string | null;
};

export type AdminAsnRecord = {
  id: string;
  asNumber: number;
  publicId: string;
  revision: number;
  status: "active" | "inactive";
  /**
   * `null` while the record is live. A soft-deleted record is still returned for
   * the selected account — the administrator has to be able to tell it from the
   * active ones — but its prefixes are not, so nothing under it can be edited.
   */
  deletedAt: string | null;
  /**
   * The independent takedown (FR20), which is not a deletion: a blocked record
   * keeps its pointer, versions, files and annotations and serves nothing until
   * an administrator lifts the block. Travelling with the row is what lets the
   * page offer the matching Block or Unblock action and mark the record.
   */
  moderationBlock: boolean;
};

/** What one administrative ASN soft delete wrote; the page marks the row with it. */
export type AdminAsnDeleteResult = {
  userId: string;
  asnId: string;
  deletedAt: string;
};

/**
 * What one administrative takedown wrote. `revision` is the record's new
 * revision: the block moved it, so any generation accepted before this answer is
 * stale and publishes nothing when it finishes.
 */
export type AdminAsnBlockResult = {
  userId: string;
  asnId: string;
  blocked: boolean;
  revision: number;
};

export type AdminPrefixRecord = {
  id: string;
  /** The ASN record this prefix belongs to, so the UI can group the flat list. */
  userAsnId: string;
  cidr: string;
  countryCode: string | null;
  subdivisionCode: string | null;
  /** The stored subdivision is one an ISO 3166 sync retired (epic 10, story 3). */
  subdivisionRetired: boolean;
  cityId: string | null;
  zipcodeId: string | null;
};

// The target's own private dictionaries travel with its resources: the shared
// location editor can only offer entries the target owns, because the admin
// annotation validates against the target as the dictionary owner.
export type AdminResources = {
  asns: AdminAsnRecord[];
  prefixes: AdminPrefixRecord[];
  cities: CityRecord[];
  zipcodes: ZipcodeRecord[];
};

export type UserListQuery = {
  limit: number;
  after: string | null;
  search: string | null;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Registration stores trimmed, lower-cased addresses of at most 254 characters;
// the cursor is compared against that stored text, so it must have the same
// shape or it could never name a row.
const normalizedEmail =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/;
// A search term is an address fragment: the same characters minus the rules
// that need a whole address, because "ali" must find "alice@example.test".
const searchFragment = /^[a-z0-9.!#$%&'*+/=?^_`{|}~@-]+$/;

const invalid = (): CatalogFailure => new CatalogFailure("invalid_request");

/** Target user ids in the path share the record-id shape: strict lower-case UUIDs. */
export function parseTargetUserId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) throw invalid();
  return value;
}

const queryFields: readonly string[] = ["limit", "after", "search"];

/**
 * Parses the directory query. `limit` is clamped into `[1, userListLimitMax]`
 * (default `userListLimitDefault`); `after` is the strict `<email>` cursor
 * returned as `nextAfter`; `search` narrows the list to addresses that start
 * with the term. Unknown or repeated parameters are client errors, so no
 * unbounded or ambiguous read is possible.
 */
export function parseUserListQuery(url: URL): UserListQuery {
  for (const key of url.searchParams.keys())
    if (!queryFields.includes(key)) throw invalid();
  const limits = url.searchParams.getAll("limit");
  const afters = url.searchParams.getAll("after");
  const searches = url.searchParams.getAll("search");
  if (limits.length > 1 || afters.length > 1 || searches.length > 1)
    throw invalid();
  let limit = userListLimitDefault;
  if (limits.length === 1) {
    // Any integer is accepted and clamped, as documented; leading zeros are
    // rejected to match the sibling list parsers' canonical-number rule.
    if (!/^(0|[1-9][0-9]*)$/.test(limits[0])) throw invalid();
    limit = Math.min(Math.max(Number(limits[0]), 1), userListLimitMax);
  }
  return {
    limit,
    after: afters.length === 1 ? parseEmailCursor(afters[0]) : null,
    search: searches.length === 1 ? parseSearch(searches[0]) : null,
  };
}

function parseEmailCursor(value: string): string {
  if (value.length > 254 || !normalizedEmail.test(value)) throw invalid();
  return value;
}

function parseSearch(value: string): string {
  // The term is normalized like an address, so a pasted "Alice@Example.test"
  // works; an empty or non-address fragment is rejected instead of matching
  // everything by accident.
  const term = value.trim().toLowerCase();
  if (!term || term.length > 254 || !searchFragment.test(term)) throw invalid();
  return term;
}

const mfaResetFields: readonly string[] = ["reason", "verification"];

// The notes land in a jsonb column: U+0000 cannot be stored and a lone surrogate
// cannot be encoded, so either one would fail the insert and surface as a
// sanitized 503 for what is really a client error. Control characters (C0, DEL,
// C1) and unpaired surrogates are therefore rejected as malformed input. A
// paired surrogate — an emoji — is a single code point and passes.
const noteControl = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{d800}-\u{dfff}]/u;

/**
 * Parses the administrator's MFA-reset justification. Both notes are required,
 * must already be trimmed (a padded copy is a client bug, not a value to
 * silently rewrite), must contain no control character or lone surrogate, and
 * are capped so an audit row stays bounded. Unknown fields are client errors, so
 * no request can smuggle a target id or a factor in.
 */
export function parseMfaResetInput(body: Record<string, unknown>): {
  reason: string;
  verification: string;
} {
  if (Object.keys(body).some((key) => !mfaResetFields.includes(key)))
    throw invalid();
  const note = (value: unknown): string => {
    if (typeof value !== "string" || value !== value.trim()) throw invalid();
    if (value.length === 0 || value.length > mfaResetNoteMax) throw invalid();
    if (noteControl.test(value)) throw invalid();
    return value;
  };
  return { reason: note(body.reason), verification: note(body.verification) };
}

/**
 * An action whose whole input is its path: the button sends `{}` and nothing
 * else, so a cross-site form has nothing to smuggle in and no second source can
 * disagree with the path about who is being changed. Both account-state actions
 * share this rule so disable and enable cannot drift apart.
 */
function assertEmptyActionBody(body: Record<string, unknown>): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
  if (Object.keys(body).length !== 0) throw invalid();
}

/**
 * Parses the disable request. The action carries no client-supplied value — the
 * target is in the path and the actor is the session — so the body must be an
 * empty object.
 */
export function parseDisableRequest(body: Record<string, unknown>): void {
  assertEmptyActionBody(body);
}

/**
 * Parses the enable request (FR20/FR32), the mirror of disable: the target is in
 * the path, the actor in the session, and the body must be an empty object. The
 * state the request restores is decided by the stored row, never by the client.
 */
export function parseEnableRequest(body: Record<string, unknown>): void {
  assertEmptyActionBody(body);
}

/**
 * Parses a soft delete (FR33). Both deletions reuse this rule: the account (and,
 * for a record, its id) come from the path and the actor from the session, so the
 * body is an empty object again — a cross-site form has nothing to smuggle in and
 * no second source can disagree with the path about what is being deleted.
 */
export function parseDeleteRequest(body: Record<string, unknown>): void {
  assertEmptyActionBody(body);
}

/**
 * Parses an independent takedown or its lifting (FR20). The record id is in the
 * path, the actor in the session and the state the request wants is the endpoint
 * itself, so the body is an empty object again: no second source can disagree
 * with the path about which record changes, and no request can ask for a state
 * its own route does not offer.
 */
export function parseAsnBlockRequest(body: Record<string, unknown>): void {
  assertEmptyActionBody(body);
}
