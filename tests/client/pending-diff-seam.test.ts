import assert from "node:assert/strict";
import test from "node:test";
import type { PendingDiffView } from "../../src/infra/db/pending-diff";
import { seamQuiet } from "../../src/components/app/pending-diff-card";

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
