import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  optionMatchScore,
  searchScore,
} from "../../src/lib/client/option-search";

/*
 * A select's search box: what it finds, and which row Enter lands on. Each row
 * is scored against its visible label, explicit keywords (like ISO codes), and
 * optional mark — never internal values such as UUIDs or the "__none__" sentinel.
 */

const { countries, subdivisions } = createRequire(import.meta.url)(
  "../../seed/locations.json",
) as {
  countries: { id: number; alpha2: string; name: string }[];
  subdivisions: { countryId: number; code: string; name: string }[];
};

type Row = {
  value: string;
  label: string;
  keywords?: readonly string[];
  mark?: string;
};
const all: Row[] = [
  { value: "__none__", label: "No country or region" },
  ...countries.map(({ alpha2, name }) => ({
    value: alpha2,
    label: name,
    keywords: [alpha2],
  })),
];

const search = (query: string, rows = all) =>
  rows
    .map((row) => ({
      row,
      score: optionMatchScore(row, query),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ row }) => row.label);

test("a code lands on its own country, in either case", () => {
  for (const { alpha2, name } of countries) {
    assert.equal(search(alpha2)[0], name);
    assert.equal(search(alpha2.toLowerCase())[0], name);
  }
});

test("a name lands on its country, whole or begun", () => {
  for (const { name } of countries) {
    assert.equal(search(name)[0], name);
  }
  assert.equal(search("Samoa")[0], "Samoa");
  assert.equal(search("hong")[0], "Hong Kong");
  assert.equal(search("united k")[0], "United Kingdom");
  assert.equal(search("kingdom")[0], "United Kingdom");
});

test("exact subdivision names beat longer names that contain them", () => {
  const de = countries.find((entry) => entry.alpha2 === "DE");
  assert.ok(de);
  const deRows: Row[] = subdivisions
    .filter((entry) => entry.countryId === de.id)
    .map((entry) => ({
      value: entry.code,
      label: `${entry.name} (${entry.code})`,
      keywords: [entry.code],
    }));
  assert.equal(search("Saxony", deRows)[0], "Saxony (SN)");
  assert.equal(search("HE", deRows)[0], "Hesse (HE)");
});

test("letters in order are enough, and a slip is forgiven", () => {
  assert.equal(search("hkg")[0], "Hong Kong");
  assert.equal(search("phillippines")[0], "Philippines");
  assert.equal(search("germnay")[0], "Germany");
});

test("transposition never reuses an already-consumed character", () => {
  assert.equal(searchScore("HK", "HKH"), 0);
  assert.equal(searchScore("DE Germany", "germanyn"), 0);
  assert.equal(searchScore("Hong Kong", "Hong Kongn"), 0);
});

test("leading, trailing and repeated spaces still match cleanly", () => {
  assert.equal(search("Hong Kong ")[0], "Hong Kong");
  assert.equal(search(" US")[0], "United States");
  assert.equal(search("  united   kingdom  ")[0], "United Kingdom");
  assert.equal(search("Japan ")[0], "Japan");
});

test("internal values and UUIDs are never searched, while status marks are", () => {
  const rows: Row[] = [
    { value: "__none__", label: "Select a country or region" },
    {
      value: "94107b2c-1111-4000-8000-000000000001",
      label: "San Jose",
    },
    {
      value: "00000000-2222-4000-8000-000000000002",
      label: "94107",
    },
    {
      value: "NKT",
      label: "Kwai Tsing District (NKT)",
      keywords: ["NKT"],
      mark: "retired",
    },
  ];
  assert.deepEqual(search("_", rows), []);
  assert.deepEqual(search("__", rows), []);
  assert.deepEqual(search("none", rows), []);
  assert.deepEqual(search("b2c", rows), []);
  assert.deepEqual(search("94107", rows), ["94107"]);
  assert.deepEqual(search("retired", rows), ["Kwai Tsing District (NKT)"]);
});

test("an accent may be left out or typed, including NFD combining marks", () => {
  const rows: Row[] = [
    { value: "CI", label: "Côte d'Ivoire", keywords: ["CI"] },
    { value: "TC", label: "Turks and Caicos Islands", keywords: ["TC"] },
    // Decomposed NFD forms: base letter followed by combining mark (`\p{M}`).
    { value: "TR", label: "Tu\u0308rkiye", keywords: ["TR"] },
    { value: "SZ", label: "S\u030centilj", keywords: ["SZ"] },
    // Non-precomposable combining cedilla on `z` from seed/locations.json.
    { value: "BB", label: "Muḩāfaz̧at Bābil", keywords: ["BB"] },
  ];
  assert.deepEqual(search("cote", rows), ["Côte d'Ivoire"]);
  assert.deepEqual(search("côte", rows), ["Côte d'Ivoire"]);
  assert.deepEqual(search("sentilj", rows), ["S\u030centilj"]);
  assert.deepEqual(search("šentilj", rows), ["S\u030centilj"]);
  assert.deepEqual(search("s\u030centilj", [{ value: "SZ", label: "Šentilj" }]), [
    "Šentilj",
  ]);
  assert.equal(search("tur", rows)[0], "Turks and Caicos Islands");
  // Written just as typed comes first, even when stored decomposed.
  assert.equal(search("Tür", rows)[0], "Tu\u0308rkiye");
  assert.equal(search("muhafazat", rows)[0], "Muḩāfaz̧at Bābil");
  // A query made solely of lone combining marks must not match everything.
  assert.deepEqual(search("\u0301", rows), []);
  assert.equal(searchScore("Hong Kong", "\u0301"), 0);
});

test("nothing matches letters no row has in that order", () => {
  assert.deepEqual(search("zzz"), []);
  assert.deepEqual(search("hk!"), []);
  assert.deepEqual(search("gnoh gnok"), []);
});

test("long unmatched queries finish quickly without quadratic blowup", () => {
  const started = performance.now();
  const score = searchScore("a".repeat(200), `${"a".repeat(100)}b`);
  const elapsed = performance.now() - started;
  assert.equal(score, 0);
  assert.ok(elapsed < 50, `expected < 50ms, got ${elapsed.toFixed(1)}ms`);
});

test("the closest row first, equal rows in their own order", () => {
  assert.deepEqual(search("HK").slice(0, 3), [
    "Hong Kong",
    "North Korea",
    "South Korea",
  ]);
  const rows = ["Kwai Chung", "Kwai Tsing", "Kowloon"].map((label, index) => ({
    value: String(index),
    label,
  }));
  assert.deepEqual(search("kwai", rows), ["Kwai Chung", "Kwai Tsing"]);
  assert.deepEqual(search("tsing", rows), ["Kwai Tsing"]);
});
