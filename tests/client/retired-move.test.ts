import assert from "node:assert/strict";
import test from "node:test";
import {
  entriesMissing,
  keptEntries,
  retiredSubdivisionsInUse,
} from "../../src/components/catalog/location-view";
import { retiredMoved } from "../../src/components/catalog/prefix-manager";
import type { ApiResult } from "../../src/lib/client/api";
import {
  goneMessage,
  locationRetiredMessage,
  originBlockedMessage,
  retiredMoveFailedMessage,
  retiredMoveFailureMessage,
  retiredMoveLostMessage,
  retiredMoveRestoredMessage,
  retiredMoveResultMessage,
  signInMessage,
  stepUpMessage,
} from "../../src/modules/catalog/messages";

/*
 * Replace… on the record page (review finding A13), pinned without a browser:
 * which retired subdivisions it offers from the rows on screen, the result line
 * of each matrix row, and the sentence each refusal gets. After review (ticket
 * 4): the answers the page reads, the merged zipcodes' names, and when a page
 * of rows needs the owner's cities and zipcodes read again.
 */

const countries = [
  { code: "AN", name: "Netherlands Antilles", retired: true },
  { code: "HK", name: "Hong Kong", retired: false },
  { code: "US", name: "United States", retired: false },
];
const row = (
  countryCode: string | null,
  subdivisionCode: string | null,
  subdivisionRetired = false,
) => ({ countryCode, subdivisionCode, subdivisionRetired });

test("Replace… offers each retired subdivision the rows use, once, by code", () => {
  // Nine on HK-NKT (an inactive one among them looks the same here), one on
  // the valid KKC, one with no location, and HK-NIS after them.
  const rows = [
    ...Array.from({ length: 9 }, () => row("HK", "NKT", true)),
    row("HK", "KKC"),
    row(null, null),
    row("HK", "NIS", true),
    row("US", "CA", true),
  ];
  assert.deepEqual(retiredSubdivisionsInUse(rows, countries), [
    { countryCode: "HK", code: "NIS" },
    { countryCode: "HK", code: "NKT" },
    { countryCode: "US", code: "CA" },
  ]);
  // A retired country or region's subdivisions are not offered: those
  // prefixes keep their per-prefix edit.
  assert.deepEqual(
    retiredSubdivisionsInUse([row("AN", "CU", true)], countries),
    [],
  );
  // Nothing retired, or no rows yet: nothing to replace.
  assert.deepEqual(
    retiredSubdivisionsInUse([row("HK", "NKT"), row("HK", null)], countries),
    [],
  );
  assert.deepEqual(retiredSubdivisionsInUse([], countries), []);
  // A countries list that could not be read retires nothing.
  assert.deepEqual(retiredSubdivisionsInUse([row("HK", "NKT", true)], null), [
    { countryCode: "HK", code: "NKT" },
  ]);
});

test("a move's result line says what moved, where else, and what merged", () => {
  const line = (
    counts: Partial<Parameters<typeof retiredMoveResultMessage>[0]>,
    target: string | null = "Kwai Tsing (KI)",
  ) =>
    retiredMoveResultMessage(
      {
        moved: 0,
        cities: 0,
        zipcodes: 0,
        elsewhere: 0,
        elsewhereRecords: 0,
        merged: [],
        ...counts,
      },
      target,
    );
  // Bare prefixes: the line is what it always was.
  assert.equal(line({ moved: 9 }), "Moved 9 prefixes to Kwai Tsing (KI).");
  assert.equal(
    line({ moved: 9 }, null),
    "Removed the subdivision from 9 prefixes.",
  );
  assert.equal(
    line({ moved: 1 }, null),
    "Removed the subdivision from 1 prefix.",
  );
  // AC1: production's record, its 42 prefixes on one private city, cleared.
  assert.equal(
    line({ moved: 42, cities: 1 }, null),
    "Removed the subdivision from 42 prefixes and 1 city.",
  );
  assert.equal(
    line({ moved: 42, cities: 1 }),
    "Moved 42 prefixes and 1 city to Kwai Tsing (KI).",
  );
  // AC2 and AC3: a city and a zipcode, or a zipcode alone.
  assert.equal(
    line({ moved: 42, cities: 1, zipcodes: 1 }),
    "Moved 42 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI).",
  );
  assert.equal(
    line({ moved: 42, zipcodes: 1 }, null),
    "Removed the subdivision from 42 prefixes and 1 zipcode.",
  );
  assert.equal(
    line({ moved: 2, cities: 2, zipcodes: 3 }),
    "Moved 2 prefixes, 2 cities and 3 zipcodes to Kwai Tsing (KI).",
  );
  // AC4: some of the prefixes are in the owner's other records.
  assert.equal(
    line({ moved: 45, cities: 1, elsewhere: 3, elsewhereRecords: 2 }),
    "Moved 45 prefixes and 1 city to Kwai Tsing (KI). 3 of the prefixes are in other records, which now have a pending change too.",
  );
  assert.equal(
    line({ moved: 45, cities: 1, elsewhere: 3, elsewhereRecords: 1 }, null),
    "Removed the subdivision from 45 prefixes and 1 city. 3 of the prefixes are in another record, which now has a pending change too.",
  );
  assert.equal(
    line({ moved: 43, cities: 1, elsewhere: 1, elsewhereRecords: 1 }),
    "Moved 43 prefixes and 1 city to Kwai Tsing (KI). 1 of the prefixes is in another record, which now has a pending change too.",
  );
  // AC5: merged into an existing same-named city or same-code zipcode.
  assert.equal(
    line({ moved: 42, cities: 1, merged: ["Ha Kwai Chung"] }),
    "Moved 42 prefixes and 1 city to Kwai Tsing (KI). Ha Kwai Chung was merged into the existing one.",
  );
  assert.equal(
    line({ moved: 2, cities: 1, zipcodes: 1, merged: ["Tsing Yi", "999077"] }),
    "Moved 2 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI). Tsing Yi and 999077 were merged into the existing ones.",
  );
  assert.equal(
    line(
      { moved: 3, cities: 3, merged: ["Kwai Chung", "Kwai Fong", "Tsing Yi"] },
      null,
    ),
    "Removed the subdivision from 3 prefixes and 3 cities. Kwai Chung, Kwai Fong and Tsing Yi were merged into the existing ones.",
  );
  assert.equal(
    line({
      moved: 5,
      cities: 5,
      merged: [
        "Kwai Chung",
        "Kwai Fong",
        "Lai King",
        "Tsing Yi",
        "Ha Kwai Chung",
      ],
    }),
    "Moved 5 prefixes and 5 cities to Kwai Tsing (KI). Kwai Chung, Kwai Fong, Lai King and 2 more were merged into the existing ones.",
  );
  // Everything at once, the sentences in their order.
  assert.equal(
    line({
      moved: 45,
      cities: 1,
      zipcodes: 1,
      elsewhere: 3,
      elsewhereRecords: 2,
      merged: ["Ha Kwai Chung"],
    }),
    "Moved 45 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI). 3 of the prefixes are in other records, which now have a pending change too. Ha Kwai Chung was merged into the existing one.",
  );
  // AC7: nothing on the code any more (another tab moved them first).
  assert.equal(
    line({ moved: 0 }),
    "No prefix is on that subdivision any more. Nothing changed.",
  );
  assert.equal(
    line({ moved: 0 }, null),
    "No prefix is on that subdivision any more. Nothing changed.",
  );
  // Thousands, as every count on the page.
  assert.equal(
    line({
      moved: 1234,
      cities: 1,
      zipcodes: 1500,
      elsewhere: 1001,
      elsewhereRecords: 3,
      merged: Array.from({ length: 1203 }, (_, index) => `Z${index}`),
    }),
    "Moved 1,234 prefixes, 1 city and 1,500 zipcodes to Kwai Tsing (KI). 1,001 of the prefixes are in other records, which now have a pending change too. Z0, Z1, Z2 and 1,200 more were merged into the existing ones.",
  );
});

test("a refused move gets its sentence by status, and a 400 by its reason", () => {
  // A target retired since the page loaded, and every other 400: the reason
  // decides, never the message.
  const retired: ApiResult = {
    code: "invalid_request",
    reason: "retired_code",
    message: "anything",
  };
  const reworded: ApiResult = {
    code: "invalid_request",
    message: locationRetiredMessage,
  };
  assert.equal(retiredMoveFailureMessage(400, retired), locationRetiredMessage);
  assert.equal(
    retiredMoveFailureMessage(400, reworded),
    retiredMoveFailedMessage,
  );
  assert.equal(retiredMoveFailureMessage(400, null), retiredMoveFailedMessage);
  assert.equal(
    retiredMoveFailedMessage,
    "Couldn't move the prefixes. Nothing changed.",
  );
  // The code is no longer retired.
  assert.equal(
    retiredMoveFailureMessage(409, { code: "conflict" }),
    retiredMoveRestoredMessage,
  );
  assert.equal(
    retiredMoveRestoredMessage,
    "That subdivision is no longer retired. Reload to see the list.",
  );
  // The record, the session and the origin, as every record route says them.
  assert.equal(
    retiredMoveFailureMessage(404, { code: "not_found" }),
    goneMessage,
  );
  assert.equal(
    retiredMoveFailureMessage(401, { code: "unauthenticated" }),
    signInMessage,
  );
  assert.equal(
    retiredMoveFailureMessage(403, { code: "forbidden" }),
    stepUpMessage,
  );
  assert.equal(
    retiredMoveFailureMessage(403, { code: "origin_not_allowed" }),
    originBlockedMessage,
  );
  // The API's own 503 (a lock timeout among them) rolled back, as did a
  // refused body; a proxy's 5xx may follow a move that ran.
  assert.equal(
    retiredMoveFailureMessage(503, { code: "unavailable" }),
    retiredMoveFailedMessage,
  );
  assert.equal(
    retiredMoveFailureMessage(413, { code: "body_too_large" }),
    retiredMoveFailedMessage,
  );
  for (const status of [500, 502, 504])
    assert.equal(retiredMoveFailureMessage(status, null), retiredMoveLostMessage);
  assert.equal(
    retiredMoveLostMessage,
    "Couldn't tell whether the prefixes moved. Reload to check.",
  );
});

// A move's whole answer, from the counts that are not 0, as the server sends it.
const answer = (counts: Record<string, unknown> = {}) => ({
  moved: 0,
  kept: 0,
  cities: 0,
  zipcodes: 0,
  elsewhere: 0,
  elsewhereRecords: 0,
  merged: [],
  ...counts,
});

test("an answer is read only when its counts agree with each other (ticket 4, AC10)", () => {
  // Readable: the counts the line needs, without `kept`.
  for (const counts of [
    {},
    { moved: 9 },
    { moved: 1, cities: 1, zipcodes: 1 },
    { moved: 2, elsewhere: 1, elsewhereRecords: 1 },
    { moved: 4, elsewhere: 3, elsewhereRecords: 3 },
    {
      moved: 45,
      cities: 1,
      zipcodes: 1,
      elsewhere: 3,
      elsewhereRecords: 2,
      merged: ["Ha Kwai Chung"],
    },
    // Every entry merged; a server from before the zipcode label too.
    {
      moved: 2,
      cities: 1,
      zipcodes: 2,
      merged: ["Kwai Chung", "999077", "999077 (Kwai Chung)"],
    },
    { moved: 2, cities: 1, zipcodes: 1, merged: ["Tsing Yi", "999077"] },
  ]) {
    const { kept, ...read } = answer(counts);
    assert.equal(kept, 0);
    assert.deepEqual(
      retiredMoved(answer(counts)),
      read,
      JSON.stringify(counts),
    );
  }
  // Counts that cannot all be true: the page says it cannot tell.
  for (const counts of [
    // Nothing moved, yet entries moved or merged.
    { moved: 0, cities: 1 },
    { moved: 0, zipcodes: 1 },
    { moved: 0, cities: 1, merged: ["Kwai Chung"] },
    // As many prefixes elsewhere as in all, or more: none in this record.
    { moved: 0, elsewhere: 1, elsewhereRecords: 1 },
    { moved: 3, elsewhere: 3, elsewhereRecords: 1 },
    { moved: 3, elsewhere: 4, elsewhereRecords: 2 },
    // Prefixes elsewhere without a record, or a record without them.
    { moved: 5, elsewhere: 3, elsewhereRecords: 0 },
    { moved: 5, elsewhere: 0, elsewhereRecords: 1 },
    // More records than prefixes in them.
    { moved: 5, elsewhere: 1, elsewhereRecords: 2 },
    // More merged than moved entries.
    { moved: 2, cities: 1, merged: ["Kwai Chung", "999077"] },
    { moved: 2, cities: 1, zipcodes: 1, merged: ["A", "B", "C"] },
  ])
    assert.equal(retiredMoved(answer(counts)), null, JSON.stringify(counts));
  // A field it cannot read, as before.
  for (const counts of [
    { moved: -1 },
    { moved: 1.5 },
    { moved: "9" },
    { moved: Number.MAX_SAFE_INTEGER + 1 },
    { cities: null },
    { elsewhere: undefined },
    { merged: "Kwai Chung" },
    { moved: 1, cities: 1, merged: [""] },
    { moved: 1, cities: 1, merged: [7] },
  ])
    assert.equal(retiredMoved(answer(counts)), null, JSON.stringify(counts));
  for (const value of [null, undefined, "moved", 9, []])
    assert.equal(retiredMoved(value), null, String(value));
  assert.equal(
    retiredMoveLostMessage,
    "Couldn't tell whether the prefixes moved. Reload to check.",
  );
});

test("a merged zipcode is named by its old city in the line (ticket 4, AC6)", () => {
  // Read as the page reads it, so a tab opened before the label came reads
  // it the same way: the label is only text.
  const line = (counts: Record<string, unknown>) =>
    retiredMoveResultMessage(retiredMoved(answer(counts))!, "Kwai Tsing (KI)");
  assert.equal(
    line({
      moved: 2,
      cities: 1,
      zipcodes: 2,
      merged: ["Kwai Chung", "999077", "999077 (Kwai Chung)"],
    }),
    "Moved 2 prefixes, 1 city and 2 zipcodes to Kwai Tsing (KI). Kwai Chung, 999077 and 999077 (Kwai Chung) were merged into the existing ones.",
  );
  // Three at most, as before.
  assert.equal(
    line({
      moved: 4,
      cities: 2,
      zipcodes: 3,
      merged: [
        "Kwai Chung",
        "Tsing Yi",
        "999077",
        "999077 (Kwai Chung)",
        "999078 (Tsing Yi)",
      ],
    }),
    "Moved 4 prefixes, 2 cities and 3 zipcodes to Kwai Tsing (KI). Kwai Chung, Tsing Yi, 999077 and 2 more were merged into the existing ones.",
  );
});

test("a page of rows needs the owner's entries read again when it names one the page lacks (ticket 4)", () => {
  const lists = {
    cities: [{ id: "c1" }, { id: "c2" }],
    zipcodes: [{ id: "z1" }],
  };
  const at = (cityId: string | null, zipcodeId: string | null) => ({
    cityId,
    zipcodeId,
  });
  // Every name is there, or no row needs one.
  assert.equal(entriesMissing([], lists), false);
  assert.equal(
    entriesMissing(
      [at(null, null), at("c1", null), at("c2", "z1"), at(null, "z1")],
      lists,
    ),
    false,
  );
  // A city or a zipcode the lists lack: another tab moved it.
  assert.equal(entriesMissing([at("c1", null), at("c3", null)], lists), true);
  assert.equal(entriesMissing([at("c1", "z2")], lists), true);
  assert.equal(
    entriesMissing([at(null, "z1")], { cities: [], zipcodes: [] }),
    true,
  );
});

test("an appended page keeps the entries of the rows already on screen (ticket 4)", () => {
  const fresh = {
    cities: [{ id: "c2", name: "Kwai Chung" }],
    zipcodes: [{ id: "z2", code: "999077" }],
  };
  const old = {
    cities: [
      { id: "c1", name: "Kwai Chung" },
      { id: "c2", name: "Kwai Chung (before)" },
    ],
    zipcodes: [{ id: "z1", code: "999077" }],
  };
  // The fresh lists as read, then the old entries they lack, for the rows
  // that still name them; an entry in both is the fresh one.
  assert.deepEqual(keptEntries(fresh, old), {
    cities: [
      { id: "c2", name: "Kwai Chung" },
      { id: "c1", name: "Kwai Chung" },
    ],
    zipcodes: [
      { id: "z2", code: "999077" },
      { id: "z1", code: "999077" },
    ],
  });
  // Lists never read: the fresh ones alone; nothing is doubled.
  assert.deepEqual(keptEntries(fresh, null), fresh);
  assert.deepEqual(keptEntries(fresh, fresh), fresh);
});
