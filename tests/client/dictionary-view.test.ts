import assert from "node:assert/strict";
import test from "node:test";
import type { ApiCall } from "../../src/lib/client/api";
import {
  applyBody,
  applyOutcome,
  checkOutcome,
  confirmationNote,
  dictionaryHeadline,
  previewChanges,
  previewSummary,
  usageLine,
  type DictionaryPreview,
} from "../../src/components/catalog/dictionary-view";
import {
  dictionaryApplyFailedMessage,
  dictionaryCheckFailedMessage,
  dictionaryConfirmCountryMessage,
  dictionaryConfirmShareMessage,
  dictionaryForbiddenMessage,
  dictionaryInvalidReleaseMessage,
  dictionaryIsoNameText,
  dictionaryLostMessage,
  dictionaryNotSeededMessage,
  dictionaryStaleMessage,
  dictionaryUpstreamMessage,
  dictionaryUpToDateMessage,
  originBlockedMessage,
  signInMessage,
} from "../../src/modules/catalog/messages";

/*
 * Epic 10 stories 1 and 2: `/admin/dictionary` in words, pinned without a
 * browser. The header names the release the dictionary follows; a check's
 * answer becomes a preview, "up to date" or a failure line; an apply's answer
 * decides the status line, whether the preview is spent, and whether the page
 * is read again. Only the server's answer decides any of it, and an apply
 * carries back the counts of exactly what the card showed.
 */

const digest = "d".repeat(64);
// HK-NKT as the review's matrix has it: 10 prefixes, 9 of them routed, all in
// one live record of one owner.
const nkt = {
  code: "HK-NKT",
  name: "Kwai Tsing District",
  prefixes: 10,
  routed: 9,
  cities: 0,
  zipcodes: 0,
};
const subdivisions = (overrides: Record<string, unknown> = {}) => ({
  added: [{ code: "SG-01", name: "Central Singapore" }],
  retired: [nkt],
  restored: [{ code: "GT-AV", name: "Alta Verapaz" }],
  ...overrides,
});
const check = (overrides: Record<string, unknown> = {}): ApiCall => ({
  status: 200,
  result: {
    code: 0,
    message: "",
    data: {
      check: {
        version: "4.20.1",
        upToDate: false,
        digest,
        needsConfirmation: false,
        affected: { records: 1, owners: 1 },
        countries: {
          added: [],
          renamed: [{ code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" }],
          retired: [],
          restored: [],
        },
        subdivisions: subdivisions(),
        ...overrides,
      },
    },
  },
});
const refused = (status: number, code: string): ApiCall => ({
  status,
  result: { code, message: "" },
});
const empty = { added: [], retired: [], restored: [] };
const noCountries = { ...empty, renamed: [] };
const nobody = { records: 0, owners: 0 };
const andorra = {
  code: "AD",
  name: "Andorra",
  prefixes: 2,
  routed: 2,
  cities: 1,
  zipcodes: 1,
};
/** The preview a check became, or a failure if it did not become one. */
const previewOf = (reply: ApiCall): DictionaryPreview => {
  const outcome = checkOutcome(reply);
  assert.equal(outcome.kind, "preview", JSON.stringify(outcome));
  return (outcome as { preview: DictionaryPreview }).preview;
};

test("the header names the release, the time in UTC and the admin", () => {
  assert.deepEqual(
    dictionaryHeadline({ version: null, syncedAt: null, syncedBy: null }),
    {
      title: "The dictionary has never been synced.",
      note: "It still holds the bundled GeoNames snapshot.",
    },
  );
  assert.deepEqual(
    dictionaryHeadline({
      version: "4.20.1",
      syncedAt: new Date("2026-11-17T08:12:45Z"),
      syncedBy: "a@b.example",
    }),
    {
      title: "The dictionary follows iso-codes 4.20.1.",
      note: "Last synced 17 Nov 2026 08:12 UTC by a@b.example.",
    },
  );
  // A failed read claims no version at all.
  assert.equal(dictionaryHeadline(null).title, "The dictionary.");
});

test("a check becomes a preview, up to date, or a failure line", () => {
  assert.deepEqual(previewOf(check()), {
    version: "4.20.1",
    digest,
    countriesAdded: [],
    countriesRenamed: [
      { code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" },
    ],
    subdivisionsAdded: [{ code: "SG-01", name: "Central Singapore" }],
    countriesRetired: [],
    countriesRestored: [],
    subdivisionsRetired: [nkt],
    subdivisionsRestored: [{ code: "GT-AV", name: "Alta Verapaz" }],
    affected: { records: 1, owners: 1 },
    needsConfirmation: false,
  });
  assert.deepEqual(
    checkOutcome(
      check({
        upToDate: true,
        affected: nobody,
        countries: noCountries,
        subdivisions: empty,
      }),
    ),
    { kind: "current" },
  );
  // A retirement alone is something to apply.
  const retiring = checkOutcome(
    check({
      countries: noCountries,
      subdivisions: { ...empty, retired: [nkt] },
    }),
  );
  assert.equal(retiring.kind, "preview");
  const failed = (message: string, refresh = false) => ({
    kind: "failed",
    message,
    refresh,
  });
  assert.deepEqual(
    checkOutcome(refused(503, "upstream_unavailable")),
    failed(dictionaryUpstreamMessage),
  );
  assert.deepEqual(
    checkOutcome(refused(502, "invalid_release")),
    failed(dictionaryInvalidReleaseMessage),
  );
  assert.deepEqual(
    checkOutcome(refused(409, "not_seeded")),
    failed(dictionaryNotSeededMessage),
  );
  assert.deepEqual(
    checkOutcome(refused(401, "unauthenticated")),
    failed(signInMessage, true),
  );
  assert.deepEqual(
    checkOutcome(refused(403, "forbidden")),
    failed(dictionaryForbiddenMessage, true),
  );
  assert.deepEqual(
    checkOutcome(refused(403, "origin_not_allowed")),
    failed(originBlockedMessage),
  );
  // No answer, a proxy's page, a sanitized fault, or a 200 that is not a check:
  // a list missing or malformed, or a usage count that is not a count.
  for (const reply of [
    null,
    { status: 502, result: null },
    refused(503, "unavailable"),
    check({ digest: "not-a-digest" }),
    check({ upToDate: true }),
    check({ subdivisions: subdivisions({ added: [{ code: "SG-01" }] }) }),
    check({ subdivisions: subdivisions({ retired: undefined }) }),
    check({ subdivisions: subdivisions({ restored: [{ code: "GT-AV" }] }) }),
    check({
      countries: { added: [], renamed: [], retired: [] },
      subdivisions: subdivisions(),
    }),
    ...[-1, 1.5, "9", null, undefined].map((prefixes) =>
      check({
        subdivisions: subdivisions({ retired: [{ ...nkt, prefixes }] }),
      }),
    ),
    check({
      subdivisions: subdivisions({
        retired: [{ code: "HK-NKT", name: "Kwai Tsing District" }],
      }),
    }),
  ])
    assert.deepEqual(checkOutcome(reply), failed(dictionaryCheckFailedMessage));
});

test("the check's new answers are validated whole", () => {
  const failed = {
    kind: "failed",
    message: dictionaryCheckFailedMessage,
    refresh: false,
  };
  for (const reply of [
    // Routed prefixes: a count, and never more than the prefixes.
    ...[-1, 1.5, "9", null, undefined].map((routed) =>
      check({ subdivisions: subdivisions({ retired: [{ ...nkt, routed }] }) }),
    ),
    check({
      subdivisions: subdivisions({ retired: [{ ...nkt, routed: 11 }] }),
    }),
    // The records and owners the apply would bump: two counts that agree.
    check({ affected: undefined }),
    check({ affected: { records: 1 } }),
    check({ affected: { records: -1, owners: 0 } }),
    check({ affected: { records: 1, owners: 2 } }),
    check({ affected: { records: 1, owners: 0 } }),
    check({ affected: { records: 0, owners: 1 } }),
    // Only a retirement or a restore bumps a record.
    check({
      subdivisions: { ...empty, added: [{ code: "SG-01", name: "x" }] },
    }),
    // The confirmation flag: a boolean that agrees with what is retired.
    check({ needsConfirmation: undefined }),
    check({ needsConfirmation: "no" }),
    check({
      affected: nobody,
      countries: { ...noCountries, retired: [andorra] },
      subdivisions: empty,
    }),
    check({
      needsConfirmation: true,
      subdivisions: subdivisions({ retired: [] }),
    }),
    // ISO's name of a restored subdivision: absent, or a name.
    ...["", 7, null].map((isoName) =>
      check({
        subdivisions: subdivisions({
          restored: [{ code: "GT-AV", name: "Alta Verapaz", isoName }],
        }),
      }),
    ),
  ])
    assert.deepEqual(checkOutcome(reply), failed, JSON.stringify(reply));
});

test("a restored subdivision keeps its name and shows ISO's", () => {
  const preview = previewOf(
    check({
      countries: noCountries,
      subdivisions: {
        ...empty,
        restored: [
          { code: "GT-AV", name: "Alta Verapaz" },
          {
            code: "HK-NKT",
            name: "Kwai Tsing District",
            isoName: "Kwai Tsing",
          },
        ],
      },
    }),
  );
  assert.deepEqual(preview.subdivisionsRestored, [
    { code: "GT-AV", name: "Alta Verapaz" },
    { code: "HK-NKT", name: "Kwai Tsing District", isoName: "Kwai Tsing" },
  ]);
  // The row's words beside the dictionary's name.
  assert.equal(dictionaryIsoNameText("Kwai Tsing"), "ISO: Kwai Tsing");
});

test("a country or region alone is something to apply", () => {
  // Retired with no subdivision, then restored by a later release: each is a
  // preview of one change, never "up to date".
  const gone = previewOf(
    check({
      needsConfirmation: true,
      affected: nobody,
      countries: { ...noCountries, retired: [{ ...andorra, routed: 0 }] },
      subdivisions: empty,
    }),
  );
  assert.equal(previewChanges(gone), 1);
  assert.equal(
    previewSummary(gone),
    "1 country or region retired · no record will get a pending change",
  );
  const back = previewOf(
    check({
      affected: { records: 2, owners: 1 },
      countries: {
        ...noCountries,
        restored: [{ code: "AD", name: "Andorra" }],
      },
      subdivisions: empty,
    }),
  );
  assert.equal(previewChanges(back), 1);
  assert.equal(
    previewSummary(back),
    "1 country or region restored · 2 records of 1 owner will get a pending change",
  );
  // A check that says so, with an empty country list, is not one.
  assert.equal(
    checkOutcome(
      check({
        affected: nobody,
        countries: noCountries,
        subdivisions: empty,
      }),
    ).kind,
    "failed",
  );
});

test("a large retirement asks for the operator's confirmation", () => {
  // A country or region retired: the country sentence, whatever else retires.
  const country = previewOf(
    check({
      needsConfirmation: true,
      affected: nobody,
      countries: { ...noCountries, retired: [andorra] },
      subdivisions: empty,
    }),
  );
  assert.equal(confirmationNote(country), dictionaryConfirmCountryMessage);
  assert.equal(
    dictionaryConfirmCountryMessage,
    "This release retires a country or region, which is rare. Check the list before you apply.",
  );
  // Only subdivisions, more than 5% of them: the server knows the share.
  const share = previewOf(check({ needsConfirmation: true }));
  assert.equal(confirmationNote(share), dictionaryConfirmShareMessage);
  assert.equal(
    dictionaryConfirmShareMessage,
    "This release retires more than 5% of the subdivisions, which is rare. Check the list before you apply.",
  );
  // A usual release: no warning, no checkbox.
  assert.equal(confirmationNote(previewOf(check())), null);
});

test("an apply carries the counts the card showed", () => {
  const preview = previewOf(check());
  const counts = {
    countriesAdded: 0,
    countriesRenamed: 1,
    subdivisionsAdded: 1,
    countriesRetired: 0,
    countriesRestored: 0,
    subdivisionsRetired: 1,
    subdivisionsRestored: 1,
  };
  assert.deepEqual(applyBody(preview, false), {
    version: "4.20.1",
    digest,
    counts,
  });
  // A confirmation the check never asked for is not sent.
  assert.deepEqual(applyBody(preview, true), {
    version: "4.20.1",
    digest,
    counts,
  });
  const asked = previewOf(check({ needsConfirmation: true }));
  assert.deepEqual(applyBody(asked, true), {
    version: "4.20.1",
    digest,
    counts,
    confirmed: true,
  });
  // Unticked, there is none to send (and the page keeps Apply disabled).
  assert.equal("confirmed" in applyBody(asked, false), false);
});

test("an apply's answer decides the line, the preview and the refresh", () => {
  const applied = (recordsBumped: unknown): ApiCall => ({
    status: 200,
    result: {
      code: 0,
      message: "",
      data: { sync: { version: "4.20.1", recordsBumped } },
    },
  });
  assert.deepEqual(applyOutcome(applied(1), "4.20.1"), {
    message:
      "Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change.",
    clear: true,
    refresh: true,
  });
  assert.equal(
    applyOutcome(applied(2), "4.20.1").message,
    "Dictionary updated to iso-codes 4.20.1. 2 records now have a pending change.",
  );
  assert.equal(
    applyOutcome(applied(1234), "4.20.1").message,
    "Dictionary updated to iso-codes 4.20.1. 1,234 records now have a pending change.",
  );
  // No record moved: no second sentence.
  assert.equal(
    applyOutcome(applied(0), "4.20.1").message,
    "Dictionary updated to iso-codes 4.20.1.",
  );
  const lost = { message: dictionaryLostMessage, clear: false, refresh: false };
  // A lost or unreadable answer may sit on top of a commit.
  assert.deepEqual(applyOutcome(null, "4.20.1"), lost);
  assert.deepEqual(applyOutcome({ status: 504, result: null }, "4.20.1"), lost);
  assert.deepEqual(applyOutcome(applied(1), "4.21.0"), lost);
  assert.deepEqual(
    applyOutcome({ status: 200, result: { code: 0 } }, "4.20.1"),
    lost,
  );
  for (const recordsBumped of [undefined, null, -1, 1.5, "1"])
    assert.deepEqual(applyOutcome(applied(recordsBumped), "4.20.1"), lost);
  // The preview is spent.
  assert.deepEqual(applyOutcome(refused(409, "stale_preview"), "4.20.1"), {
    message: dictionaryStaleMessage,
    clear: true,
    refresh: true,
  });
  assert.deepEqual(applyOutcome(refused(409, "up_to_date"), "4.20.1"), {
    message: dictionaryUpToDateMessage,
    clear: true,
    refresh: true,
  });
  assert.deepEqual(applyOutcome(refused(409, "not_seeded"), "4.20.1"), {
    message: dictionaryNotSeededMessage,
    clear: true,
    refresh: true,
  });
  // Nothing changed, and the preview can be applied again.
  assert.deepEqual(
    applyOutcome(refused(503, "upstream_unavailable"), "4.20.1"),
    { message: dictionaryUpstreamMessage, clear: false, refresh: false },
  );
  assert.deepEqual(applyOutcome(refused(502, "invalid_release"), "4.20.1"), {
    message: dictionaryInvalidReleaseMessage,
    clear: false,
    refresh: false,
  });
  assert.deepEqual(applyOutcome(refused(401, "unauthenticated"), "4.20.1"), {
    message: signInMessage,
    clear: false,
    refresh: true,
  });
  // An old tab's body, a missing confirmation, and the rest: nothing changed.
  for (const reply of [
    refused(503, "unavailable"),
    refused(400, "invalid_request"),
    refused(413, "body_too_large"),
  ])
    assert.deepEqual(applyOutcome(reply, "4.20.1"), {
      message: dictionaryApplyFailedMessage,
      clear: false,
      refresh: false,
    });
});

test("the preview's count line names only what moves, then the records", () => {
  const entries = (length: number, prefix: string) =>
    Array.from({ length }, (_, i) => ({ code: `${prefix}${i}`, name: "x" }));
  const retiring = (length: number, prefix: string) =>
    entries(length, prefix).map((entry) => ({
      ...entry,
      prefixes: 0,
      routed: 0,
      cities: 0,
      zipcodes: 0,
    }));
  // Added, renamed and added subdivisions; then countries retired and
  // restored, and subdivisions retired and restored.
  const preview = (
    counts: [number, number, number, number?, number?, number?, number?],
    affected = nobody,
  ): DictionaryPreview => ({
    version: "4.20.1",
    digest,
    countriesAdded: entries(counts[0], "A"),
    countriesRenamed: Array.from({ length: counts[1] }, (_, i) => ({
      code: `R${i}`,
      from: "x",
      to: "y",
    })),
    subdivisionsAdded: entries(counts[2], "S-"),
    countriesRetired: retiring(counts[3] ?? 0, "C"),
    countriesRestored: entries(counts[4] ?? 0, "D"),
    subdivisionsRetired: retiring(counts[5] ?? 0, "T-"),
    subdivisionsRestored: entries(counts[6] ?? 0, "U-"),
    affected,
    needsConfirmation: false,
  });
  // Adds and renames never give a record a pending change.
  assert.equal(
    previewSummary(preview([0, 25, 284])),
    "25 countries or regions renamed · 284 subdivisions added · no record will get a pending change",
  );
  assert.equal(
    previewSummary(preview([1, 1, 1])),
    "1 country or region added · 1 country or region renamed · 1 subdivision added · no record will get a pending change",
  );
  assert.equal(
    previewSummary(preview([0, 0, 1284])),
    "1,284 subdivisions added · no record will get a pending change",
  );
  // Production's second check of 4.20.1, and a later release that brings one
  // code back: the groups' own order, then the records.
  assert.equal(
    previewSummary(preview([0, 0, 0, 0, 0, 80], { records: 1, owners: 1 })),
    "80 subdivisions retired · 1 record of 1 owner will get a pending change",
  );
  assert.equal(
    previewSummary(preview([0, 0, 0, 0, 0, 80, 1], { records: 3, owners: 2 })),
    "80 subdivisions retired · 1 subdivision restored · 3 records of 2 owners will get a pending change",
  );
  assert.equal(
    previewSummary(preview([0, 0, 0, 0, 0, 3], { records: 2, owners: 1 })),
    "3 subdivisions retired · 2 records of 1 owner will get a pending change",
  );
  // Retirements that reach no routed prefix.
  assert.equal(
    previewSummary(preview([0, 0, 0, 0, 0, 2])),
    "2 subdivisions retired · no record will get a pending change",
  );
  assert.equal(
    previewSummary(
      preview([1, 0, 2, 1, 2, 1, 2], { records: 1234, owners: 12 }),
    ),
    "1 country or region added · 2 subdivisions added · 1 country or region retired · 2 countries or regions restored · 1 subdivision retired · 2 subdivisions restored · 1,234 records of 12 owners will get a pending change",
  );
});

test("a code to retire says what still uses it, and what a feed prints", () => {
  const used = (
    prefixes: number,
    routed: number,
    cities: number,
    zipcodes: number,
  ) => usageLine({ prefixes, routed, cities, zipcodes });
  assert.equal(used(10, 9, 0, 0), "used by 10 prefixes (9 routed)");
  assert.equal(used(10, 9, 1, 0), "used by 10 prefixes (9 routed), 1 city");
  assert.equal(used(2, 1, 1, 0), "used by 2 prefixes (1 routed), 1 city");
  assert.equal(
    used(1, 1, 2, 1),
    "used by 1 prefix (1 routed), 2 cities, 1 zipcode",
  );
  // None of them printed: the count says so.
  assert.equal(used(2, 0, 0, 0), "used by 2 prefixes (0 routed)");
  assert.equal(used(0, 0, 0, 3), "used by 3 zipcodes");
  assert.equal(used(1234, 1000, 0, 0), "used by 1,234 prefixes (1,000 routed)");
  assert.equal(used(0, 0, 0, 0), "unused");
});
