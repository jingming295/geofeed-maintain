import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { searchScore } from "../../src/lib/client/option-search";

/*
 * A select's search box: what it finds, and which row Enter lands on. Each row
 * is read as its code and its name, as `ui/select-field.tsx` does.
 */

const { countries } = createRequire(import.meta.url)(
  "../../seed/locations.json",
) as { countries: { alpha2: string; name: string }[] };

type Row = { value: string; label: string };
const all: Row[] = [
  { value: "__none__", label: "No country or region" },
  ...countries.map(({ alpha2, name }) => ({ value: alpha2, label: name })),
];

const search = (query: string, rows = all) =>
  rows
    .map((row) => ({
      row,
      score: searchScore(`${row.value} ${row.label}`, query),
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
    // "Samoa" is a whole word of American Samoa too, which comes first.
    const expected = name === "Samoa" ? "American Samoa" : name;
    assert.equal(search(name)[0], expected);
  }
  assert.equal(search("hong")[0], "Hong Kong");
  assert.equal(search("united k")[0], "United Kingdom");
  assert.equal(search("kingdom")[0], "United Kingdom");
});

test("letters in order are enough, and a slip is forgiven", () => {
  assert.equal(search("hkg")[0], "Hong Kong");
  assert.equal(search("phillippines")[0], "Philippines");
  assert.equal(search("germnay")[0], "Germany");
});

test("an accent may be left out or typed", () => {
  const rows = [
    { value: "CI", label: "Côte d'Ivoire" },
    { value: "TC", label: "Turks and Caicos Islands" },
    { value: "TR", label: "Türkiye" },
    // The same accent written as a letter and a mark.
    { value: "SZ", label: "Šentilj" },
  ];
  assert.deepEqual(search("cote", rows), ["Côte d'Ivoire"]);
  assert.deepEqual(search("côte", rows), ["Côte d'Ivoire"]);
  assert.deepEqual(search("sentilj", rows), ["Šentilj"]);
  assert.deepEqual(search("šentilj", rows), ["Šentilj"]);
  assert.equal(search("tur", rows)[0], "Turks and Caicos Islands");
  // Written just as typed comes first.
  assert.equal(search("Tür", rows)[0], "Türkiye");
});

test("nothing matches letters no row has in that order", () => {
  assert.deepEqual(search("zzz"), []);
  assert.deepEqual(search("hk!"), []);
  assert.deepEqual(search("gnoh gnok"), []);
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
