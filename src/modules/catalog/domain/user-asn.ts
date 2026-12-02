// Catalog domain rules for user-owned ASN records. Pure functions only: no HTTP,
// ORM or session access. Ownership is decided by the identity layer, never here.

export const asNumberMin = 1;
export const asNumberMax = 4_294_967_295;

// The add of a city or zipcode the owner already has in that place, ignoring
// case (owner's decision, 2026-11-21): a 409 with its own code per kind, read
// from the unique index's violation, so the page can say which one it was.
export type LocationDuplicateCode = "duplicate_city" | "duplicate_zipcode";

// `not_found` covers record ids that are unknown or owned by someone else;
// the two cases must stay indistinguishable to avoid an ownership oracle.
export type CatalogFailureCode =
  "invalid_request" | "conflict" | "not_found" | LocationDuplicateCode;

/**
 * Why a refusal happened, for the one refusal a page must tell apart from the
 * rest of its code: a location write that newly chooses a code an ISO 3166 sync
 * retired (epic 10, story 3).
 */
export type CatalogFailureReason = "retired_code";

export class CatalogFailure extends Error {
  /**
   * A `conflict` on an ASN add is normally "you already have this number". When
   * the row that holds it is soft-deleted the status and code stay identical —
   * only the wording changes, so the owner learns the record is recoverable
   * instead of being told the number is simply taken. Nothing else sets it.
   *
   * `detail` is a sentence only the failing write can compose, such as how many
   * rows still use a location entry. It replaces the surface's fixed copy, so it
   * must never carry anything the caller does not already own.
   *
   * `reason` goes into the answer beside the code. It is the contract a page
   * chooses its sentence by, so the message stays free to be reworded; only
   * the retired refusal sets it.
   *
   * `existing` is the stored spelling of the entry a duplicate city or zipcode
   * add collided with (2026-11-22 review, item 13), read back under the
   * caller's own account. It goes into the answer beside the code as data; the
   * page still picks its sentence by the code and only fills the name in.
   */
  constructor(
    readonly code: CatalogFailureCode,
    readonly softDeleted = false,
    readonly detail?: string,
    readonly reason?: CatalogFailureReason,
    readonly existing?: string,
  ) {
    super(`Catalog ${code}.`);
    this.name = "CatalogFailure";
  }
}

export type UserAsnRecord = {
  id: string;
  asNumber: number;
  publicId: string;
  revision: number;
  status: "active" | "inactive";
};

const inputFields: readonly string[] = ["asNumber"];

// ASNs cross the API boundary as JSON integers; anything else is rejected
// instead of being coerced, so "64500 ", "1e3" or true can never become a row.
export function parseAsNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new CatalogFailure("invalid_request");
  if (value < asNumberMin || value > asNumberMax)
    throw new CatalogFailure("invalid_request");
  return value;
}

export function parseAsnInput(body: Record<string, unknown>): {
  asNumber: number;
} {
  if (Object.keys(body).some((key) => !inputFields.includes(key)))
    throw new CatalogFailure("invalid_request");
  if (!("asNumber" in body)) throw new CatalogFailure("invalid_request");
  return { asNumber: parseAsNumber(body.asNumber) };
}

/**
 * The owner's hard delete takes its whole input from the path and the session, so
 * the body is an empty object: a cross-site form has nothing to smuggle in, and
 * no second source can disagree with the path about which record disappears.
 */
export function parseDeleteAsnInput(body: Record<string, unknown>): void {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new CatalogFailure("invalid_request");
  if (Object.keys(body).length !== 0)
    throw new CatalogFailure("invalid_request");
}
