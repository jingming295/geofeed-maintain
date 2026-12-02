import assert from "node:assert/strict";
import test from "node:test";
import { durationFor } from "../../src/components/app/toast";

/*
 * The toast's reading clock (retro V15): ~4 s base, extended by roughly 1 s
 * per 3 words of copy (UX spine), so long failure sentences stay readable.
 * Pinned without the provider — the function is pure text arithmetic.
 */

test("durationFor starts at the base and grows per 3 words", () => {
  assert.equal(durationFor("Published"), 5_000); // 1 word: one step already
  assert.equal(durationFor("Publish failed."), 5_000); // 2 words: same step
  assert.equal(durationFor("One two three four"), 6_000); // 4 words: two steps
  assert.equal(
    durationFor("A B C D E F G"), // 7 words: three steps
    7_000,
  );
});

test("durationFor counts the note's words with the title's", () => {
  assert.equal(
    durationFor("Published", "The public link now serves v2."), // 7 words
    7_000,
  );
  assert.equal(durationFor("Published", ""), 5_000); // empty note adds nothing
});

test("durationFor tolerates blank copy without throwing", () => {
  // The word count collapses to zero, so the base alone answers.
  assert.equal(durationFor(""), 4_000);
  assert.equal(durationFor(" ", "  "), 4_000);
});
