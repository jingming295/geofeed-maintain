import assert from "node:assert/strict";
import test from "node:test";
import { pendingTarget } from "../../src/infra/db/overview";
import type { OverviewAsn } from "../../src/infra/db/overview";

/*
 * Story 8.6: `pendingTarget` picks the one record the Pending diff card reads.
 * The function was a private detail of the server page read until the retro
 * (VG3) asked for it to be testable on its own; it is pure — aggregate rows in
 * plus an optional `?draft=` preference, target and cheap draft count out —
 * so these cases need no database. The rules pinned here:
 *
 *  - a blocked record is never the target, even when it is the only one
 *    waiting; `drafts` counts non-blocked waiting records only;
 *  - a valid `?draft=` choice is honoured, a garbage value falls back to the
 *    first waiting record in aggregate order;
 *  - a quiet account (nothing waiting) targets the most recently published
 *    non-blocked record, and a never-published quiet account targets nothing.
 */

// The subset of the aggregate row the function reads.
function row(partial: Partial<OverviewAsn> & { id: string }): OverviewAsn {
  return {
    asNumber: 64500,
    publicId: "",
    prefixCount: 0,
    unlocated: 0,
    retired: 0,
    version: null,
    publishedAt: null,
    pending: false,
    blocked: false,
    hasCandidate: false,
    ...partial,
  };
}

const cases: Array<{
  name: string;
  asns: OverviewAsn[];
  preferred?: string;
  expected: { asnId: string | null; drafts: number };
}> = [
  {
    name: "a blocked-pending record alone is no target and no draft",
    asns: [row({ id: "blocked", blocked: true, pending: true })],
    expected: { asnId: null, drafts: 0 },
  },
  {
    name: "blocked plus open pending: the open record is the target and drafts counts open records only",
    asns: [
      row({ id: "blocked", asNumber: 64501, blocked: true, pending: true }),
      row({ id: "open-a", asNumber: 64502, pending: true }),
      row({ id: "open-b", asNumber: 64503, pending: true }),
    ],
    expected: { asnId: "open-a", drafts: 2 },
  },
  {
    name: "a preferred number that matches an open waiting record is chosen",
    asns: [
      row({ id: "first", asNumber: 64502, pending: true }),
      row({ id: "second", asNumber: 64503, pending: true }),
    ],
    preferred: "64503",
    expected: { asnId: "second", drafts: 2 },
  },
  {
    name: "a garbage preferred value falls back to the first in aggregate order",
    asns: [
      row({ id: "first", asNumber: 64502, pending: true }),
      row({ id: "second", asNumber: 64503, pending: true }),
    ],
    preferred: "not-a-number",
    expected: { asnId: "first", drafts: 2 },
  },
  {
    name: "a quiet account targets the most recently published record",
    asns: [
      row({
        id: "older",
        asNumber: 64502,
        version: 1,
        publishedAt: new Date("2026-01-01T00:00:00Z"),
      }),
      row({
        id: "newer",
        asNumber: 64503,
        version: 3,
        publishedAt: new Date("2026-06-01T00:00:00Z"),
      }),
    ],
    expected: { asnId: "newer", drafts: 0 },
  },
  {
    name: "the publishedAt order wins even when the aggregate lists the older record last",
    asns: [
      row({
        id: "newer",
        asNumber: 64502,
        version: 2,
        publishedAt: new Date("2026-06-01T00:00:00Z"),
      }),
      row({
        id: "older",
        asNumber: 64503,
        version: 1,
        publishedAt: new Date("2026-01-01T00:00:00Z"),
      }),
    ],
    expected: { asnId: "newer", drafts: 0 },
  },
  {
    name: "a blocked record's newer publish never becomes the quiet target",
    asns: [
      row({
        id: "open",
        asNumber: 64502,
        version: 1,
        publishedAt: new Date("2026-01-01T00:00:00Z"),
      }),
      row({
        id: "blocked",
        asNumber: 64503,
        version: 2,
        publishedAt: new Date("2026-06-01T00:00:00Z"),
        blocked: true,
      }),
    ],
    expected: { asnId: "open", drafts: 0 },
  },
  {
    name: "an account with nothing published and nothing waiting targets nothing",
    asns: [row({ id: "quiet" })],
    expected: { asnId: null, drafts: 0 },
  },
];

test("pendingTarget picks the card target from aggregate rows", () => {
  for (const { name, asns, preferred, expected } of cases) {
    assert.deepEqual(pendingTarget(asns, preferred), expected, name);
  }
});
