import assert from "node:assert/strict";
import test from "node:test";
import type { StripPrefixView } from "../../src/infra/db/strip-prefix";
import {
  arrangeRuns,
  byCount,
  parseStripOrder,
  placeOf,
  rankTones,
  runIndexAt,
  runIndexAtX,
  sourceIndexAt,
  stripOrderCookie,
  stripOrderFrom,
  stripOrderMatters,
  type ArrangedRun,
  type CountryCount,
} from "../../src/lib/client/strip";

/*
 * The address strip's pure arithmetic (retro V15): the runs↔index mapping, the
 * dense coordinate→index math and the Top3+Other tone ranking, pinned without
 * a DOM. The strip itself only feeds these functions the payload the server
 * produced, so the contracts below are the ones the hover scrub, the keyboard
 * walk and the legend all lean on. Then the strip order (DESIGN.md
 * "Components · Strip order"): the cookie's reading, the location arrangement
 * and its way back to address order, and when the two orders differ at all.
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

/*
 * The strip order. The page in these cases ranks Hong Kong over the United
 * States over Germany, the legend's order; the record is the plan's example:
 *   address:  US Ashburn 1 | HK Kwai Chung 2 | DE Frankfurt 1 |
 *             HK Kwai Chung 1 | US Ashburn 2 | HK (country) 2
 */
const page = [country("US", 20), country("DE", 10), country("HK", 30)];

const cidrAt = (index: number) => `198.51.100.${index}/32`;
const detailOf = (cidr: string): StripPrefixView => ({
  cidr,
  country: "",
  countryName: "",
  countryRetired: false,
  region: "",
  city: "",
  cityName: "",
  postal: "",
  expandsTo: 1,
  childWithin: false,
  parentAbove: false,
});
// A sparse run: its CIDRs and the card's answers, parallel, in address order.
const sparse = (run: Run): Run & { details: StripPrefixView[] } => {
  const cidrs = Array.from({ length: run.length }, (_, k) =>
    cidrAt(run.start + k),
  );
  return { ...run, cidrs, details: cidrs.map(detailOf) };
};

const example = [
  runOf("US", "United States", "Ashburn", 0, 1),
  runOf("HK", "Hong Kong", "Kwai Chung", 1, 2),
  runOf("DE", "Germany", "Frankfurt", 3, 1),
  runOf("HK", "Hong Kong", "Kwai Chung", 4, 1),
  runOf("US", "United States", "Ashburn", 5, 2),
  runOf("HK", "Hong Kong", "", 7, 2),
];

// What a strip draws, one line per run: place, display start and length, the
// address islands it gathers, and ‖ where a country or region begins.
const drawn = (runs: ArrangedRun[]) =>
  runs.map(
    (run) =>
      `${run.breakBefore ? "‖ " : ""}${run.country} ${placeOf(run)} ${run.start}+${run.length} [${run.sources
        .map((source) => `${source.start}+${source.length}`)
        .join(", ")}]`,
  );

test("placeOf names a run by its city, or by its country at country level", () => {
  assert.equal(placeOf(example[1]), "Kwai Chung");
  assert.equal(placeOf(example[5]), "Hong Kong");
});

test("parseStripOrder: exactly `location` is Location, anything else Address", () => {
  assert.equal(parseStripOrder("location"), "location");
  for (const value of [
    "Location",
    "LOCATION",
    " location",
    "foo",
    "",
    "address",
  ])
    assert.equal(parseStripOrder(value), "address", JSON.stringify(value));
  assert.equal(parseStripOrder(undefined), "address");
});

test("stripOrderFrom reads the cookie the way the server reads the request", () => {
  assert.equal(stripOrderCookie, "ledger-strip-order");
  assert.equal(stripOrderFrom(""), "address");
  assert.equal(stripOrderFrom("ledger-strip-order=location"), "location");
  assert.equal(
    stripOrderFrom("a=1; ledger-strip-order=location; geofeed_pg_session=x"),
    "location",
  );
  // A bad value, an empty one and one that only looks like it are Address.
  assert.equal(stripOrderFrom("ledger-strip-order=Location"), "address");
  assert.equal(stripOrderFrom("ledger-strip-order=foo"), "address");
  assert.equal(stripOrderFrom("ledger-strip-order="), "address");
  assert.equal(stripOrderFrom("ledger-strip-order"), "address");
  assert.equal(stripOrderFrom("x-ledger-strip-order=location"), "address");
  // Values are URI-decoded; one that does not decode is skipped; the last
  // pair of the name wins, as on the server.
  assert.equal(stripOrderFrom("ledger-strip-order=%6Cocation"), "location");
  assert.equal(
    stripOrderFrom("ledger-strip-order=location; ledger-strip-order=%E0%A4%A"),
    "location",
  );
  assert.equal(
    stripOrderFrom("ledger-strip-order=foo; ledger-strip-order=location"),
    "location",
  );
  assert.equal(
    stripOrderFrom("ledger-strip-order=location; ledger-strip-order=foo"),
    "address",
  );
});

test("arrangeRuns in address order keeps the server's runs, one source each", () => {
  const runs = example.map(sparse);
  const arranged = arrangeRuns(runs, "address", page);
  assert.deepEqual(drawn(arranged), [
    "US Ashburn 0+1 [0+1]",
    "HK Kwai Chung 1+2 [1+2]",
    "DE Frankfurt 3+1 [3+1]",
    "HK Kwai Chung 4+1 [4+1]",
    "US Ashburn 5+2 [5+2]",
    "HK Hong Kong 7+2 [7+2]",
  ]);
  arranged.forEach((run, index) => {
    assert.deepEqual(run.cidrs, runs[index].cidrs);
    assert.deepEqual(run.details, runs[index].details);
  });
  assert.deepEqual(
    Array.from({ length: 9 }, (_, index) => sourceIndexAt(arranged, index)),
    [0, 1, 2, 3, 4, 5, 6, 7, 8],
  );
});

test("arrangeRuns in location order gathers each place, legend order first", () => {
  const arranged = arrangeRuns(example, "location", page);
  // The plan's example: Kwai Chung gathers its two islands, the country-level
  // Hong Kong follows (fewer prefixes), then the United States and Germany,
  // each after a break.
  assert.deepEqual(drawn(arranged), [
    "HK Kwai Chung 0+3 [1+2, 4+1]",
    "HK Hong Kong 3+2 [7+2]",
    "‖ US Ashburn 5+3 [0+1, 5+2]",
    "‖ DE Frankfurt 8+1 [3+1]",
  ]);
  // The display coordinates tile the strip like the server's runs do, so the
  // runs↔index mapping keeps working on them.
  let next = 0;
  for (const run of arranged) {
    assert.equal(run.start, next);
    next += run.length;
  }
  assert.equal(next, 9);
  assert.deepEqual(
    [0, 2, 3, 4, 5, 8].map((index) => runIndexAt(arranged, index)),
    [0, 0, 1, 1, 2, 3],
  );
});

test("sourceIndexAt walks a gathered place's islands back to address order", () => {
  const arranged = arrangeRuns(example, "location", page);
  assert.deepEqual(
    Array.from({ length: 9 }, (_, index) => sourceIndexAt(arranged, index)),
    [1, 2, 4, 7, 8, 0, 5, 6, 3],
  );
  // The plan's two probes: the third Kwai Chung prefix is the second island's
  // first; the second Ashburn prefix is the later island's first.
  assert.equal(sourceIndexAt(arranged, 2), 4);
  assert.equal(sourceIndexAt(arranged, 6), 5);
  // A dense strip's places carry no CIDRs and map the same way.
  const dense = arrangeRuns(
    [
      runOf("HK", "Hong Kong", "Kwai Chung", 0, 40),
      runOf("US", "United States", "Ashburn", 40, 30),
      runOf("HK", "Hong Kong", "Kwai Chung", 70, 30),
    ],
    "location",
    page,
  );
  assert.deepEqual(drawn(dense), [
    "HK Kwai Chung 0+70 [0+40, 70+30]",
    "‖ US Ashburn 70+30 [40+30]",
  ]);
  assert.equal(sourceIndexAt(dense, 39), 39);
  assert.equal(sourceIndexAt(dense, 40), 70);
  assert.equal(sourceIndexAt(dense, 69), 99);
  assert.equal(sourceIndexAt(dense, 70), 40);
  assert.equal(sourceIndexAt(dense, 99), 69);
  assert.equal(sourceIndexAt([], 3), 3);
});

test("arrangeRuns joins a place's CIDRs and answers in address order", () => {
  const arranged = arrangeRuns(example.map(sparse), "location", page);
  assert.deepEqual(
    arranged.map((run) => run.cidrs),
    [
      [cidrAt(1), cidrAt(2), cidrAt(4)],
      [cidrAt(7), cidrAt(8)],
      [cidrAt(0), cidrAt(5), cidrAt(6)],
      [cidrAt(3)],
    ],
  );
  // The card's answers stay parallel to the blocks, and every display index
  // names the block its address index does.
  for (const run of arranged)
    assert.deepEqual(
      run.details?.map((detail) => detail.cidr),
      run.cidrs,
    );
  for (let index = 0; index < 9; index++) {
    const run = arranged[runIndexAt(arranged, index)];
    assert.equal(
      run.cidrs?.[index - run.start],
      cidrAt(sourceIndexAt(arranged, index)),
    );
  }
  // A dense strip ships no CIDRs, and a gathered place invents none.
  for (const run of arrangeRuns(example, "location", page)) {
    assert.equal("cidrs" in run, false);
    assert.equal("details" in run, false);
  }
});

test("arrangeRuns breaks only where the country or region changes", () => {
  const arranged = arrangeRuns(
    [
      runOf("DE", "Germany", "Berlin", 0, 1),
      runOf("HK", "Hong Kong", "Kwai Chung", 1, 1),
      runOf("DE", "Germany", "", 2, 2),
      runOf("HK", "Hong Kong", "Tsuen Wan", 3, 1),
    ],
    "location",
    page,
  );
  assert.deepEqual(
    arranged.map((run) => run.breakBefore),
    [false, false, true, false],
  );
  assert.deepEqual(drawn(arranged), [
    "HK Kwai Chung 0+1 [1+1]",
    "HK Tsuen Wan 1+1 [3+1]",
    "‖ DE Germany 2+2 [2+2]",
    "DE Berlin 4+1 [0+1]",
  ]);
});

test("arrangeRuns orders places by count, then name, then country level first", () => {
  const order = (runs: Run[], countries = page) =>
    arrangeRuns(runs, "location", countries).map((run) => placeOf(run));
  // More prefixes first, whatever the name.
  assert.deepEqual(
    order([
      runOf("JP", "Japan", "Osaka", 0, 2),
      runOf("JP", "Japan", "Tokyo", 2, 3),
    ]),
    ["Tokyo", "Osaka"],
  );
  // A tie goes by name, in code units: never the locale's order, so the
  // server and every browser agree ("B" before "a", "P" before "Ö").
  assert.deepEqual(
    order([
      runOf("JP", "Japan", "Tokyo", 0, 1),
      runOf("JP", "Japan", "aachen", 1, 1),
      runOf("JP", "Japan", "Osaka", 2, 1),
      runOf("JP", "Japan", "Berlin", 3, 1),
    ]),
    ["Berlin", "Osaka", "Tokyo", "aachen"],
  );
  assert.deepEqual(
    order([
      runOf("SE", "Sweden", "Östersund", 0, 1),
      runOf("SE", "Sweden", "Piteå", 1, 1),
    ]),
    ["Piteå", "Östersund"],
  );
  // The country-level place and a city of the same name: country level first.
  assert.deepEqual(
    arrangeRuns(
      [
        runOf("HK", "Hong Kong", "Hong Kong", 0, 2),
        runOf("HK", "Hong Kong", "", 2, 2),
      ],
      "location",
      page,
    ).map((run) => run.city),
    ["", "Hong Kong"],
  );
});

test("arrangeRuns orders countries or regions as the legend does", () => {
  const countries = (runs: Run[], ranking: CountryCount[]) =>
    arrangeRuns(runs, "location", ranking).map((run) => run.country);
  const runs = [
    runOf("ZZ", "Zed", "", 0, 9),
    runOf("JP", "Japan", "Tokyo", 9, 5),
    runOf("BB", "Bee", "", 14, 1),
    runOf("AA", "Aye", "", 15, 1),
    runOf("YY", "Why", "", 16, 7),
    runOf("DE", "Germany", "Berlin", 23, 1),
  ];
  // The page's counts, not this record's: Germany leads the legend here
  // though the record has one prefix there. Equal counts go by code; a
  // country the counts miss goes last, by code.
  assert.deepEqual(
    countries(runs, [
      country("JP", 40),
      country("DE", 50),
      country("BB", 7),
      country("AA", 7),
    ]),
    ["DE", "JP", "AA", "BB", "YY", "ZZ"],
  );
});

test("stripOrderMatters: only when the two orders draw the strip differently", () => {
  // Nothing to reorder: one country or region, each place in one island and
  // in count order (a tie in name order); one run; no runs.
  assert.equal(
    stripOrderMatters(
      [
        runOf("JP", "Japan", "Tokyo", 0, 3),
        runOf("JP", "Japan", "", 3, 1),
        runOf("JP", "Japan", "Osaka", 4, 1),
      ],
      page,
    ),
    false,
  );
  // The same places with the tie the other way round are out of order.
  assert.equal(
    stripOrderMatters(
      [
        runOf("JP", "Japan", "Tokyo", 0, 3),
        runOf("JP", "Japan", "Osaka", 3, 1),
        runOf("JP", "Japan", "", 4, 1),
      ],
      page,
    ),
    true,
  );
  assert.equal(
    stripOrderMatters([runOf("JP", "Japan", "Tokyo", 0, 3)], page),
    false,
  );
  assert.equal(stripOrderMatters([], page), false);
  // Two countries or regions, even in legend order and each in one island:
  // Location sets them 6px apart.
  assert.equal(
    stripOrderMatters(
      [
        runOf("HK", "Hong Kong", "Kwai Chung", 0, 3),
        runOf("US", "United States", "Ashburn", 3, 1),
      ],
      page,
    ),
    true,
  );
  // One country or region with a place split over two islands.
  assert.equal(
    stripOrderMatters(
      [
        runOf("JP", "Japan", "Tokyo", 0, 1),
        runOf("JP", "Japan", "Osaka", 1, 1),
        runOf("JP", "Japan", "Tokyo", 2, 1),
      ],
      page,
    ),
    true,
  );
  // One country or region with its places out of count order.
  assert.equal(
    stripOrderMatters(
      [
        runOf("JP", "Japan", "Osaka", 0, 1),
        runOf("JP", "Japan", "Tokyo", 1, 2),
      ],
      page,
    ),
    true,
  );
  assert.equal(stripOrderMatters(example, page), true);
});
