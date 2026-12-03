// Catalog domain rules for keeping the country and subdivision dictionary on
// ISO 3166 through the official Debian iso-codes releases (epic 10, stories 1
// and 2). Pure functions only: no HTTP, ORM, network or session access. Who may
// check or apply is decided by the identity layer, never here.
//
// A release is untrusted input: everything it says is validated here before it
// is compared with the dictionary or written to it, and a release that breaks
// any rule is refused as a whole. A sync adds countries and top-level
// subdivisions, renames countries, and retires the codes no level of the
// release lists (or restores a retired one it lists again); codes never change,
// nothing is deleted, and an existing subdivision keeps its name.

import { createHash } from "node:crypto";
import { CatalogFailure } from "./user-asn";

/**
 * `upstream_unavailable` is every failure to read a release: a timeout, a
 * connection error or an answer other than 200. `invalid_release` is a release
 * that was read but did not pass validation: bad JSON, an oversized file, a
 * malformed or duplicate code, an unknown country or parent, a bad name, a
 * count out of bounds, or a tag list without a release tag. `not_seeded`
 * refuses syncing into an unseeded empty dictionary so `XK` and lower-level
 * seed codes cannot be omitted and later re-inserted as active by
 * `locations:seed`. The two refusals of an apply: `up_to_date` when the diff
 * is empty, and `stale_preview` when the dictionary changed since the check (or
 * the check named a release older than the one the dictionary already follows,
 * or the page's counts are not the diff's).
 */
export type DictionaryFailureCode =
  | "upstream_unavailable"
  | "invalid_release"
  | "not_seeded"
  | "up_to_date"
  | "stale_preview";

export class DictionaryFailure extends Error {
  constructor(readonly code: DictionaryFailureCode) {
    super(`Dictionary ${code}.`);
    this.name = "DictionaryFailure";
  }
}

/**
 * The whole upstream conversation of one check or apply: the tag list, both
 * files, every attempt and the pause between them. Each attempt has its own
 * bound in the adapter; this one only ends a run that would otherwise hold a
 * request open well past what an operator waits for.
 */
export const upstreamBudgetMs = 75_000;

/**
 * Kosovo. ISO 3166-1 does not list it, while the dictionary and the feeds use
 * it, so a sync never adds, renames, retires or otherwise touches it or any of
 * its subdivisions, whatever a release says about them.
 */
export const keptCountryCode = "XK";

/**
 * How many entries a release may hold. Real releases sit well inside these
 * (4.20.1: 249 countries, 5046 subdivisions); a file outside them is truncated,
 * hollowed out or not ISO 3166 at all, and is refused before it is compared.
 */
export const releaseBounds = {
  countries: { min: 200, max: 400 },
  subdivisions: { min: 3_000, max: 10_000 },
} as const;

/** The longest country or subdivision name a release may carry, in characters. */
export const releaseNameMaxLength = 200;

/** One country as a release names it: `common_name` when present, else `name`. */
export type ReleaseCountry = { code: string; name: string };

/**
 * One ISO 3166-2 entry, at any level. `code` is the full form (`SG-01`), and
 * `parent` is the full code of the entry it belongs to, or `null` for a
 * top-level entry. Every level counts as a valid code; only top-level entries
 * are ever added to the dictionary.
 */
export type ReleaseSubdivision = {
  code: string;
  name: string;
  parent: string | null;
};

/** A validated release: both ISO 3166 files at one official tag. */
export type IsoRelease = {
  version: string;
  countries: ReleaseCountry[];
  subdivisions: ReleaseSubdivision[];
};

/** One dictionary entry: a country, or a subdivision in its full ISO form. */
export type DictionaryEntry = { code: string; name: string };

/** One dictionary row as the diff sees it: its code, name and status. */
export type SnapshotEntry = DictionaryEntry & { retired: boolean };

/**
 * The dictionary as the diff sees it: every country, and every subdivision in
 * its ISO form (`XX-` and the stored code), each with its name and whether a
 * sync has retired it. The names are what a retired or restored row shows; a
 * sync never renames a subdivision.
 */
export type DictionarySnapshot = {
  countries: ReadonlyArray<SnapshotEntry>;
  subdivisions: ReadonlyArray<SnapshotEntry>;
};

/**
 * A subdivision a sync would restore, under the dictionary's own name, with the
 * release's beside it as `isoName` when the two differ. The ISO name is shown,
 * never written: a sync renames no subdivision.
 */
export type RestoredEntry = DictionaryEntry & { isoName?: string };

/**
 * What a sync to `version` would write, each list sorted by code: countries to
 * add, countries whose name changes (`from` is the dictionary's name, `to` the
 * release's), and top-level subdivisions to add, by their full ISO code; and the
 * countries and subdivisions to retire or restore, under the dictionary's own
 * names. A restored country needs no ISO name of its own: when the release
 * names it differently, it is in `renamed` too.
 */
export type DictionaryDiff = {
  version: string;
  countries: {
    added: DictionaryEntry[];
    renamed: Array<{ code: string; from: string; to: string }>;
    retired: DictionaryEntry[];
    restored: DictionaryEntry[];
  };
  subdivisions: {
    added: DictionaryEntry[];
    retired: DictionaryEntry[];
    restored: RestoredEntry[];
  };
};

const invalidRelease = (): DictionaryFailure =>
  new DictionaryFailure("invalid_release");

// Each part of a version is a plain number: no sign, no leading zero, at most
// six digits, so "4.20.1" and "4.20" are versions and "4.020" is not.
const versionPart = "(?:0|[1-9][0-9]{0,5})";
const versionShape = `${versionPart}\\.${versionPart}(?:\\.${versionPart})?`;
const releaseTagPattern = new RegExp(`^v${versionShape}$`);
const releaseVersionPattern = new RegExp(`^${versionShape}$`);

const countryCodePattern = /^[A-Z]{2}$/;
const subdivisionCodePattern = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;

// C0, DEL, C1 and lone surrogates, the same rule the MFA reset notes follow: a
// paired surrogate (an emoji) is one code point and passes.
const controlCharacter = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{d800}-\u{dfff}]/u;

const sha256Hex = /^[0-9a-f]{64}$/;

/** The version an official release tag names (`v4.20.1` is "4.20.1"), else null. */
export function tagVersion(tag: string): string | null {
  return releaseTagPattern.test(tag) ? tag.slice(1) : null;
}

/** Whether a value is a release version: an official tag without its `v`. */
export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && releaseVersionPattern.test(value);
}

/**
 * Two release versions, compared part by part as numbers: negative when `a` is
 * older, positive when it is newer. A missing patch is 0, so "4.20" equals
 * "4.20.0", and "4.9" is older than "4.20".
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let part = 0; part < 3; part++) {
    const difference = (left[part] ?? 0) - (right[part] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The newest official release in a tag list as the GitLab API answers it. Only
 * tags of the form `v<major>.<minor>[.<patch>]` are releases, so
 * `iso-codes-4.7.0`, a release candidate or a branch-like name never is; the
 * newest is decided by number here, not by the order the list arrives in. A
 * list that is not a list of named tags, or names no release, is refused.
 */
export function latestReleaseVersion(body: unknown): string {
  if (!Array.isArray(body)) throw invalidRelease();
  let latest: string | null = null;
  for (const entry of body) {
    if (!plainObject(entry) || typeof entry.name !== "string")
      throw invalidRelease();
    const version = tagVersion(entry.name);
    if (version && (latest === null || compareVersions(version, latest) > 0))
      latest = version;
  }
  if (latest === null) throw invalidRelease();
  return latest;
}

/** A name as a release must write it: 1–200 characters, none of them control. */
function releaseName(value: unknown): string {
  if (typeof value !== "string") throw invalidRelease();
  const length = [...value].length;
  if (
    length < 1 ||
    length > releaseNameMaxLength ||
    value.trim() === "" ||
    controlCharacter.test(value)
  )
    throw invalidRelease();
  return value;
}

/** An optional field: absent and `null` are the same "not given". */
function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === undefined || value === null ? null : read(value);
}

/** The entry list under one file's single top-level key, all of them objects. */
function releaseEntries(
  body: unknown,
  key: "3166-1" | "3166-2",
  bounds: { min: number; max: number },
): Record<string, unknown>[] {
  if (!plainObject(body)) throw invalidRelease();
  const list = body[key];
  if (!Array.isArray(list)) throw invalidRelease();
  if (list.length < bounds.min || list.length > bounds.max)
    throw invalidRelease();
  for (const entry of list) if (!plainObject(entry)) throw invalidRelease();
  return list as Record<string, unknown>[];
}

function subdivisionCode(value: unknown): string {
  if (typeof value !== "string" || !subdivisionCodePattern.test(value))
    throw invalidRelease();
  return value;
}

/**
 * Validates the two files of one release as a whole. Every rule has to hold
 * before anything is compared: the JSON shape, the code shapes, unique codes,
 * every subdivision's country present in 3166-1, every `parent` present (and in
 * the same country), names of 1–200 characters without control characters, and
 * entry counts inside `releaseBounds`. Fields the sync does not use (`alpha_3`,
 * `official_name`, `type`, …) are not read, so a release may add more of them.
 * Every level of 3166-2 is kept with its `parent`: a lower-level code is still
 * a valid code, even though only top-level ones are ever added.
 */
export function parseRelease(
  version: string,
  countriesBody: unknown,
  subdivisionsBody: unknown,
): IsoRelease {
  if (!isReleaseVersion(version)) throw invalidRelease();
  const countries = releaseEntries(
    countriesBody,
    "3166-1",
    releaseBounds.countries,
  ).map((entry): ReleaseCountry => {
    const code = entry.alpha_2;
    if (typeof code !== "string" || !countryCodePattern.test(code))
      throw invalidRelease();
    // Both names are checked even though only one is used: a release that
    // carries a malformed name anywhere is not one to trust with the other.
    const name = releaseName(entry.name);
    const common = optional(entry.common_name, releaseName);
    return { code, name: common ?? name };
  });
  const countryCodes = new Set(countries.map((country) => country.code));
  if (countryCodes.size !== countries.length) throw invalidRelease();

  const subdivisions = releaseEntries(
    subdivisionsBody,
    "3166-2",
    releaseBounds.subdivisions,
  ).map((entry): ReleaseSubdivision => ({
    code: subdivisionCode(entry.code),
    name: releaseName(entry.name),
    parent: optional(entry.parent, subdivisionCode),
  }));
  const subdivisionCodes = new Set(subdivisions.map((entry) => entry.code));
  if (subdivisionCodes.size !== subdivisions.length) throw invalidRelease();
  for (const entry of subdivisions) {
    if (!countryCodes.has(entry.code.slice(0, 2))) throw invalidRelease();
    if (
      entry.parent !== null &&
      (entry.parent === entry.code ||
        entry.parent.slice(0, 2) !== entry.code.slice(0, 2) ||
        !subdivisionCodes.has(entry.parent))
    )
      throw invalidRelease();
  }
  return { version, countries, subdivisions };
}

const byCode = <T extends { code: string }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

/** Just the code and the name, whatever else the entry carries. */
const entryOf = ({ code, name }: DictionaryEntry): DictionaryEntry => ({
  code,
  name,
});

/** XK, or one of its subdivisions (`XK-…`): never part of a diff. */
const kept = (code: string): boolean => code.slice(0, 2) === keptCountryCode;

/**
 * What syncing the dictionary to a release would write. Countries the
 * dictionary lacks are added and countries whose name differs are renamed;
 * only top-level subdivisions (no `parent`) the dictionary lacks are added. An
 * existing subdivision is never renamed, whatever name the release gives it,
 * and a lower-level code is never added: the dictionary may already hold some of
 * those (Indonesia's provinces) and they stay.
 *
 * A code is retired when the release no longer lists it: a country ISO 3166-1
 * does not list, or a subdivision no level of ISO 3166-2 lists, so a code ISO
 * lists only one level down stays valid. A retired code the release lists again
 * is restored, and a restored subdivision carries the release's name as
 * `isoName` when it differs from the dictionary's. Neither ever touches XK or
 * its subdivisions, and a retired code is still in the dictionary, so it is
 * never added again.
 */
export function dictionaryDiff(
  release: IsoRelease,
  dictionary: DictionarySnapshot,
): DictionaryDiff {
  const countryNames = new Map(
    dictionary.countries.map((country) => [country.code, country.name]),
  );
  const subdivisions = new Set(dictionary.subdivisions.map(({ code }) => code));
  const countries = release.countries.filter((country) => !kept(country.code));
  const listedCountries = new Set(countries.map(({ code }) => code));
  // Every level counts: a code ISO lists only below another one is valid.
  const isoNames = new Map(
    release.subdivisions.map(({ code, name }) => [code, name]),
  );
  const listedSubdivisions = new Set(isoNames.keys());
  // The rows whose status the release changes: valid ones it no longer lists
  // are retired, and retired ones it lists again are restored.
  const statusChanges = (
    entries: ReadonlyArray<SnapshotEntry>,
    listed: ReadonlySet<string>,
  ) => {
    const changing = entries.filter(
      (entry) => !kept(entry.code) && entry.retired === listed.has(entry.code),
    );
    return {
      retired: byCode(changing.filter((entry) => !entry.retired).map(entryOf)),
      restored: byCode(changing.filter((entry) => entry.retired).map(entryOf)),
    };
  };
  const subdivisionStatus = statusChanges(
    dictionary.subdivisions,
    listedSubdivisions,
  );
  return {
    version: release.version,
    countries: {
      added: byCode(
        countries
          .filter((country) => !countryNames.has(country.code))
          .map(entryOf),
      ),
      renamed: byCode(
        countries.flatMap((country) => {
          const from = countryNames.get(country.code);
          return from !== undefined && from !== country.name
            ? [{ code: country.code, from, to: country.name }]
            : [];
        }),
      ),
      ...statusChanges(dictionary.countries, listedCountries),
    },
    subdivisions: {
      added: byCode(
        release.subdivisions
          .filter(
            (entry) =>
              entry.parent === null &&
              !kept(entry.code) &&
              !subdivisions.has(entry.code),
          )
          .map(entryOf),
      ),
      retired: subdivisionStatus.retired,
      // ISO's name beside the dictionary's, for the operator to read: the
      // restored row keeps the dictionary's.
      restored: subdivisionStatus.restored.map((entry) => {
        const isoName = isoNames.get(entry.code);
        return isoName !== undefined && isoName !== entry.name
          ? { ...entry, isoName }
          : entry;
      }),
    },
  };
}

/**
 * How many entries each group of a diff holds, in the groups' order: what the
 * preview's count line names, and what an apply carries back to prove its page
 * read every group.
 */
export type DiffCounts = {
  countriesAdded: number;
  countriesRenamed: number;
  subdivisionsAdded: number;
  countriesRetired: number;
  countriesRestored: number;
  subdivisionsRetired: number;
  subdivisionsRestored: number;
};

/** The seven groups, in the order a preview lists them. */
export const diffCountFields = [
  "countriesAdded",
  "countriesRenamed",
  "subdivisionsAdded",
  "countriesRetired",
  "countriesRestored",
  "subdivisionsRetired",
  "subdivisionsRestored",
] as const satisfies ReadonlyArray<keyof DiffCounts>;

/** How many entries each group of a diff holds. */
export function diffCounts(diff: DictionaryDiff): DiffCounts {
  return {
    countriesAdded: diff.countries.added.length,
    countriesRenamed: diff.countries.renamed.length,
    subdivisionsAdded: diff.subdivisions.added.length,
    countriesRetired: diff.countries.retired.length,
    countriesRestored: diff.countries.restored.length,
    subdivisionsRetired: diff.subdivisions.retired.length,
    subdivisionsRestored: diff.subdivisions.restored.length,
  };
}

/**
 * How many dictionary entries a diff adds, renames, retires or restores; 0
 * means up to date.
 */
export function changeCount(diff: DictionaryDiff): number {
  return (
    diff.countries.added.length +
    diff.countries.renamed.length +
    diff.countries.retired.length +
    diff.countries.restored.length +
    diff.subdivisions.added.length +
    diff.subdivisions.retired.length +
    diff.subdivisions.restored.length
  );
}

/**
 * The diff's digest: SHA-256 of the canonical JSON `{version, countries:
 * {added, renamed, retired, restored}, subdivisions: {added, retired,
 * restored}}`, with a fixed key order and each list sorted by code. A check
 * returns it and an apply carries it back; the apply writes only when the diff
 * it recomputes under the lock has the same digest, so it writes exactly what
 * was previewed or nothing. Only what the sync writes is in it: how many rows
 * use a code to retire is information for the operator, so a location edit
 * between the check and the apply leaves the digest as it was.
 */
export function diffDigest(diff: DictionaryDiff): string {
  const entries = (list: readonly DictionaryEntry[]) =>
    byCode(list).map(entryOf);
  const canonical = {
    version: diff.version,
    countries: {
      added: entries(diff.countries.added),
      renamed: byCode(diff.countries.renamed).map(({ code, from, to }) => ({
        code,
        from,
        to,
      })),
      retired: entries(diff.countries.retired),
      restored: entries(diff.countries.restored),
    },
    subdivisions: {
      added: entries(diff.subdivisions.added),
      retired: entries(diff.subdivisions.retired),
      restored: entries(diff.subdivisions.restored),
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Whether applying a diff needs the operator's confirmation (owner's decision,
 * 2026-11-19): it retires a country or region, or more than 5% of the
 * subdivisions the dictionary holds as valid. Validation lets through a
 * release with as few as 3,000 subdivisions, so a truncated one could retire
 * hundreds of codes in one click; a usual release retires a few (4.20.1: 80 of
 * about 3,800, about 2%). Like the usage counts, it is outside the digest: it
 * guards the apply, and changes nothing it writes.
 */
export function needsConfirmation(
  diff: DictionaryDiff,
  dictionary: DictionarySnapshot,
): boolean {
  if (diff.countries.retired.length > 0) return true;
  const valid = dictionary.subdivisions.filter(
    (entry) => !entry.retired,
  ).length;
  // More than 5%, in whole numbers: retired / valid > 1 / 20.
  return diff.subdivisions.retired.length * 20 > valid;
}

/**
 * Check takes no input: the release is always the newest official one and the
 * base URL is server configuration, so the body must be the empty object.
 */
export function parseCheckRequest(body: Record<string, unknown>): void {
  if (!plainObject(body) || Object.keys(body).length !== 0)
    throw new CatalogFailure("invalid_request");
}

/**
 * What an apply carries back from its check: the version and the digest, the
 * seven counts its page showed, and whether the operator gave the confirmation
 * the check asked for.
 */
export type ApplyRequest = {
  version: string;
  digest: string;
  counts: DiffCounts;
  confirmed: boolean;
};

const applyFields: readonly string[] = ["version", "digest", "counts"];

/** The seven counts, strictly: exactly those keys, each a whole number ≥ 0. */
function parseCounts(value: unknown): DiffCounts {
  if (!plainObject(value)) throw new CatalogFailure("invalid_request");
  const keys = Object.keys(value);
  if (
    keys.length !== diffCountFields.length ||
    keys.some((key) => !(diffCountFields as readonly string[]).includes(key))
  )
    throw new CatalogFailure("invalid_request");
  for (const field of diffCountFields) {
    const count = value[field];
    if (!Number.isSafeInteger(count) || (count as number) < 0)
      throw new CatalogFailure("invalid_request");
  }
  return value as DiffCounts;
}

/**
 * The apply body, strictly: the version, the digest and the seven counts a
 * check returned, and `confirmed: true` when the operator gave the confirmation
 * the check asked for; nothing else. A version that is not a release version, a
 * digest that is not lowercase SHA-256 hex, or counts that are missing or not
 * whole numbers cannot have come from a page that read a check, and are a
 * malformed request rather than a stale preview: a tab opened before the counts
 * existed sends only `{version, digest}`, and never applies anything.
 */
export function parseApplyRequest(body: Record<string, unknown>): ApplyRequest {
  if (!plainObject(body)) throw new CatalogFailure("invalid_request");
  const { confirmed, ...rest } = body;
  const keys = Object.keys(rest);
  if (
    keys.length !== applyFields.length ||
    keys.some((key) => !applyFields.includes(key))
  )
    throw new CatalogFailure("invalid_request");
  const { version, digest, counts } = rest;
  if (
    !isReleaseVersion(version) ||
    typeof digest !== "string" ||
    !sha256Hex.test(digest) ||
    // Absent, or given: a page sends it only once the operator ticked it.
    (confirmed !== undefined && confirmed !== true)
  )
    throw new CatalogFailure("invalid_request");
  return {
    version,
    digest,
    counts: parseCounts(counts),
    confirmed: confirmed === true,
  };
}

/**
 * Holds an apply to what its page showed, once the diff recomputed under the
 * lock has the previewed digest. Counts that differ from the diff's mean the
 * page dropped or never read a group, so the apply is as stale as a different
 * diff (`stale_preview`). A diff that needs the operator's confirmation
 * without it is a malformed request: the page cannot send Apply until it is
 * ticked, so only a hand-made request leaves it out.
 */
export function verifyApplyRequest(
  diff: DictionaryDiff,
  dictionary: DictionarySnapshot,
  request: ApplyRequest,
): void {
  const counts = diffCounts(diff);
  if (diffCountFields.some((field) => counts[field] !== request.counts[field]))
    throw new DictionaryFailure("stale_preview");
  if (needsConfirmation(diff, dictionary) && !request.confirmed)
    throw new CatalogFailure("invalid_request");
}
