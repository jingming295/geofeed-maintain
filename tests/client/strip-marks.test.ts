import assert from "node:assert/strict";
import test from "node:test";
import { stripMarksFor } from "../../src/infra/db/pending-diff";
import { STRIP_DENSE_AT } from "../../src/infra/db/overview";

/*
 * Feed lines are `/24`s and strip blocks are the annotated prefixes, so a draft
 * mark has to travel from one to the other by containment, landing on the block
 * that owns the line.
 */

test("an expanded /24 marks the prefix it came from", () => {
  assert.deepEqual(
    stripMarksFor(["64.118.128.0/24,AM,,,"], [], ["64.118.128.0/22"]),
    { "64.118.128.0/22": "added" },
  );
});

test("only the most specific block is marked, never its parent", () => {
  const blocks = ["64.118.128.0/21", "64.118.128.0/22", "64.118.132.0/22"];
  assert.deepEqual(
    stripMarksFor(
      ["64.118.128.0/24,AM,,,", "64.118.135.0/24,HK,,,"],
      ["64.118.128.0/24,HK,HK-NKT,,", "64.118.135.0/24,HK,HK-NKT,,"],
      blocks,
    ),
    { "64.118.128.0/22": "added", "64.118.132.0/22": "added" },
  );
});

test("a parent keeps the lines no child owns", () => {
  assert.deepEqual(
    stripMarksFor(
      ["45.62.173.0/24,HK,,,"],
      [],
      ["45.62.172.0/23", "45.62.172.0/24"],
    ),
    { "45.62.172.0/23": "added" },
  );
});

test("removals dash a block, and an addition on the same block wins", () => {
  const blocks = ["198.51.100.0/24", "203.0.112.0/23"];
  assert.deepEqual(
    stripMarksFor(
      ["203.0.113.0/24,HK,,,"],
      ["198.51.100.0/24,HK,,,", "203.0.112.0/24,HK,,,"],
      blocks,
    ),
    { "198.51.100.0/24": "removed", "203.0.112.0/23": "added" },
  );
});

test("IPv6 lines match by containment and never cross families", () => {
  assert.deepEqual(
    stripMarksFor(
      ["2404:c140:2200::/40,HK,,,", "0.0.0.0/24,HK,,,"],
      [],
      ["2404:c140::/32", "::/0"],
    ),
    { "2404:c140::/32": "added" },
  );
});

test("lines no block covers and malformed lines mark nothing", () => {
  assert.deepEqual(
    stripMarksFor(
      ["not a feed line", "bad/99,HK,,,"],
      ["192.0.2.0/24,HK,,,"],
      ["198.51.100.0/24"],
    ),
    {},
  );
});

test("a dense record draws no blocks, so it carries no marks", () => {
  const blocks = Array.from(
    { length: STRIP_DENSE_AT + 1 },
    (_, index) => `10.0.${index}.0/24`,
  );
  assert.deepEqual(stripMarksFor(["10.0.0.0/24,HK,,,"], [], blocks), {});
});
