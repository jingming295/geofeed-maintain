import assert from "node:assert/strict";
import test from "node:test";
import {
  refreshSummary,
  syncOutcome,
} from "../../src/components/catalog/prefix-manager";

/*
 * The result line of Refresh from registry (ticket 26), from the API's answer to the
 * sentence on the page: the step to publish is named only when the refresh left the
 * record a draft. An answer that does not say so, from an older server, reads as a
 * draft: a sentence too many costs nothing, a change nobody mentions does.
 */

const counts = { added: 0, refreshed: 2, deactivated: 1, unchanged: 3 };
const only =
  "Registry refresh: 0 added, 2 refreshed, 1 deactivated, 3 unchanged.";
const andPublish = `${only} The public link keeps its last published version — and still answers 404 if nothing was ever published — until you publish.`;

const lineOf = (sync: unknown) => {
  const outcome = syncOutcome(sync);
  assert.ok(outcome && "counts" in outcome);
  return refreshSummary(outcome.counts);
};

test("a refresh that leaves no draft reports its counts and nothing more", () => {
  assert.equal(lineOf({ ...counts, draft: false }), only);
});

test("a refresh that leaves a draft names the step to publish", () => {
  assert.equal(lineOf({ ...counts, draft: true }), andPublish);
});

test("an answer that does not say reads as a draft", () => {
  assert.equal(lineOf(counts), andPublish);
  for (const draft of [null, 0, "", "false"])
    assert.equal(lineOf({ ...counts, draft }), andPublish, String(draft));
});

test("an answer without every count is no result, whatever it says of the draft", () => {
  assert.equal(
    syncOutcome({ added: 0, refreshed: 0, deactivated: 0, draft: false }),
    null,
  );
  assert.equal(syncOutcome({ ...counts, added: "0", draft: false }), null);
  assert.equal(syncOutcome(null), null);
});
