import assert from "node:assert/strict";
import test from "node:test";
import {
  byCount,
  rankTones,
  runIndexAt,
  runIndexAtX,
  type CountryCount,
} from "../../src/lib/client/strip";

/*
 * The address strip's pure arithmetic (retro V15): the runs↔index mapping, the
 * dense coordinate→index math and the Top3+Other tone ranking, pinned without
 * a DOM. The strip itself only feeds these functions the payload the server
 * produced, so the contracts below are the ones the hover scrub, the keyboard
 * walk and the legend all lean on.
 */

type Run = {
  country: string;
  countryName: string;
  countryRetired: boolean;
  city: string;
  start: number;
  length: number;
  cidrs?: string[];
};

const runOf = (
  country: string,
  countryName: string,
  city: string,
  start: number,
  length: number,
): Run => ({
  country,
  countryName,
  countryRetired: false,
  city,
  start,
  length,
});

const runs: Run[] = [
  runOf("JP", "Japan", "Tokyo", 0, 2),
  runOf("JP", "Japan", "Osaka", 2, 1),
  runOf("DE", "Germany", "", 3, 2),
];

test("runIndexAt maps a prefix index onto its run", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((index) => runIndexAt(runs, index)),
    [0, 0, 1, 2, 2],
  );
});

test("runIndexAt answers the first run before its start and on an empty list", () => {
  assert.equal(runIndexAt(runs, -1), 0);
  assert.equal(runIndexAt([], 4), 0);
});

test("runIndexAtX turns a pointer position into a clamped run index", () => {
  const run = runs[0]; // start 0, length 2
  const box = { left: 100, width: 200 };
  // The strip's own left edge and a click before it clamp to the first prefix.
  assert.equal(runIndexAtX(run, 100, box), 0);
  assert.equal(runIndexAtX(run, 0, box), 0);
  // Halfway across the box is the run's second prefix.
  assert.equal(runIndexAtX(run, 200, box), 1);
  // The right edge and beyond clamp to the last prefix.
  assert.equal(runIndexAtX(run, 300, box), 1);
  assert.equal(runIndexAtX(run, 400, box), 1);
});

test("runIndexAtX adds the run's start offset", () => {
  const later = runs[2]; // start 3, length 2
  const box = { left: 0, width: 100 };
  assert.equal(runIndexAtX(later, 25, box), 3);
  assert.equal(runIndexAtX(later, 75, box), 4);
});

const country = (code: string, prefixes: number): CountryCount => ({
  code,
  name: code,
  retired: false,
  prefixes,
});

test("rankTones gives the top three countries a tone each and folds the rest into 3", () => {
  const tones = rankTones([
    country("JP", 30),
    country("DE", 20),
    country("SG", 10),
    country("US", 5),
    country("FR", 1),
  ]);
  assert.equal(tones.get("JP"), 1);
  assert.equal(tones.get("DE"), 2);
  assert.equal(tones.get("SG"), 3);
  assert.equal(tones.get("US"), 3); // "Other" shares the third tone
  assert.equal(tones.get("FR"), 3);
});

test("rankTones keeps tie ranks stable by country code", () => {
  const tones = rankTones([
    country("ZZ", 10),
    country("AA", 10),
    country("MM", 10),
    country("BB", 10),
  ]);
  // Equal counts fall back to code order, so the tones are deterministic and
  // the same input always paints the same strip.
  assert.equal(tones.get("AA"), 1);
  assert.equal(tones.get("BB"), 2);
  assert.equal(tones.get("MM"), 3);
  assert.equal(tones.get("ZZ"), 3);
});

test("byCount orders by count then code", () => {
  const sorted = [country("ZZ", 1), country("AA", 2), country("BB", 2)].sort(
    byCount,
  );
  assert.deepEqual(
    sorted.map((entry) => entry.code),
    ["AA", "BB", "ZZ"],
  );
});
