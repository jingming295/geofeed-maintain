import assert from "node:assert/strict";
import test from "node:test";
import {
  overviewHint,
  retiredHint,
  unlocatedClause,
  unlocatedHint,
} from "../../src/components/app/record-hints";

/*
 * A record's hints in words, pinned without a browser: the Overview's line
 * under the record's strip, the record sentence's "have no location" clause
 * and the retired count that heads the record's prefix list (epic 10, story 3;
 * the count left the sentence by the owner's decision of 2026-11-19).
 */

test("the Overview's line names each fact the record has, and only those", () => {
  // unlocated / retired, as the plan's matrix has them.
  assert.equal(
    overviewHint({ unlocated: 0, retired: 9 }),
    "9 prefixes use a retired code",
  );
  assert.equal(
    overviewHint({ unlocated: 1, retired: 7 }),
    "1 prefix has no location · 7 prefixes use a retired code",
  );
  assert.equal(
    overviewHint({ unlocated: 0, retired: 1 }),
    "1 prefix uses a retired code",
  );
  assert.equal(overviewHint({ unlocated: 0, retired: 0 }), null);
  // The unlocated fact alone, and both in the plural.
  assert.equal(
    overviewHint({ unlocated: 1, retired: 0 }),
    "1 prefix has no location",
  );
  assert.equal(
    overviewHint({ unlocated: 12, retired: 9 }),
    "12 prefixes have no location · 9 prefixes use a retired code",
  );
  // Counts read the way the rest of the page writes numbers.
  assert.equal(
    overviewHint({ unlocated: 1234, retired: 0 }),
    "1,234 prefixes have no location",
  );
});

test("each fact on its own, singular, plural and gone at zero", () => {
  assert.equal(unlocatedHint(0), null);
  assert.equal(unlocatedHint(1), "1 prefix has no location");
  assert.equal(unlocatedHint(2), "2 prefixes have no location");
  // The retired count is the Overview's second fact and the line above the
  // record's marked rows: one sentence for both places.
  assert.equal(retiredHint(0), null);
  assert.equal(retiredHint(1), "1 prefix uses a retired code");
  assert.equal(retiredHint(9), "9 prefixes use a retired code");
  assert.equal(retiredHint(1500), "1,500 prefixes use a retired code");
});

test("the record sentence keeps only the unlocated clause", () => {
  assert.equal(unlocatedClause(0), null);
  assert.equal(unlocatedClause(1), "1 has no location.");
  assert.equal(unlocatedClause(12), "12 have no location.");
  assert.equal(unlocatedClause(1000), "1,000 have no location.");
  // Nothing in the sentence's words speaks of retired codes any more.
  for (const unlocated of [1, 12])
    assert.doesNotMatch(unlocatedClause(unlocated) ?? "", /retired/);
});
