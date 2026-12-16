import type { SelectOption } from "@/components/ui/select-field";

/*
 * Epic 10 story 3: which countries or regions and subdivisions a location
 * picker offers, and where the word "retired" goes. Pure on purpose (no React),
 * so the client tests read the rules without a browser.
 *
 * A retired code is one an ISO 3166 sync no longer finds in any release
 * (`retired_at`). It is a state to fix, never an error: a stored one stays
 * selected and visible, marked, until its owner picks another or clears it, and
 * nothing offers it anew. The server applies the same rule on save.
 */

/** The word after a code ISO 3166 no longer lists, wherever the code is shown. */
export const retiredWord = "retired";

export type DictionaryEntry = { code: string; name: string; retired: boolean };

/**
 * What a picker offers: the valid entries, plus the selected one when it is
 * retired, which stays so the form shows what is saved. Only a stored value can
 * be a selected retired one, since nothing else offers it; once the user picks
 * another value, it leaves the list.
 */
export function offeredEntries<T extends DictionaryEntry>(
  entries: readonly T[],
  selected: string,
): T[] {
  // A list from before the flag existed reads every entry as valid.
  return entries.filter((entry) => !entry.retired || entry.code === selected);
}

// The mark rides beside the label, never inside it: the picker draws it as its
// own ink-secondary element, which the label's truncation cannot cut. Codes
// ride as explicit search keywords so searching "HK" or "CA" finds them without
// ever searching internal UUID values or the empty-choice sentinel.
const option = (
  value: string,
  label: string,
  retired: boolean,
  keywords?: string[],
): SelectOption => ({
  value,
  label,
  ...(retired ? { mark: retiredWord } : {}),
  ...(keywords && keywords.length > 0 ? { keywords } : {}),
});

export function countryOptions(
  countries: readonly DictionaryEntry[],
  selected: string,
): SelectOption[] {
  return offeredEntries(countries, selected).map((country) =>
    option(country.code, country.name, country.retired, [country.code]),
  );
}

export function subdivisionOptions(
  subdivisions: readonly DictionaryEntry[],
  selected: string,
): SelectOption[] {
  return offeredEntries(subdivisions, selected).map((subdivision) =>
    option(
      subdivision.code,
      `${subdivision.name} (${subdivision.code})`,
      subdivision.retired,
      [subdivision.code],
    ),
  );
}

/**
 * Shared option list for a subdivision `SelectField` across `LocationFields`
 * and `RetiredSubdivisionForm`: while a country's subdivisions are loading or
 * failed to load (`pending`), preserve any already-stored code as a single
 * placeholder option instead of showing "No subdivision".
 */
export function subdivisionFieldOptions(
  subdivisions: readonly DictionaryEntry[],
  selected: string,
  pending: boolean,
  retiredMark = false,
): SelectOption[] {
  if (pending)
    return selected
      ? [
          retiredMark
            ? { value: selected, label: selected, mark: retiredWord }
            : { value: selected, label: selected },
        ]
      : [];
  return subdivisionOptions(subdivisions, selected);
}

/** A retired subdivision a record's prefixes use, as Replace… offers it. */
export type RetiredSubdivisionInUse = { countryCode: string; code: string };

/**
 * Replace… (review finding A13): the retired subdivisions the listed prefixes
 * use, once each, by code. Inactive prefixes count, since a move takes every
 * prefix on the code. A subdivision of a retired country or region is left
 * out: replacing the country is not offered, and those prefixes keep their
 * per-prefix edit. Only the rows the page has read can be grouped; the move
 * itself takes every prefix of the record on the code.
 */
export function retiredSubdivisionsInUse(
  rows: readonly {
    countryCode: string | null;
    subdivisionCode: string | null;
    subdivisionRetired?: boolean;
  }[],
  countries: readonly DictionaryEntry[] | null,
): RetiredSubdivisionInUse[] {
  const retiredCountries = new Set(
    (countries ?? [])
      .filter((country) => country.retired)
      .map((country) => country.code),
  );
  const found = new Map<string, RetiredSubdivisionInUse>();
  for (const row of rows) {
    if (!row.subdivisionRetired || !row.countryCode || !row.subdivisionCode)
      continue;
    if (retiredCountries.has(row.countryCode)) continue;
    found.set(`${row.countryCode}-${row.subdivisionCode}`, {
      countryCode: row.countryCode,
      code: row.subdivisionCode,
    });
  }
  return [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry);
}

/** One piece of a one-line location, and whether its code is retired. */
export type LocationPart = { text: string; retired: boolean };

/**
 * A stored location as the lists show it, `Hong Kong · NKT · Kowloon · 999077`,
 * one part per level so each retired code can carry its mark in place. The
 * subdivision's state comes with the row (`subdivisionRetired`); the country's
 * from the public countries list. `null` when there is no country, the only
 * state without a location.
 */
export function locationParts(
  location: {
    countryCode: string | null;
    subdivisionCode: string | null;
    subdivisionRetired?: boolean;
    cityId: string | null;
    zipcodeId: string | null;
  },
  dictionaries: {
    countries: readonly DictionaryEntry[] | null;
    cities: readonly { id: string; name: string }[] | null;
    zipcodes: readonly { id: string; code: string }[] | null;
  },
): LocationPart[] | null {
  if (!location.countryCode) return null;
  const country = dictionaries.countries?.find(
    (row) => row.code === location.countryCode,
  );
  const parts: LocationPart[] = [
    {
      text: country?.name ?? location.countryCode,
      retired: Boolean(country?.retired),
    },
  ];
  if (location.subdivisionCode)
    parts.push({
      text: location.subdivisionCode,
      retired: Boolean(location.subdivisionRetired),
    });
  const city = location.cityId
    ? dictionaries.cities?.find((row) => row.id === location.cityId)?.name
    : undefined;
  if (city) parts.push({ text: city, retired: false });
  const zipcode = location.zipcodeId
    ? dictionaries.zipcodes?.find((row) => row.id === location.zipcodeId)?.code
    : undefined;
  if (zipcode) parts.push({ text: zipcode, retired: false });
  return parts;
}

/**
 * Whether a page of rows names a city or zipcode the lists it would be drawn
 * with lack: one Replace… moved, in this tab or another, has a new id, and the
 * row would show its location without the name (ticket 4). The page then
 * reads the owner's entries again before it shows the rows.
 */
export function entriesMissing(
  rows: readonly { cityId: string | null; zipcodeId: string | null }[],
  lists: {
    cities: readonly { id: string }[];
    zipcodes: readonly { id: string }[];
  },
): boolean {
  const cities = new Set(lists.cities.map((city) => city.id));
  const zipcodes = new Set(lists.zipcodes.map((zipcode) => zipcode.id));
  return rows.some(
    (row) =>
      (row.cityId ? !cities.has(row.cityId) : false) ||
      (row.zipcodeId ? !zipcodes.has(row.zipcodeId) : false),
  );
}

/**
 * The owner's entries for a list that grows by a page: the fresh lists as
 * read, then the old entries they lack, which the rows already on screen may
 * still name. A first page replaces every row and takes the fresh lists alone.
 */
export function keptEntries<C extends { id: string }, Z extends { id: string }>(
  fresh: { cities: C[]; zipcodes: Z[] },
  old: { cities: readonly C[]; zipcodes: readonly Z[] } | null,
): { cities: C[]; zipcodes: Z[] } {
  if (!old) return fresh;
  const kept = <T extends { id: string }>(now: T[], before: readonly T[]) => {
    const read = new Set(now.map((entry) => entry.id));
    return [...now, ...before.filter((entry) => !read.has(entry.id))];
  };
  return {
    cities: kept(fresh.cities, old.cities),
    zipcodes: kept(fresh.zipcodes, old.zipcodes),
  };
}
