/*
 * An article's contents without a browser: which entry is marked while somebody
 * reads (DESIGN.md "公开页 · Contents"). `contents.tsx` measures the page, asks
 * here, and draws the answer.
 *
 * A heading counts as read once it is in the top third of the window. Through
 * the last screenful that line moves on down to the bottom, because the last
 * headings can never get up there. An entry somebody pressed, or opened the page
 * with, stays marked instead until the reader goes on: next to short sections
 * the line would already be in the one after it.
 */

/** Where the page stands, in pixels. */
export type Page = {
  /** The height of the window. */
  height: number;
  /** How far the page is scrolled, and how far it can be. */
  scrolled: number;
  end: number;
  /** Each heading's distance from the top of the window, in the page's order. */
  tops: readonly number[];
};

/** Where a link to a heading leaves it: `scroll-mt-[32px]` in `article.tsx`. */
export const restsAt = 32;

/** Browsers stop on whole pixels, or on parts of one when the page is zoomed. */
const close = 2;

/** The section that is being read; before the first heading, the first. */
export function sectionRead({ height, scrolled, end, tops }: Page): number {
  if (end < 1 || height < 1) return 0;
  const last = Math.min(height, end);
  const through = Math.max(0, Math.min(1, 1 - (end - scrolled) / last));
  const line = (height / 3) * (1 + 2 * through);
  return Math.max(
    0,
    tops.findLastIndex((top) => top <= line),
  );
}

/**
 * How far the page is from where a link to this heading leaves it, clamped to
 * the scrollable range `[0, max(0, end)]` so headings above `restsAt`, rubber-
 * band overscroll, unscrollable pages and missing targets never distort it.
 */
export function wayTo({ scrolled, end, tops }: Page, entry: number): number {
  const top = tops[entry];
  if (top === undefined || !Number.isFinite(top)) return 0;
  const limit = Math.max(0, end);
  const at = Math.max(0, Math.min(limit, scrolled));
  const goal = Math.max(0, Math.min(limit, scrolled + top - restsAt));
  return Math.abs(goal - at);
}

export type Reading = {
  /** The entry that is marked. */
  entry: number;
  /** While it is held there: how far the page still is from its heading. */
  held?: number;
  /**
   * Nobody has moved the page since it was opened, or since Back or Forward
   * brought an earlier place back: the section in the URL is where it stands.
   */
  fresh: boolean;
};

export const opened: Reading = { entry: 0, fresh: true };

const hasHeading = (tops: readonly number[], entry: number): boolean =>
  entry >= 0 && Number.isFinite(tops[entry]);

/** Somebody pressed an entry: it is marked at once, and held if its heading exists. */
export const pressed = (page: Page, entry: number): Reading =>
  hasHeading(page.tops, entry)
    ? { entry, held: wayTo(page, entry), fresh: false }
    : { entry, fresh: false };

/**
 * A wheel, a finger or a key that moves the page: from now on it is the reader who
 * does. Nothing else counts, for it may belong to the press itself: the second
 * half of a double click, or an Enter that is held down.
 */
export const letGo = ({ entry }: Reading): Reading => ({ entry, fresh: false });

/**
 * The browser has changed the URL in place. After a press that is the press's
 * own doing; anything else is Back, Forward or a link in the text, which bring
 * their place with them.
 */
export const movedTo = (reading: Reading, named: number): Reading =>
  reading.held !== undefined && reading.entry === named
    ? reading
    : { entry: reading.entry, fresh: true };

/** The page has moved, or changed its size. `named` is the URL's entry, or -1. */
export function look(reading: Reading, page: Page, named: number): Reading {
  const { entry, held, fresh } = reading;
  if (held !== undefined && hasHeading(page.tops, entry)) {
    // On its way to the heading, or there. A scroll that leads away from it is
    // the reader's own, even one that no wheel, finger or key announced.
    const way = wayTo(page, entry);
    if (way <= Math.max(held, close)) return { entry, held: way, fresh };
  }
  if (
    fresh &&
    named >= 0 &&
    hasHeading(page.tops, named) &&
    wayTo(page, named) <= close
  )
    return { entry: named, held: 0, fresh };
  return { entry: sectionRead(page), fresh };
}
