import assert from "node:assert/strict";
import test from "node:test";
import {
  letGo,
  look,
  movedTo,
  opened,
  pressed,
  restsAt,
  sectionRead,
  wayTo,
  type Page,
  type Reading,
} from "../../src/components/public/contents-state";

/*
 * Epic 11, ticket 3: which entry of an article's contents is marked, without a
 * browser (EXPERIENCE.md "目录"). The section that is being read is, down to the
 * last one; an entry somebody pressed or opened the page with stays marked until
 * they go on. That the browser scrolls to the right place, and says so in the
 * events this is fed with, is `tests/browser/public-pages.ts`.
 */

/** An article: where its headings are, how long it is, and the window's height. */
type Article = { headings: number[]; length: number; height: number };
const at = ({ headings, length, height }: Article, scrolled: number): Page => ({
  height,
  scrolled,
  end: length - height,
  tops: headings.map((heading) => heading - scrolled),
});
/** Where a link to a heading leaves the page. */
const restOf = (article: Article, entry: number) =>
  Math.max(
    0,
    Math.min(
      article.length - article.height,
      article.headings[entry] - restsAt,
    ),
  );

// Long sections, short ones, and three at the end that never get to the top.
const guide: Article = {
  headings: [600, 1200, 1330, 2400, 2560, 2700],
  length: 3100,
  height: 900,
};
const nowhere = -1;
const read = (article: Article, scrolled: number) =>
  sectionRead(at(article, scrolled));

test("the section being read is the last whose heading is in the top third", () => {
  assert.equal(read(guide, 0), 0, "before the first heading, the first");
  // Its heading is 301px from the top, and then 300.
  assert.equal(read(guide, 1200 - 301), 0);
  assert.equal(read(guide, 1200 - 300), 1);
  assert.equal(read(guide, 1330 - 300), 2);
  // And again on the way back.
  assert.equal(read(guide, 1330 - 301), 1);
});

test("every section gets its turn, one after the other, whatever the window and however short the last ones are", () => {
  for (const height of [320, 620, 720, 900, 1400, 2200])
    for (const headings of [
      guide.headings,
      [600, 640, 680, 720, 760, 800],
      [600, 1000, 2900, 2940, 2980, 3020],
    ]) {
      const article = { headings, length: 3100, height };
      const seen: number[] = [];
      for (let scrolled = 0; scrolled <= 3100 - height; scrolled++) {
        const entry = read(article, scrolled);
        if (entry !== seen.at(-1)) seen.push(entry);
      }
      // In a high window the top third may hold several short ones from the
      // start; from there on none is passed over, and none comes back.
      assert.deepEqual(
        seen,
        [0, 1, 2, 3, 4, 5].slice(seen[0]),
        `${headings.join()} in ${height}px`,
      );
      if (height <= 1400) assert.equal(seen[0], 0);
    }
});

test("a page that cannot be scrolled is at its first section", () => {
  const short = { ...guide, height: 3100 };
  assert.equal(read(short, 0), 0);
  // One pixel less, and the end of the page is its end after all.
  assert.equal(read({ ...guide, height: 3098 }, 2), 5);
});

/** Presses an entry and lets the page glide there, a tenth of the way at a time. */
const glide = (article: Article, from: number, entry: number) => {
  const to = restOf(article, entry);
  let reading: Reading = pressed(at(article, from), entry);
  assert.equal(reading.entry, entry, "marked at once");
  // The browser writes the URL first, and says so.
  reading = movedTo(reading, entry);
  for (let part = 1; part <= 10; part++) {
    const scrolled = Math.round(from + ((to - from) * part) / 10);
    reading = look(reading, at(article, scrolled), entry);
    assert.equal(reading.entry, entry, `${part} tenths of the way`);
  }
  return reading;
};

test("an entry somebody pressed is marked at once, on the whole way there, and stays marked", () => {
  for (const from of [0, 700, 2200])
    guide.headings.forEach((_, entry) => {
      const there = restOf(guide, entry);
      const reading = glide(guide, from, entry);
      // Whatever measures the page again finds it where it was: a resize that
      // changes nothing, a font, the last scroll event.
      const again = look(reading, at(guide, there + 0.4), entry);
      assert.equal(again.entry, entry);
    });
  // Where the line would say something else, so that holding it matters.
  assert.equal(read(guide, restOf(guide, 1)), 2);
  assert.equal(read(guide, restOf(guide, 3)), 5);
  // Pressed again where the page already is.
  const here = restOf(guide, 1);
  const twice = pressed(at(guide, here), 1);
  assert.equal(look(movedTo(twice, 1), at(guide, here), 1).entry, 1);
});

test("it is let go as soon as the reader goes on, announced or not", () => {
  const there = restOf(guide, 1);
  const held = glide(guide, 0, 1);
  // A wheel, a finger or a key: nothing changes until the page moves, and then
  // the page's own place counts, even one pixel on.
  const free = letGo(held);
  assert.equal(free.entry, 1);
  assert.equal(look(free, at(guide, there + 1), 1).entry, 2);
  // Dragging the scroll bar, finding a word in the page, a screen reader: only
  // the scroll itself.
  assert.equal(look(held, at(guide, there + 40), 1).entry, 2);
  assert.equal(look(held, at(guide, 0), 1).entry, 0);
  // On the way, too: it turns back, or goes past.
  const onTheWay = look(pressed(at(guide, 0), 3), at(guide, 900), 3);
  assert.equal(onTheWay.entry, 3);
  assert.equal(look(onTheWay, at(guide, 700), 3).entry, 0);
  // Let go, it does not come back by itself when the reader passes the place.
  const past = look(free, at(guide, there + 300), 1);
  assert.equal(look(past, at(guide, there), 1).entry, 2);
});

test("Back and Forward mark the section in the URL again, or where the page was left", () => {
  const first = glide(guide, 0, 1);
  const second = glide(guide, restOf(guide, 1), 3);
  assert.equal(second.entry, 3);
  // Back to the first press: the browser changes the URL, then the place.
  let reading = movedTo(second, 1);
  reading = look(reading, at(guide, restOf(guide, 1)), 1);
  assert.equal(reading.entry, first.entry);
  // And stays, as after the press, until the reader goes on.
  assert.equal(look(reading, at(guide, restOf(guide, 1)), 1).entry, 1);
  // Back to before any press, where the reader had been in the third section.
  reading = movedTo(reading, nowhere);
  assert.equal(look(reading, at(guide, 1100), nowhere).entry, 2);
  // Back to an entry whose reader had read on before pressing the next one.
  reading = movedTo(second, 1);
  assert.equal(look(reading, at(guide, 1500), 1).entry, 2);
});

test("a page opened with a section is at that section, and one opened without at the first", () => {
  guide.headings.forEach((_, entry) => {
    // The browser may measure before it has gone there.
    let reading = look(opened, at(guide, 0), entry);
    reading = look(reading, at(guide, restOf(guide, entry)), entry);
    assert.equal(reading.entry, entry);
  });
  assert.equal(look(opened, at(guide, 0), nowhere).entry, 0);
  // Reloaded further down, with a section in the URL that is long past.
  assert.equal(look(opened, at(guide, 2200), 0).entry, 5);
});

test("how far it is to a heading ends at the end of the page", () => {
  assert.equal(wayTo(at(guide, 0), 1), 1200 - restsAt);
  assert.equal(wayTo(at(guide, 1200 - restsAt), 1), 0);
  assert.equal(wayTo(at(guide, 1300), 1), 1300 - (1200 - restsAt));
  // The last heading cannot get to its place: the end is as near as it goes.
  assert.equal(wayTo(at(guide, 2200), 5), 0);
  assert.equal(wayTo(at(guide, 2150), 5), 50);
});
