import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  clean,
  printedLocation,
  type StoredLocation,
} from "../../src/modules/publication/domain/feed";

/*
 * What a feed line prints for a prefix's stored location (review findings A4
 * and A11): one rule, named case by case. Generation (the worker and the
 * pending diff, through `PostgresFeedSource`) and the inspector card (through
 * `stripPrefixViewOf`) both print through it, and the guard below fails the
 * moment either one stops or grows a rule of its own.
 */

const stored = (over: Partial<StoredLocation> = {}): StoredLocation => ({
  countryCode: "US",
  subdivisionCode: "CA",
  city: "San Jose",
  postal: "95101",
  countryRetired: false,
  subdivisionRetired: false,
  ...over,
});

const nothing = { countryCode: "", region: "", city: "", postal: "" };

test("nothing retired: the stored location, region in the US-CA shape", () => {
  assert.deepEqual(printedLocation(stored()), {
    countryCode: "US",
    region: "US-CA",
    city: "San Jose",
    postal: "95101",
  });
  // No subdivision, city or zipcode: those columns are empty.
  assert.deepEqual(
    printedLocation(
      stored({
        countryCode: "SG",
        subdivisionCode: null,
        city: null,
        postal: null,
      }),
    ),
    { countryCode: "SG", region: "", city: "", postal: "" },
  );
  // A city without a zipcode, and the reverse.
  assert.deepEqual(printedLocation(stored({ postal: null })), {
    countryCode: "US",
    region: "US-CA",
    city: "San Jose",
    postal: "",
  });
  assert.deepEqual(printedLocation(stored({ city: null })), {
    countryCode: "US",
    region: "US-CA",
    city: "",
    postal: "95101",
  });
});

test("a retired subdivision prints an empty region and nothing else changes", () => {
  assert.deepEqual(
    printedLocation(
      stored({
        countryCode: "HK",
        subdivisionCode: "NKT",
        city: "Kwai Chung",
        postal: "999077",
        subdivisionRetired: true,
      }),
    ),
    { countryCode: "HK", region: "", city: "Kwai Chung", postal: "999077" },
  );
  assert.deepEqual(
    printedLocation(
      stored({
        countryCode: "HK",
        subdivisionCode: "NKT",
        city: null,
        postal: null,
        subdivisionRetired: true,
      }),
    ),
    { countryCode: "HK", region: "", city: "", postal: "" },
  );
});

test("a retired country or region prints all four columns empty", () => {
  const andorra = stored({
    countryCode: "AD",
    subdivisionCode: "07",
    city: "Andorra la Vella",
    postal: "AD500",
    countryRetired: true,
  });
  // RFC 8805's "do not geolocate": no country, and no city or zipcode either,
  // whatever the subdivision's own status.
  assert.deepEqual(printedLocation(andorra), nothing);
  assert.deepEqual(
    printedLocation({ ...andorra, subdivisionRetired: true }),
    nothing,
  );
  // On the country or region alone, with no subdivision, city or zipcode.
  assert.deepEqual(
    printedLocation(
      stored({
        countryCode: "AD",
        subdivisionCode: null,
        city: null,
        postal: null,
        countryRetired: true,
      }),
    ),
    nothing,
  );
  // A city with no zipcode, and a zipcode with no city.
  assert.deepEqual(printedLocation({ ...andorra, postal: null }), nothing);
  assert.deepEqual(printedLocation({ ...andorra, city: null }), nothing);
});

test("a subdivision flag without a subdivision prints what no subdivision does", () => {
  assert.deepEqual(
    printedLocation(stored({ subdivisionCode: null, subdivisionRetired: true })),
    { countryCode: "US", region: "", city: "San Jose", postal: "95101" },
  );
});

test("every column is cleaned of commas and line breaks", () => {
  assert.deepEqual(
    printedLocation(
      stored({
        subdivisionCode: "C,A",
        city: "Los,Angeles\r\nGardens\r",
        postal: "900,01\n",
      }),
    ),
    {
      countryCode: "US",
      region: "US-CA",
      city: "LosAngelesGardens",
      postal: "90001",
    },
  );
  assert.equal(clean("a,b\rc\nd\r\ne"), "abcde");
  assert.equal(clean("Kwai Chung"), "Kwai Chung");
});

/*
 * The guard (A11's acceptance): each caller imports the rule, calls it, and
 * keeps no rule of its own — no SQL CASE, no test of a retired flag, no region
 * joined by hand and no `clean` of its own. Comments are stripped first, so a
 * line that explains the old rule is not mistaken for one.
 */
const root = fileURLToPath(new URL("../..", import.meta.url));
const callers = ["src/infra/db/feed-source.ts", "src/infra/db/strip-prefix.ts"];

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

// Each shape, with the lines the two copies of the rule were written in.
const ownRule: Array<{ name: string; pattern: RegExp; seen: string[] }> = [
  {
    name: "an SQL CASE",
    pattern: /\bCASE\b/,
    seen: ["CASE WHEN co.retired_at IS NULL THEN p.country_code ELSE '' END"],
  },
  {
    name: "a test of a retired flag",
    pattern: /retired\w*\s*(?:\?|&&|\|\|)|(?:!|\?|&&|\|\|)\s*[\w.]*retired/i,
    seen: [
      'country: row.country_retired ? "" : clean(row.country_code),',
      "row.subdivision_code && !row.country_retired && !row.subdivision_retired",
    ],
  },
  {
    name: "a region joined by hand",
    pattern: /'-'|\}-\$\{/,
    seen: [
      "THEN p.country_code || '-' || p.subdivision_code",
      "? `${row.country_code}-${row.subdivision_code}`",
    ],
  },
  {
    name: "a clean of its own",
    pattern: /\[,\\r\\n\]/,
    seen: [
      'const clean = (value: string): string => value.replace(/[,\\r\\n]/g, "");',
    ],
  },
];

test("the guard sees each shape of a rule of one's own", () => {
  for (const { name, pattern, seen } of ownRule)
    for (const line of seen) assert.match(line, pattern, `${line}: ${name}`);
  // What the callers do write is not mistaken for a rule.
  for (const line of [
    "countryRetired: row.country_retired,",
    "subdivisionRetired: row.subdivision_retired,",
    "co.retired_at IS NOT NULL AS country_retired,",
    "sd.retired_at IS NOT NULL AS subdivision_retired,",
    "...printedLocation({",
  ])
    for (const { name, pattern } of ownRule)
      assert.doesNotMatch(line, pattern, `${line} read as ${name}`);
});

test("generation and the inspector card print through the one rule", async () => {
  for (const file of callers) {
    const code = withoutComments(await readFile(join(root, file), "utf8"));
    assert.match(
      code,
      /import\s*\{[^}]*\bprintedLocation\b[^}]*\}\s*from\s*"\.\.\/\.\.\/modules\/publication\/domain\/feed"/,
      `${file} does not import printedLocation`,
    );
    assert.match(
      code,
      /\bprintedLocation\(\{/,
      `${file} does not call printedLocation`,
    );
    for (const { name, pattern } of ownRule)
      assert.doesNotMatch(code, pattern, `${file} has ${name}`);
  }
});
