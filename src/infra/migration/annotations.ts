// One definition of "the same annotation", shared by the import's reconciliation
// and the cutover gate.
//
// The two sides do not store the same thing: a legacy Prefix points at the old
// *global* dictionary by id, while a target Prefix points at a copy of those rows
// that belongs to one account. Comparing ids would therefore always disagree, and
// comparing only the four foreign columns would miss a city that was renamed. The
// facts below are the smallest shape that answers the operator's question — same
// country, same subdivision, same city name, same zipcode code — without inventing
// anything: a reference the copy cannot resolve becomes `null` facts, and a
// reconciliation reports that instead of guessing.

import type { PoolClient } from "pg";
import {
  normalizeLocationText,
  parseCountryCode,
  parseSubdivisionCode,
} from "../../modules/catalog/domain/location";
import type {
  LegacyCity,
  LegacyCountry,
  LegacyPrefix,
  LegacySubdivision,
  LegacyZipcode,
} from "./legacy-sqlite";

export type AnnotationFacts = {
  countryCode: string | null;
  subdivisionCode: string | null;
  city: string | null;
  zipcode: string | null;
};

/** The four maps an annotation resolves against. */
export type AnnotationIndex = {
  countries: Map<number, LegacyCountry>;
  subdivisions: Map<number, LegacySubdivision>;
  cities: Map<number, LegacyCity>;
  zipcodes: Map<number, LegacyZipcode>;
};

const empty: AnnotationFacts = {
  countryCode: null,
  subdivisionCode: null,
  city: null,
  zipcode: null,
};

/**
 * The legacy annotation as facts, or `null` when the copy cannot describe it at
 * all (a referenced dictionary row is missing or soft-deleted, or a code the
 * catalog domain would refuse). The preflight reports those rows, and the import
 * refuses them, so `null` never silently becomes "no annotation".
 */
export function legacyAnnotation(
  index: AnnotationIndex,
  prefix: LegacyPrefix,
): AnnotationFacts | null {
  try {
    const country =
      prefix.countryId === null
        ? null
        : (index.countries.get(prefix.countryId) ?? null);
    const subdivision =
      prefix.subdivisionId === null
        ? null
        : (index.subdivisions.get(prefix.subdivisionId) ?? null);
    const city =
      prefix.cityId === null ? null : (index.cities.get(prefix.cityId) ?? null);
    const zipcode =
      prefix.zipcodeId === null
        ? null
        : (index.zipcodes.get(prefix.zipcodeId) ?? null);
    if (
      (prefix.countryId !== null && (!country || country.isDeleted)) ||
      (prefix.subdivisionId !== null &&
        (!subdivision || subdivision.isDeleted)) ||
      (prefix.cityId !== null && (!city || city.isDeleted)) ||
      (prefix.zipcodeId !== null && (!zipcode || zipcode.isDeleted))
    )
      return null;
    return {
      countryCode: country ? parseCountryCode(country.alpha2Code) : null,
      subdivisionCode: subdivision
        ? parseSubdivisionCode(subdivision.code)
        : null,
      // The spelling the import stores (`normalizeLocationText`, as every
      // city and zipcode write does), so a legacy name that only differs by
      // it names the same row.
      city: city ? normalizeLocationText(city.name) : null,
      zipcode: zipcode ? normalizeLocationText(zipcode.code) : null,
    };
  } catch {
    return null;
  }
}

/** A target prefix's annotation, as read by `readTargetAnnotation`. */
export type TargetAnnotationRow = {
  country_code: string | null;
  subdivision_code: string | null;
  city: string | null;
  zipcode: string | null;
};

export function targetAnnotation(row: TargetAnnotationRow): AnnotationFacts {
  return {
    countryCode: row.country_code,
    subdivisionCode: row.subdivision_code,
    city: row.city,
    zipcode: row.zipcode,
  };
}

/**
 * The target's own dictionary rows are joined by owner, because a prefix may only
 * reference its own account's copy — a wrong owner is a broken row, and reporting
 * it as "no city" is what the difference report should say.
 */
export async function readTargetAnnotation(
  tx: Pick<PoolClient, "query">,
  prefixId: string,
): Promise<AnnotationFacts> {
  const row = (
    await tx.query<TargetAnnotationRow>(
      `SELECT p.country_code, p.subdivision_code, c.name AS city, z.code AS zipcode
         FROM prefixes p
         LEFT JOIN cities c ON c.id = p.city_id AND c.user_id = p.user_id
         LEFT JOIN zipcodes z ON z.id = p.zipcode_id AND z.user_id = p.user_id
        WHERE p.id = $1`,
      [prefixId],
    )
  ).rows[0];
  return row ? targetAnnotation(row) : empty;
}

/**
 * Same country, subdivision, city name and zipcode code — nothing else. The
 * name and code ignore case, as an account's dictionary does
 * (`cities_name_unique`, `zipcodes_code_unique`): the import maps legacy rows
 * that differ only in case onto one target row, whose spelling is the first
 * imported, so a prefix annotated with the other spelling is still the same.
 * Both sides are normalised first (NFC, one space per whitespace run,
 * trimmed; 2026-11-22), as the import normalises before it merges, so a
 * target row stored before that rule still compares by its normalised text.
 */
export function sameAnnotation(
  left: AnnotationFacts,
  right: AnnotationFacts,
): boolean {
  return (
    left.countryCode === right.countryCode &&
    left.subdivisionCode === right.subdivisionCode &&
    folded(left.city) === folded(right.city) &&
    folded(left.zipcode) === folded(right.zipcode)
  );
}

const folded = (value: string | null): string | null =>
  value === null ? null : normalizeLocationText(value).toLowerCase();
