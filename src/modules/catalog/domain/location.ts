// Catalog domain rules for the location dictionary: public read-only countries
// and subdivisions, owner-scoped cities and zipcodes. Pure functions only: no
// HTTP, ORM or session access. Ownership is decided by the identity layer, never
// here, and referencing another account's city must stay indistinguishable from
// referencing an unknown id.

import { CatalogFailure, parseDeleteAsnInput } from "./user-asn";

// City names and zipcode codes share one bound. The columns are unbounded text,
// so the guard exists to keep pathological values out of the API rather than to
// mirror a database constraint.
export const locationTextMaxLength = 120;

// The public lists keep every entry, so a stored code can always be named;
// `retired` says an ISO 3166 sync retired it (epic 10, stories 2 and 3), and
// pickers then offer it only where it is already stored.
export type CountryRecord = { code: string; name: string; retired: boolean };

export type SubdivisionRecord = {
  code: string;
  name: string;
  retired: boolean;
};

// `subdivisionRetired` marks a stored subdivision the dictionary retired. A
// country's state is read from the public countries list instead.
export type CityRecord = {
  id: string;
  name: string;
  countryCode: string;
  subdivisionCode: string | null;
  subdivisionRetired: boolean;
};

export type ZipcodeRecord = {
  id: string;
  code: string;
  countryCode: string;
  subdivisionCode: string | null;
  subdivisionRetired: boolean;
  cityId: string | null;
};

export type CityInput = {
  name: string;
  countryCode: string;
  subdivisionCode: string | null;
};

export type ZipcodeInput = {
  code: string;
  countryCode: string;
  subdivisionCode: string | null;
  cityId: string | null;
};

export type ZipcodeListFilter = { cityId: string | null };

// A prefix carries one complete location: the four base columns of
// `prefixes`. `null` means absent, so the all-null value is the clear state.
export type PrefixLocationInput = {
  countryCode: string | null;
  subdivisionCode: string | null;
  cityId: string | null;
  zipcodeId: string | null;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const invalid = (): CatalogFailure => new CatalogFailure("invalid_request");

// Characters that draw nothing: zero-width space, soft hyphen, word joiner,
// BOM, bidi marks, variation selectors. ZWNJ and ZWJ stay: several scripts
// spell words with them.
const invisible = /(?![\u200c\u200d])\p{Default_Ignorable_Code_Point}/gu;
// A joiner with nothing to join: at an edge of the text, or next to whitespace.
const strayJoiners = /(^|\s)[\u200c\u200d]+|[\u200c\u200d]+(?=\s|$)/gu;

/**
 * The one spelling a city name or zipcode code is stored in: no invisible
 * characters (the joiners U+200C and U+200D stay between visible ones), NFC,
 * every run of whitespace (Unicode `\s`, the ideographic space included) as
 * one ASCII space, and no leading or trailing space. Full-width forms stay as
 * typed (no NFKC). The unique indexes compare `lower(...)` of what is stored,
 * so a zero-width space, a decomposed accent or a doubled inner space would
 * otherwise be a second, identical-looking entry, and the feed would print it
 * (owner's decisions, 2026-11-22 and 2026-11-25). Every write that creates a
 * city or zipcode goes through it, the app's adds and the legacy importer
 * alike. Nothing in the database enforces it: Node and PostgreSQL may know
 * different Unicode versions, so a CHECK could refuse what Node accepts.
 */
export function normalizeLocationText(value: string): string {
  return value
    .replace(invisible, "")
    .normalize("NFC")
    .replace(strayJoiners, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

// City names and zipcode codes are validated after normalising: a value that
// is only whitespace or invisible characters is empty, and the length bound
// applies to what is stored.
function parseLocationText(value: unknown, max: number): string {
  if (typeof value !== "string") throw invalid();
  const text = normalizeLocationText(value);
  if (!text || text.length > max) throw invalid();
  return text;
}

/** Country codes are normalized to upper case and must be two ASCII letters. */
export function parseCountryCode(value: unknown): string {
  if (typeof value !== "string") throw invalid();
  const raw = value.trim();
  // Check the raw characters before upper-casing: `"ß".toUpperCase()` is
  // "SS", so normalizing first would let a single non-ASCII character pass as
  // a real country code.
  if (!/^[A-Za-z]{2}$/.test(raw)) throw invalid();
  return raw.toUpperCase();
}

// The seed uses geonames admin1 codes (`CA`, `07`) as well as ISO-3166-2 forms,
// so subdivision codes are stored exactly as given after trimming; imposing a
// hyphenated shape would reject most of the public dictionary.
/** Subdivision codes are trimmed and non-empty, but otherwise kept verbatim. */
export function parseSubdivisionCode(value: unknown): string {
  if (typeof value !== "string") throw invalid();
  const code = value.trim();
  if (!code) throw invalid();
  return code;
}

function optionalSubdivision(body: Record<string, unknown>): string | null {
  // An omitted field means "no subdivision"; an explicit null, empty string or
  // wrong type is invalid input instead of being silently coerced.
  return "subdivisionCode" in body
    ? parseSubdivisionCode(body.subdivisionCode)
    : null;
}

const cityInputFields: readonly string[] = [
  "name",
  "countryCode",
  "subdivisionCode",
];

export function parseCityInput(body: Record<string, unknown>): CityInput {
  if (Object.keys(body).some((key) => !cityInputFields.includes(key)))
    throw invalid();
  if (!("name" in body) || !("countryCode" in body)) throw invalid();
  return {
    name: parseLocationText(body.name, locationTextMaxLength),
    countryCode: parseCountryCode(body.countryCode),
    subdivisionCode: optionalSubdivision(body),
  };
}

const zipcodeInputFields: readonly string[] = [
  "code",
  "countryCode",
  "subdivisionCode",
  "cityId",
];

export function parseZipcodeInput(body: Record<string, unknown>): ZipcodeInput {
  if (Object.keys(body).some((key) => !zipcodeInputFields.includes(key)))
    throw invalid();
  if (!("code" in body) || !("countryCode" in body)) throw invalid();
  const input: ZipcodeInput = {
    code: parseLocationText(body.code, locationTextMaxLength),
    countryCode: parseCountryCode(body.countryCode),
    subdivisionCode: optionalSubdivision(body),
    cityId: null,
  };
  if ("cityId" in body) {
    const value = body.cityId;
    if (typeof value !== "string" || !uuid.test(value)) throw invalid();
    input.cityId = value;
  }
  return input;
}

const prefixLocationFields: readonly string[] = [
  "countryCode",
  "subdivisionCode",
  "cityId",
  "zipcodeId",
];

// Unlike the dictionary inputs, an explicit `null` here means "absent": the body
// is the complete desired location, so `{}` clears all four fields and a client
// can send back the record it just read without stripping nulls first.
function present(body: Record<string, unknown>, key: string): boolean {
  return key in body && body[key] !== null && body[key] !== undefined;
}

function optionalId(body: Record<string, unknown>, key: string): string | null {
  if (!present(body, key)) return null;
  const value = body[key];
  if (typeof value !== "string" || !uuid.test(value)) throw invalid();
  return value;
}

/**
 * Parses a whole-location replacement for one prefix. Only the four location
 * fields are accepted; every one is optional and an omitted or `null` field is
 * absent. A subdivision, city or zipcode without a country is rejected here so
 * the database CHECK can never turn a client mistake into a 503.
 */
export function parsePrefixLocationInput(
  body: Record<string, unknown>,
): PrefixLocationInput {
  if (Object.keys(body).some((key) => !prefixLocationFields.includes(key)))
    throw invalid();
  const input: PrefixLocationInput = {
    countryCode: present(body, "countryCode")
      ? parseCountryCode(body.countryCode)
      : null,
    subdivisionCode: present(body, "subdivisionCode")
      ? parseSubdivisionCode(body.subdivisionCode)
      : null,
    cityId: optionalId(body, "cityId"),
    zipcodeId: optionalId(body, "zipcodeId"),
  };
  if (
    !input.countryCode &&
    (input.subdivisionCode || input.cityId || input.zipcodeId)
  )
    throw invalid();
  return input;
}

/**
 * Moving one record's prefixes off a subdivision an ISO 3166 sync retired
 * (Replace…, review finding A13): the record's country or region, the retired
 * code, and the current subdivision of the same country or region they go to,
 * `null` for no subdivision.
 */
export type RetiredSubdivisionMove = {
  countryCode: string;
  from: string;
  to: string | null;
};

/**
 * What one move did. `moved` counts every prefix that left the code, this
 * record's and the owner's other live records' alike; `elsewhere` is how many
 * of them are in other records, and `elsewhereRecords` how many records those
 * are. `cities` and `zipcodes` count the owner's entries that moved with them,
 * and `merged` names the ones a same-named city or same-code zipcode already
 * in the target took in, as they were stored, a zipcode with its old city's
 * name in brackets ("999077 (Kwai Chung)") unless it had none: cities first,
 * then zipcodes, each sorted. `kept` is always 0 now that a city or zipcode
 * moves too; it stays in the answer so a page opened before the change still
 * reads it.
 */
export type RetiredSubdivisionMoved = {
  moved: number;
  kept: number;
  cities: number;
  zipcodes: number;
  elsewhere: number;
  elsewhereRecords: number;
  merged: string[];
};

/** What the result line reads: the answer without `kept`. */
export type RetiredMoveResult = Omit<RetiredSubdivisionMoved, "kept">;

const retiredMoveFields: readonly string[] = ["countryCode", "from", "to"];

/**
 * Parses a move off a retired subdivision. All three fields are required:
 * `to` is a code or an explicit `null`, since an omitted target would read as
 * "clear", which a client has to say outright. A target equal to the retired
 * code moves nothing and is refused here, before the dictionary is read; the
 * store decides whether `from` is still retired and `to` current.
 */
export function parseRetiredSubdivisionMove(
  body: Record<string, unknown>,
): RetiredSubdivisionMove {
  if (Object.keys(body).some((key) => !retiredMoveFields.includes(key)))
    throw invalid();
  if (!retiredMoveFields.every((key) => key in body)) throw invalid();
  const move: RetiredSubdivisionMove = {
    countryCode: parseCountryCode(body.countryCode),
    from: parseSubdivisionCode(body.from),
    to: body.to === null ? null : parseSubdivisionCode(body.to),
  };
  if (move.to === move.from) throw invalid();
  return move;
}

/** City and zipcode ids in the path are strict lower-case UUIDs. */
export function parseLocationId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) throw invalid();
  return value;
}

/**
 * Deleting an entry takes its whole input from the path and the session, under
 * the same empty-body rule as the ASN hard delete.
 */
export function parseDeleteLocationInput(body: Record<string, unknown>): void {
  parseDeleteAsnInput(body);
}

/**
 * Parses the zipcode list query. The only filter is `cityId`, which narrows the
 * list to one of the actor's own cities; an unknown or foreign id simply matches
 * no row and never reveals whether the city exists.
 */
export function parseListFilter(url: URL): ZipcodeListFilter {
  for (const key of url.searchParams.keys())
    if (key !== "cityId") throw invalid();
  const values = url.searchParams.getAll("cityId");
  if (values.length > 1) throw invalid();
  if (values.length === 0) return { cityId: null };
  if (!uuid.test(values[0])) throw invalid();
  return { cityId: values[0] };
}
