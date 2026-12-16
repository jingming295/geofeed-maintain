import assert from "node:assert/strict";
import test from "node:test";
import {
  countryOptions,
  locationParts,
  offeredEntries,
  retiredWord,
  subdivisionFieldOptions,
  subdivisionOptions,
} from "../../src/components/catalog/location-view";
import type { ApiResult } from "../../src/lib/client/api";
import { normalizeLocationText } from "../../src/modules/catalog/domain/location";
import {
  duplicateCityCopy,
  duplicateCityMessage,
  duplicateZipcodeCopy,
  duplicateZipcodeMessage,
  genericMessage,
  locationAddFailureMessage,
  locationInvalidCopy,
  locationInvalidMessage,
  locationRetiredMessage,
  signInMessage,
  syncInProgressMessage,
} from "../../src/modules/catalog/messages";

/*
 * Epic 10 story 3: the location pickers and lists in words, pinned without a
 * browser. A picker offers the valid codes only, plus a stored retired value
 * while it is still the one selected; a list marks every retired code where it
 * shows it; a refused save shows the retired sentence only when its answer
 * carries the `retired_code` reason.
 */

// HK as production has it after 10.2's apply, cut down: NKT and NIS retired.
const hongKong = [
  { code: "KKC", name: "Kowloon City", retired: false },
  { code: "NIS", name: "Islands District", retired: true },
  { code: "NKT", name: "Kwai Tsing District", retired: true },
  { code: "NTW", name: "Tsuen Wan District", retired: false },
];
const countries = [
  { code: "AN", name: "Netherlands Antilles", retired: true },
  { code: "HK", name: "Hong Kong", retired: false },
  { code: "US", name: "United States", retired: false },
];

test("a picker offers only valid codes", () => {
  // Nothing selected, as a new city or zipcode starts: no retired code at all.
  assert.deepEqual(subdivisionOptions(hongKong, ""), [
    { value: "KKC", label: "Kowloon City (KKC)", keywords: ["KKC"] },
    { value: "NTW", label: "Tsuen Wan District (NTW)", keywords: ["NTW"] },
  ]);
  assert.deepEqual(countryOptions(countries, ""), [
    { value: "HK", label: "Hong Kong", keywords: ["HK"] },
    { value: "US", label: "United States", keywords: ["US"] },
  ]);
  // A valid selection changes nothing.
  assert.deepEqual(
    subdivisionOptions(hongKong, "KKC").map((option) => option.value),
    ["KKC", "NTW"],
  );
});

test("a stored retired value stays selected and marked, and only it", () => {
  // The editor opens on HK-NKT: it is offered, marked, beside the valid codes;
  // NIS, retired too but not stored, is not. The mark is its own field, never
  // part of the label, so the picker can draw it apart from the label's text.
  assert.deepEqual(subdivisionOptions(hongKong, "NKT"), [
    { value: "KKC", label: "Kowloon City (KKC)", keywords: ["KKC"] },
    {
      value: "NKT",
      label: "Kwai Tsing District (NKT)",
      mark: "retired",
      keywords: ["NKT"],
    },
    { value: "NTW", label: "Tsuen Wan District (NTW)", keywords: ["NTW"] },
  ]);
  // A retired country or region is marked the same way after its name.
  assert.deepEqual(countryOptions(countries, "AN"), [
    {
      value: "AN",
      label: "Netherlands Antilles",
      mark: "retired",
      keywords: ["AN"],
    },
    { value: "HK", label: "Hong Kong", keywords: ["HK"] },
    { value: "US", label: "United States", keywords: ["US"] },
  ]);
  // Once the user picks another value, the retired one leaves the list.
  assert.ok(
    !subdivisionOptions(hongKong, "NTW").some(
      (option) => option.value === "NKT",
    ),
  );
  assert.ok(
    !subdivisionOptions(hongKong, "").some((option) => option.value === "NKT"),
  );
  // The filter keeps the entries' own order and objects.
  assert.deepEqual(
    offeredEntries(hongKong, "NKT").map((entry) => entry.code),
    ["KKC", "NKT", "NTW"],
  );
});

test("subdivisionFieldOptions preserves a stored code while loading or failed", () => {
  assert.deepEqual(subdivisionFieldOptions(hongKong, "", true), []);
  assert.deepEqual(subdivisionFieldOptions(hongKong, "CA", true), [
    { value: "CA", label: "CA" },
  ]);
  assert.deepEqual(subdivisionFieldOptions(hongKong, "NKT", true, true), [
    { value: "NKT", label: "NKT", mark: "retired" },
  ]);
  assert.deepEqual(
    subdivisionFieldOptions(hongKong, "NKT", false),
    subdivisionOptions(hongKong, "NKT"),
  );
});

test("nothing retired: the pickers are as before", () => {
  const valid = hongKong.map((entry) => ({ ...entry, retired: false }));
  assert.deepEqual(
    subdivisionOptions(valid, "NKT").map((option) => option.label),
    valid.map((entry) => `${entry.name} (${entry.code})`),
  );
  assert.ok(subdivisionOptions(valid, "NKT").every((option) => !option.mark));
  // A list read before the flag existed offers everything, unmarked.
  const unflagged = valid.map(({ code, name }) => ({ code, name }));
  assert.equal(
    subdivisionOptions(unflagged as unknown as typeof valid, "").length,
    4,
  );
});

test("a list marks each retired code where it shows it", () => {
  const dictionaries = {
    countries,
    cities: [{ id: "city-1", name: "Kowloon" }],
    zipcodes: [{ id: "zip-1", code: "999077" }],
  };
  assert.deepEqual(
    locationParts(
      {
        countryCode: "HK",
        subdivisionCode: "NKT",
        subdivisionRetired: true,
        cityId: "city-1",
        zipcodeId: "zip-1",
      },
      dictionaries,
    ),
    [
      { text: "Hong Kong", retired: false },
      { text: "NKT", retired: true },
      { text: "Kowloon", retired: false },
      { text: "999077", retired: false },
    ],
  );
  // A retired country or region is marked after its name; its subdivision
  // carries its own state.
  assert.deepEqual(
    locationParts(
      {
        countryCode: "AN",
        subdivisionCode: "CU",
        subdivisionRetired: false,
        cityId: null,
        zipcodeId: null,
      },
      dictionaries,
    ),
    [
      { text: "Netherlands Antilles", retired: true },
      { text: "CU", retired: false },
    ],
  );
  // Nothing retired: no mark anywhere.
  assert.deepEqual(
    locationParts(
      {
        countryCode: "HK",
        subdivisionCode: "KKC",
        subdivisionRetired: false,
        cityId: null,
        zipcodeId: null,
      },
      dictionaries,
    ),
    [
      { text: "Hong Kong", retired: false },
      { text: "KKC", retired: false },
    ],
  );
  // An unknown country is still named by its code; no country is no location.
  assert.deepEqual(
    locationParts(
      {
        countryCode: "ZZ",
        subdivisionCode: null,
        cityId: null,
        zipcodeId: null,
      },
      { countries: null, cities: null, zipcodes: null },
    ),
    [{ text: "ZZ", retired: false }],
  );
  assert.equal(
    locationParts(
      {
        countryCode: null,
        subdivisionCode: null,
        cityId: null,
        zipcodeId: null,
      },
      dictionaries,
    ),
    null,
  );
  assert.equal(retiredWord, "retired");
});

test("a refused save is told apart by its reason, never by its sentence", () => {
  // The retired refusal as the API sends it.
  const retired: ApiResult = {
    code: "invalid_request",
    reason: "retired_code",
    message: locationRetiredMessage,
  };
  assert.equal(locationInvalidCopy(retired), locationRetiredMessage);
  // The server may reword its sentence: the reason still decides.
  const reworded: ApiResult = {
    ...retired,
    message: "Reworded on the server.",
  };
  assert.equal(locationInvalidCopy(reworded), locationRetiredMessage);
  // Every other 400 has no reason and gets the hierarchy copy, even one whose
  // message ever equals the retired sentence; so do an unknown reason, a
  // missing body and an answer that is not JSON.
  const others: (ApiResult | null | undefined)[] = [
    { code: "invalid_request", message: locationInvalidMessage },
    { code: "invalid_request", message: locationRetiredMessage },
    { code: "invalid_request", reason: "something_else", message: "?" },
    { code: "invalid_request", reason: "RETIRED_CODE" },
    { code: "invalid_request" },
    null,
    undefined,
  ];
  for (const result of others)
    assert.equal(locationInvalidCopy(result), locationInvalidMessage);
  // The sentence names the level the way the interface does.
  assert.match(locationRetiredMessage, /country or region or subdivision/);
  assert.match(locationRetiredMessage, /ISO 3166/);
});

test("an add of an entry already in the list says so, by its code", () => {
  // Owner's decision, 2026-11-21: the API answers 409 with a code per kind.
  const reworded: ApiResult = {
    code: "duplicate_city",
    message: "Reworded on the server.",
  };
  assert.equal(locationAddFailureMessage(409, reworded), duplicateCityMessage);
  assert.equal(
    locationAddFailureMessage(409, { code: "duplicate_zipcode" }),
    duplicateZipcodeMessage,
  );
  assert.equal(
    duplicateCityMessage,
    "That city is already in your list. Nothing changed.",
  );
  assert.equal(
    duplicateZipcodeMessage,
    "That zipcode is already in your list. Nothing changed.",
  );
  // The code decides only on a 409; any other 409 stays the catalog's.
  assert.equal(
    locationAddFailureMessage(409, { code: "conflict" }),
    syncInProgressMessage,
  );
  assert.equal(
    locationAddFailureMessage(400, { code: "duplicate_city" }),
    locationInvalidMessage,
  );
  // The refusals the page already told apart are unchanged.
  assert.equal(
    locationAddFailureMessage(400, {
      code: "invalid_request",
      reason: "retired_code",
    }),
    locationRetiredMessage,
  );
  assert.equal(
    locationAddFailureMessage(400, { code: "invalid_request" }),
    locationInvalidMessage,
  );
  assert.equal(
    locationAddFailureMessage(401, { code: "unauthenticated" }),
    signInMessage,
  );
  assert.equal(locationAddFailureMessage(503, null), genericMessage);
});

test("a duplicate add names the entry it hit, as stored", () => {
  // 2026-11-22 review, item 13: the 409 carries the stored spelling as
  // `existing`; the code still picks the sentence, the name is only data.
  const named: ApiResult = {
    code: "duplicate_city",
    message: "Reworded on the server.",
    existing: "Hong Kong",
  };
  assert.equal(
    locationAddFailureMessage(409, named),
    "That city is already in your list as “Hong Kong”. Nothing changed.",
  );
  assert.equal(
    locationAddFailureMessage(409, {
      code: "duplicate_zipcode",
      existing: "ab1 2cd",
    }),
    "That zipcode is already in your list as “ab1 2cd”. Nothing changed.",
  );
  assert.equal(
    duplicateCityCopy("M\u00e9xico"),
    "That city is already in your list as “México”. Nothing changed.",
  );
  assert.equal(duplicateCityCopy(), duplicateCityMessage);
  assert.equal(duplicateZipcodeCopy(), duplicateZipcodeMessage);
  // An older server, or a field that is not a usable name, keeps today's
  // sentence.
  for (const existing of [
    undefined,
    null,
    "",
    7,
    ["Hong Kong"],
    "x".repeat(121),
  ]) {
    assert.equal(
      locationAddFailureMessage(409, { code: "duplicate_city", existing }),
      duplicateCityMessage,
    );
    assert.equal(
      locationAddFailureMessage(409, { code: "duplicate_zipcode", existing }),
      duplicateZipcodeMessage,
    );
  }
  assert.equal(
    locationAddFailureMessage(409, {
      code: "duplicate_city",
      existing: "x".repeat(120),
    }),
    `That city is already in your list as “${"x".repeat(120)}”. Nothing changed.`,
  );
  // `existing` changes nothing outside a duplicate 409.
  assert.equal(
    locationAddFailureMessage(409, { code: "conflict", existing: "Hong Kong" }),
    syncInProgressMessage,
  );
});

test("city names and zipcodes have one stored spelling", () => {
  // 2026-11-22 review, item 5: NFC, one ASCII space per whitespace run,
  // trimmed.
  assert.equal(normalizeLocationText("Me\u0301xico"), "M\u00e9xico");
  assert.equal(normalizeLocationText("M\u00e9xico"), "M\u00e9xico");
  assert.equal(normalizeLocationText("  Hong   Kong "), "Hong Kong");
  assert.equal(normalizeLocationText("Hong\t\nKong"), "Hong Kong");
  assert.equal(normalizeLocationText("Hong\u3000\u00a0Kong"), "Hong Kong");
  assert.equal(normalizeLocationText("AB1  2CD"), "AB1 2CD");
  assert.equal(normalizeLocationText("\u3000 "), "");
  // Case is left alone: the unique index ignores it, the stored name keeps it.
  assert.equal(normalizeLocationText("hong kong"), "hong kong");
});

test("characters that draw nothing are not part of a stored name", () => {
  // 2026-11-25: zero-width space, soft hyphen, word joiner, BOM, bidi marks
  // and isolates, variation selectors, the Hangul filler.
  for (const mark of [
    "\u200b",
    "\u00ad",
    "\u2060",
    "\ufeff",
    "\u200e",
    "\u200f",
    "\u061c",
    "\u202a",
    "\u202e",
    "\u2066",
    "\u2069",
    "\ufe0f",
    "\u{e0100}",
    "\u3164",
  ]) {
    const named = mark.codePointAt(0)!.toString(16);
    assert.equal(normalizeLocationText(`Hong${mark} Kong`), "Hong Kong", named);
    assert.equal(normalizeLocationText(`${mark}Hong Kong${mark}`), "Hong Kong");
    // Stripped before the whitespace runs are folded, and before NFC.
    assert.equal(normalizeLocationText(`Hong ${mark} Kong`), "Hong Kong");
    assert.equal(normalizeLocationText(`Me${mark}\u0301xico`), "M\u00e9xico");
    assert.equal(normalizeLocationText(`${mark} ${mark}`), "", named);
  }
  // The joiners spell words, so they stay between visible characters; at an
  // edge or next to whitespace they join nothing and are dropped.
  for (const joiner of ["\u200c", "\u200d"]) {
    const name = `\u0645\u06cc${joiner}\u062e`;
    assert.equal(normalizeLocationText(name), name);
    for (const stray of [
      `Hong Kong${joiner}`,
      `${joiner}Hong Kong`,
      `Hong Kong ${joiner}`,
      `${joiner} Hong Kong`,
      `Hong${joiner} Kong`,
      `Hong ${joiner}${joiner}Kong`,
      `Hong ${joiner} ${joiner}\u3000Kong`,
      `Hong Kong${joiner}\u200b`,
    ])
      assert.equal(normalizeLocationText(stray), "Hong Kong");
    for (const blank of [joiner, `${joiner} ${joiner}`, ` ${joiner}\u200b `])
      assert.equal(normalizeLocationText(blank), "");
  }
  // No NFKC: full-width forms stay as typed.
  assert.equal(normalizeLocationText("\uff21\uff22"), "\uff21\uff22");
});
