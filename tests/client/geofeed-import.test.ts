import assert from "node:assert/strict";
import test from "node:test";
import {
  importMaxBytes,
  importMaxRows,
  parseGeofeed,
  parseImport,
} from "../../src/modules/catalog/domain/geofeed-import";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";

test("file and paste keep physical line numbers, quotes, comments and the hierarchy", () => {
  const text =
    '\uFEFF# geofeed\n\n2001:0DB8:0000::/48,JP,,Tokyo,# office\n"192.0.2.0/24",us,us-ma," Bos\u200Bton ",02108\n';
  const rows = parseGeofeed(text);
  assert.deepEqual(parseGeofeed(text.replaceAll("\n", "\r\n")), rows);
  assert.deepEqual(rows, [
    {
      line: 3,
      cidr: "2001:0DB8:0000::/48",
      country: "JP",
      subdivision: null,
      city: "Tokyo",
      zipcode: null,
    },
    {
      line: 4,
      cidr: "192.0.2.0/24",
      country: "US",
      subdivision: "MA",
      city: "Boston",
      zipcode: "02108",
    },
  ]);
  assert.deepEqual(parseGeofeed("  # hello\r\n  \n#"), []);
  assert.deepEqual(parseGeofeed('192.0.2.1,JP,,"A""B",,future'), [
    {
      line: 1,
      cidr: "192.0.2.1/32",
      country: "JP",
      subdivision: null,
      city: 'A"B',
      zipcode: null,
      ignored: "future",
    },
  ]);
});

test("preview keeps the ignored columns and the original line before removing comments", () => {
  const raw = new Map<number, string>();
  const first = "192.0.2.0/24,US,US-NY,New,York,10001,other";
  const second = "2001:db8::/48,US,,,AB#12";
  const rows = parseGeofeed(`# header\r\n${first} # note\r${second}\n`, raw);
  assert.deepEqual(rows[0], {
    line: 2,
    cidr: "192.0.2.0/24",
    country: "US",
    subdivision: "NY",
    city: "New",
    zipcode: "York",
    ignored: "10001,other",
  });
  assert.equal(raw.get(3), second);
  assert.ok("zipcode" in rows[1] && rows[1].zipcode === "AB");
});

const issues = (text: string) =>
  parseGeofeed(text).map((row) => ("issue" in row ? row.issue : "ok"));

test("equivalent networks are all duplicates even beside a bad or empty location", () => {
  const lines = [
    "2001:db8::/48,JP,,,",
    "2001:0DB8:0::/48,US,,,",
    "2001:db8::/48,US,JP-13,,",
    "2001:db8::/48,,,,",
  ];
  for (const order of [lines, lines.toReversed()]) {
    assert.deepEqual(issues(order.join("\n")), Array(4).fill("duplicate"));
  }
  assert.deepEqual(
    issues("192.0.2.1,US,,,\n192.0.2.1/32,JP,,,\n192.0.2.0/24,JP,,,"),
    ["duplicate", "duplicate", "ok"],
  );
});

test("only a complete valid first column can make another row a duplicate", () => {
  const ip = "192.0.2.0/24";
  const bad = ip + " ".repeat(4100) + "junk,US,,,";
  const good = ip + ",JP,,,";
  assert.deepEqual(issues(bad + "\n" + good), ["network", "ok"]);
  assert.deepEqual(issues(good + "\n" + bad), ["ok", "network"]);
  assert.deepEqual(issues(bad.replace("junk", "") + "\n" + good), [
    "duplicate",
    "duplicate",
  ]);
});

test("the data limit counts UTF-16 units after trimming and stripping comments", () => {
  const sample = "192.0.2.0/24,US,US-NY,Albany,12207";
  const atLimit = sample.replace(
    "Albany",
    " ".repeat(4096 - sample.length) + "Albany",
  );
  assert.deepEqual(issues("  " + atLimit + "  # comment"), ["ok"]);
  assert.deepEqual(issues(atLimit.replace("Albany", " Albany")), [
    "line_too_long",
  ]);
  assert.deepEqual(issues(atLimit.replace("A", "🗽")), ["line_too_long"]);
});

test("one malformed record does not prevent a different network from being selected", () => {
  for (const [value, expected] of [
    ["invalid,US,,,", "network"],
    ["192.0.2.1/24,US,,,", "network"],
    ["192.0.2.0/24,US,JP-13,,", "subdivision"],
    ["192.0.2.0/24,US,CA,,", "subdivision"],
    ["192.0.2.0/24,ß,,,", "country"],
    ["192.0.2.0/24,,,Tokyo,", "country"],
    ["192.0.2.0/24,,,,", "empty"],
    ["192.0.2.0/24,US,,", "format"],
    ['192.0.2.0/24,US,,"New,York",', "format"],
    ["192.0.2.0/24,US,,Hi\0,", "format"],
    ["192.0.2.0/24,US,,\u200b,", "city"],
    ["192.0.2.0/24,US,,," + "x".repeat(121), "zipcode"],
  ])
    assert.deepEqual(issues(value + "\r\n2001:db8::/48,JP,,,"), [
      expected,
      "ok",
    ]);
});

test("bound input and accept only whole preview or confirmation requests", () => {
  const previewId = "a".repeat(64);
  for (const bad of [
    {},
    { text: "", userId: 1 },
    { text: "\ud800" },
    { text: "", previewId },
    { text: "", lines: [1] },
    ...[[1, 1], [0], [], ["1"], [1.5]].map((lines) => ({
      text: "",
      previewId,
      lines,
    })),
  ])
    assert.throws(() => parseImport(bad), CatalogFailure);
  assert.throws(
    () => parseGeofeed("é".repeat(importMaxBytes / 2 + 1)),
    CatalogFailure,
  );
  assert.throws(
    () => parseGeofeed("bad\n".repeat(importMaxRows + 1)),
    CatalogFailure,
  );
});
