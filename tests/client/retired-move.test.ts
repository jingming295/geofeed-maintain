import assert from "node:assert/strict";
import test from "node:test";
import { retiredSubdivisionsInUse } from "../../src/components/catalog/location-view";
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
 * of each matrix row, and the sentence each refusal gets.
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

test("a move's result line says what moved and what kept the code", () => {
  // The matrix: Replace, Clear, Some kept and None movable.
  assert.equal(
    retiredMoveResultMessage({ moved: 9, kept: 0 }, "Kwai Tsing (KI)"),
    "Moved 9 prefixes to Kwai Tsing (KI).",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 9, kept: 0 }, null),
    "Removed the subdivision from 9 prefixes.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 7, kept: 2 }, "Kwai Tsing (KI)"),
    "Moved 7 prefixes to Kwai Tsing (KI). 2 keep the code: their city or zipcode is in it.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 0, kept: 2 }, "Kwai Tsing (KI)"),
    "No prefix moved: each one's city or zipcode is in that subdivision.",
  );
  // The singulars, a clear that keeps some, and a code with nothing on it
  // any more (another tab moved them first).
  assert.equal(
    retiredMoveResultMessage({ moved: 1, kept: 1 }, "Kwai Tsing (KI)"),
    "Moved 1 prefix to Kwai Tsing (KI). 1 keeps the code: its city or zipcode is in it.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 1, kept: 0 }, null),
    "Removed the subdivision from 1 prefix.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 3, kept: 2 }, null),
    "Removed the subdivision from 3 prefixes. 2 keep the code: their city or zipcode is in it.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 0, kept: 1 }, null),
    "No prefix moved: its city or zipcode is in that subdivision.",
  );
  assert.equal(
    retiredMoveResultMessage({ moved: 0, kept: 0 }, "Kwai Tsing (KI)"),
    "No prefix is on that subdivision any more. Nothing changed.",
  );
  // Thousands, as every count on the page.
  assert.equal(
    retiredMoveResultMessage({ moved: 1234, kept: 1500 }, "Kwai Tsing (KI)"),
    "Moved 1,234 prefixes to Kwai Tsing (KI). 1,500 keep the code: their city or zipcode is in it.",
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
