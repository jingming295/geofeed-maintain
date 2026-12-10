import assert from "node:assert/strict";
import test from "node:test";
import type { PendingDiffView } from "../../src/infra/db/pending-diff";
import {
  publishOffer,
  seamQuiet,
} from "../../src/components/app/pending-diff-card";
import { publishedNotice } from "../../src/components/app/pending-diff-actions";

/*
 * The Pending diff card's quiet-seam rule (retro V15): when the cheap drafts
 * mark says the account waits but the precise diff answered a quiet state,
 * the card must render as the quiet card, never as a "+0 −0" diff with a
 * version arrow. Pinned here as a pure predicate over the diff view.
 */

const view = (over: Partial<PendingDiffView>): PendingDiffView => ({
  asNumber: 64500,
  currentVersion: 1,
  nextVersion: 2,
  firstPublish: false,
  additions: [],
  removals: [],
  totalAdded: 0,
  totalRemoved: 0,
  stripMarks: {},
  currentLineCount: 1,
  publishedPreview: ["203.0.113.0/24,HK,,,"],
  fileMissing: false,
  ...over,
});

const seamCases: Array<{
  name: string;
  waiting: boolean;
  diff: PendingDiffView | null;
  expected: boolean;
}> = [
  {
    name: "waiting plus a zero-count diff with a preview is the seam",
    waiting: true,
    diff: view({}),
    expected: true,
  },
  {
    name: "a quiet account (nothing waiting) is never the seam",
    waiting: false,
    diff: view({}),
    expected: false,
  },
  {
    name: "a first publish is a waiting card even at zero counts",
    waiting: true,
    diff: view({ firstPublish: true, publishedPreview: null }),
    expected: false,
  },
  {
    name: "real change counts are a waiting card",
    waiting: true,
    diff: view({ totalAdded: 1, publishedPreview: null }),
    expected: false,
  },
  {
    name: "a missing served file cannot answer the quiet card",
    waiting: true,
    diff: view({ fileMissing: true, publishedPreview: null }),
    expected: false,
  },
  {
    name: "a zero-count diff without a readable preview is not the seam",
    waiting: true,
    diff: view({ publishedPreview: null }),
    expected: false,
  },
  {
    name: "a failed read (no diff) is never the seam",
    waiting: true,
    diff: null,
    expected: false,
  },
];

test("seamQuiet decides between the quiet card and the waiting card", () => {
  for (const { name, waiting, diff, expected } of seamCases) {
    assert.equal(seamQuiet(waiting, diff), expected, name);
  }
});

/*
 * The owner's report (2026-12-10): Replace… onto No subdivision from a retired
 * one prints no different line, yet the cheap mark says a draft waits. The
 * card keeps the served lines but still offers Publish, without a version
 * number, because a generation of identical bytes opens no version.
 */
test("publishOffer keeps Publish on the seam, without a version number", () => {
  const cases: Array<{
    name: string;
    waiting: boolean;
    diff: PendingDiffView;
    expected: { publishable: boolean; nextVersion: number | null };
  }> = [
    {
      name: "the seam: a waiting draft that prints no different line",
      waiting: true,
      diff: view({}),
      expected: { publishable: true, nextVersion: null },
    },
    {
      name: "a quiet record offers no Publish",
      waiting: false,
      diff: view({}),
      expected: { publishable: false, nextVersion: 2 },
    },
    {
      name: "real changes publish the next version",
      waiting: true,
      diff: view({ totalAdded: 1, publishedPreview: null }),
      expected: { publishable: true, nextVersion: 2 },
    },
    {
      name: "a first publish names v1",
      waiting: true,
      diff: view({
        currentVersion: null,
        nextVersion: 1,
        firstPublish: true,
        publishedPreview: null,
        currentLineCount: null,
      }),
      expected: { publishable: true, nextVersion: 1 },
    },
    {
      name: "a missing served file still lets a waiting draft publish",
      waiting: true,
      diff: view({ fileMissing: true, publishedPreview: null }),
      expected: { publishable: true, nextVersion: 2 },
    },
  ];
  for (const { name, waiting, diff, expected } of cases)
    assert.deepEqual(publishOffer(waiting, diff), expected, name);
});

test("publishedNotice tells an unchanged publish from a new version", () => {
  const row = (version: number, current: boolean) => ({
    id: `v${version}`,
    version,
    current,
  });

  // Identical bytes: v4 stays current, nothing to undo.
  assert.deepEqual(publishedNotice(138997, 4, [row(4, true), row(3, false)]), {
    title: "Published as138997.csv v4",
    note: "The file didn't change, so your public link still serves v4.",
    restore: null,
  });

  // A new version: the toast offers the one it replaced.
  assert.deepEqual(
    publishedNotice(138997, 4, [row(5, true), row(4, false), row(3, false)]),
    {
      title: "Published as138997.csv v5",
      note: "Your public link now serves v5.",
      restore: row(4, false),
    },
  );

  // A first publish has no earlier version to compare or restore.
  assert.deepEqual(publishedNotice(64500, null, [row(1, true)]), {
    title: "Published as64500.csv v1",
    note: "Your public link now serves v1.",
    restore: null,
  });

  // The list could not be read: no number is claimed, no Restore offered.
  assert.deepEqual(publishedNotice(64500, 4, null), {
    title: "Published as64500.csv",
    note: "Your public link now serves the new version.",
    restore: null,
  });
});
