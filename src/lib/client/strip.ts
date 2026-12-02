import type { OverviewStrips } from "@/infra/db/overview";

/*
 * The address strip's pure arithmetic (story 8.4/8.5; extracted by the retro's
 * V15 batch so it can be unit-tested without a DOM): the runs↔index mapping,
 * the dense coordinate→index math, and the Top3+Other tone ranking the strip
 * and the legend share. No React, no side effects — the components in
 * `address-strip.tsx` are the only callers.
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
export function runIndexAt(list: StripRun[], index: number): number {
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
