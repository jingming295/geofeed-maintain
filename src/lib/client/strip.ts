import type { OverviewStrips } from "@/infra/db/overview";

/*
 * The address strip's pure arithmetic (story 8.4/8.5; extracted by the retro's
 * V15 batch so it can be unit-tested without a DOM): the runs↔index mapping,
 * the dense coordinate→index math, the Top3+Other tone ranking the strip and
 * the legend share, and the two orders a strip can be drawn in (DESIGN.md
 * "Components · Strip order"). No React, no side effects: the components in
 * `address-strip.tsx` and `strip-order.tsx` call these, and so does the
 * Overview page on the server, so the server's HTML, the hydration and the
 * toggle's visibility all come from one arrangement.
 */

type StripRun = OverviewStrips["runs"][number];

/**
 * Raw per-country prefix counts across the page; ranking happens client-side.
 * `retired` says an ISO 3166 sync retired the country or region, which the
 * legend marks after its name.
 */
export type CountryCount = {
  code: string;
  name: string;
  retired: boolean;
  prefixes: number;
};

/** The tone ranks the strip paints: top 3 countries, everything else geo-3. */
export type Tone = 1 | 2 | 3;

export function byCount(a: CountryCount, b: CountryCount): number {
  return b.prefixes - a.prefixes || (a.code < b.code ? -1 : 1);
}

/** Top 3 countries by prefix count get a tone each; the rest fold into geo-3. */
export function rankTones(countries: CountryCount[]): Map<string, Tone> {
  const tones = new Map<string, Tone>();
  [...countries].sort(byCount).forEach((country, index) => {
    tones.set(country.code, (index < 3 ? index + 1 : 3) as Tone);
  });
  return tones;
}

/**
 * The run a prefix index sits in: runs are listed by ascending `start`, so
 * the last run whose `start` is ≤ the index owns it. An index before the first
 * run's start (or in an empty list) answers run 0 — the strip's own callers
 * only pass indexes the payload produced.
 */
export function runIndexAt(list: readonly StripRun[], index: number): number {
  let found = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i].start <= index) found = i;
    else break;
  }
  return found;
}

/**
 * The dense coordinate arithmetic: where inside a run a clientX lands,
 * expressed as the run's own prefix index. Clamped to the run's bounds so a
 * pointer at either edge of the strip still names a real prefix.
 */
export function runIndexAtX(
  run: StripRun,
  clientX: number,
  box: { left: number; width: number },
): number {
  const k = Math.floor(((clientX - box.left) / box.width) * run.length);
  return run.start + Math.min(Math.max(k, 0), run.length - 1);
}

/** The place a run is named by: its city, or its country when city-level. */
export const placeOf = (run: StripRun): string => run.city || run.countryName;

/*
 * The two orders a strip can be drawn in (DESIGN.md "Components · Strip
 * order"): Address, the CIDR order the server sends, and Location, every
 * place gathered into one segment. The choice lives in one cookie of this
 * browser, so the server renders the remembered order and the other one never
 * flashes.
 */
export type StripOrder = "address" | "location";

export const stripOrderCookie = "ledger-strip-order";

/** Exactly `location` is Location; anything else, or no cookie, is Address. */
export function parseStripOrder(value: string | undefined): StripOrder {
  return value === "location" ? "location" : "address";
}

/*
 * The order a `Cookie` string (the browser's `document.cookie`) holds, read the
 * way the server reads the request's: pairs split on ";", the value
 * URI-decoded, a pair that does not decode skipped, and the last pair of a name
 * winning. The hydration then starts from what the server rendered.
 */
export function stripOrderFrom(cookie: string): StripOrder {
  let value: string | undefined;
  for (const pair of cookie.split(/; */)) {
    const at = pair.indexOf("=");
    if ((at === -1 ? pair : pair.slice(0, at)) !== stripOrderCookie) continue;
    if (at === -1) {
      value = "true";
      continue;
    }
    try {
      value = decodeURIComponent(pair.slice(at + 1));
    } catch {
      // Not a value the server could read either: the pair is skipped.
    }
  }
  return parseStripOrder(value);
}

/** Where a drawn run's prefixes sit in address order: one CIDR island each. */
export type RunSource = { start: number; length: number };

/*
 * A run as the strip draws it. `start` and `length` are display coordinates,
 * contiguous and ascending like the server's runs, so `runIndexAt` and the
 * dense arithmetic work on them unchanged; `sources` lists the address-order
 * islands the run gathers, in CIDR order, and `breakBefore` asks for the wider
 * gap that separates one country or region from the next.
 */
export type ArrangedRun = StripRun & {
  sources: RunSource[];
  breakBefore: boolean;
};

// Code-unit order, never `localeCompare`: the server and every browser must
// arrange a strip the same way, whatever their locale.
const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/*
 * The runs a strip draws in `order`. Address keeps the server's runs, each its
 * own source. Location gathers the runs of one place (country and city, the
 * key the highlight links segments by) into one run, keeping CIDR order inside
 * it, and orders the places by:
 *   1. the country or region's place in the legend (`byCount` over the page's
 *      counts), a country missing from it last, by code;
 *   2. the place's prefix count in this record, most first;
 *   3. its name (`placeOf`);
 *   4. its city, the country-level place first.
 * Then `start` is numbered again from 0, `cidrs` and `details` are joined in
 * the same order, and a run whose country differs from the previous run's
 * breaks before it.
 */
export function arrangeRuns(
  runs: readonly StripRun[],
  order: StripOrder,
  countries: readonly CountryCount[],
): ArrangedRun[] {
  if (order === "address")
    return runs.map((run) => ({
      ...run,
      sources: [{ start: run.start, length: run.length }],
      breakBefore: false,
    }));

  const rank = new Map(
    [...countries].sort(byCount).map((country, index) => [country.code, index]),
  );
  const rankOf = (code: string) => rank.get(code) ?? rank.size;
  const groups = new Map<string, StripRun[]>();
  for (const run of runs) {
    const key = `${run.country} ${run.city}`;
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }
  const places = [...groups.values()].map((group) => ({
    first: group[0],
    runs: group,
    length: group.reduce((sum, run) => sum + run.length, 0),
  }));
  places.sort(
    (a, b) =>
      rankOf(a.first.country) - rankOf(b.first.country) ||
      compareText(a.first.country, b.first.country) ||
      b.length - a.length ||
      compareText(placeOf(a.first), placeOf(b.first)) ||
      compareText(a.first.city, b.first.city),
  );

  let start = 0;
  return places.map((place, index) => {
    const { first, runs: group, length } = place;
    const cidrs = group.every((run) => run.cidrs)
      ? group.flatMap((run) => run.cidrs ?? [])
      : undefined;
    const details = group.every((run) => run.details)
      ? group.flatMap((run) => run.details ?? [])
      : undefined;
    const arranged: ArrangedRun = {
      country: first.country,
      countryName: first.countryName,
      countryRetired: first.countryRetired,
      city: first.city,
      start,
      length,
      ...(cidrs ? { cidrs } : {}),
      ...(details ? { details } : {}),
      sources: group.map((run) => ({ start: run.start, length: run.length })),
      breakBefore:
        index > 0 && first.country !== places[index - 1].first.country,
    };
    start += length;
    return arranged;
  });
}

/*
 * The address-order index of the prefix drawn at display index `index`: the
 * server's coordinate, which a dense card's read must send. Address order maps
 * every index to itself; an index outside the strip names no prefix (`null`),
 * never one extrapolated past either end.
 */
export function sourceIndexAt(
  list: readonly ArrangedRun[],
  index: number,
): number | null {
  const run = list[runIndexAt(list, index)];
  if (!run || index < run.start || index >= run.start + run.length) return null;
  let offset = index - run.start;
  for (const source of run.sources) {
    if (offset < source.length) return source.start + offset;
    offset -= source.length;
  }
  return null;
}

/*
 * Whether the two orders draw this strip differently: the location
 * arrangement breaks between countries or regions somewhere, or its places are
 * not the address runs one for one (a place split over islands, or places out
 * of count order). The Overview offers the toggle only when some strip answers
 * yes; otherwise both orders draw every strip the same.
 */
export function stripOrderMatters(
  runs: readonly StripRun[],
  countries: readonly CountryCount[],
): boolean {
  const arranged = arrangeRuns(runs, "location", countries);
  return (
    arranged.length !== runs.length ||
    arranged.some(
      (run, index) =>
        run.breakBefore ||
        run.country !== runs[index].country ||
        run.city !== runs[index].city,
    )
  );
}
