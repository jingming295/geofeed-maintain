import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceLabel,
  isDeviceLabel,
} from "../../src/modules/identity/domain/device";

/*
 * Story 9.3: the coarse "Browser · OS" a sign-in records for its session. Pure
 * text in, a short fixed label (or null) out, so it is pinned here without a
 * database; the sign-in path that carries it is in
 * tests/postgres/account-sessions.test.ts.
 */

// Real User-Agent strings, one per browser and system the label names.
const recognised: readonly (readonly [string, string])[] = [
  [
    "Chrome · Windows",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Edge · Windows",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  ],
  [
    "Edge · Windows",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.102 Safari/537.36 Edge/18.19582",
  ],
  [
    "Opera · Windows",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0",
  ],
  [
    "Firefox · Windows",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ],
  [
    "Safari · macOS",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  ],
  [
    "Chrome · macOS",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Firefox · macOS",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  ],
  [
    "Safari · iOS",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  ],
  [
    "Safari · iOS",
    "Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
  ],
  [
    "Chrome · iOS",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  ],
  [
    "Firefox · iOS",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
  ],
  [
    "Edge · iOS",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.2903.68 Mobile/15E148 Safari/605.1.15",
  ],
  [
    "Opera · iOS",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1 OPT/5.0.0",
  ],
  [
    "Chrome · Android",
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  ],
  [
    "Samsung Internet · Android",
    "Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  ],
  [
    "Edge · Android",
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0",
  ],
  [
    "Opera · Android",
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 OPR/86.0.0.0",
  ],
  [
    "Firefox · Android",
    "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
  ],
  [
    "Chrome · ChromeOS",
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Chrome · Linux",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  // Headless Chrome (what a test browser sends) is still Chrome.
  [
    "Chrome · Linux",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Firefox · Linux",
    "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ],
];

test("a known browser on a known system is named by both", () => {
  for (const [label, userAgent] of recognised)
    assert.equal(deviceLabel(userAgent), label, userAgent);
});

test("every browser and every system the label names is covered", () => {
  const seen = new Set(recognised.map(([label]) => label));
  const halves = (index: 0 | 1) =>
    new Set([...seen].map((label) => label.split(" · ")[index]));
  assert.deepEqual(
    [...halves(0)].sort(),
    ["Chrome", "Edge", "Firefox", "Opera", "Safari", "Samsung Internet"],
  );
  assert.deepEqual(
    [...halves(1)].sort(),
    ["Android", "ChromeOS", "Linux", "Windows", "iOS", "macOS"],
  );
});

test("anything else is null, which the page shows as Unknown device", () => {
  for (const userAgent of [
    undefined,
    null,
    "",
    " ",
    "curl/8.5.0",
    "node",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    // A known browser on a system the label does not name.
    "Mozilla/5.0 (PlayStation; PlayStation 5/2.26) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0 Safari/605.1.15",
    // A known system with no browser the label names.
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) SomeAgent/1.0",
    // Android's old stock browser looks like Safari but is not.
    "Mozilla/5.0 (Linux; U; Android 4.0.3; ko-kr; LG-L160L Build/IML74K) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30",
  ])
    assert.equal(deviceLabel(userAgent), null, String(userAgent));
});

test("it never throws and never reads past a bounded prefix", () => {
  for (const value of [0, 1, true, {}, [], Symbol("ua"), () => "Chrome/1"])
    assert.equal(deviceLabel(value), null);
  // A token beyond the first kilobyte is ignored.
  assert.equal(deviceLabel(`${"x".repeat(2048)} Chrome/131 (Windows)`), null);
  assert.equal(
    deviceLabel(`Chrome/131 (Windows) ${"x".repeat(1_000_000)}`),
    "Chrome · Windows",
  );
  // Inputs shaped to make a pattern backtrack still answer at once.
  for (const value of [
    "Edg".repeat(100_000),
    "Version/".repeat(50_000),
    "\u0000".repeat(100_000),
    "Windows ".repeat(50_000),
  ]) {
    const started = performance.now();
    deviceLabel(value);
    assert.ok(performance.now() - started < 250, value.slice(0, 12));
  }
});

test("the store keeps only a label the parser produces, at most 64 characters", () => {
  for (const [label, userAgent] of recognised) {
    assert.equal(isDeviceLabel(deviceLabel(userAgent)), true, label);
    assert.ok(label.length <= 64, label);
  }
  for (const value of [
    null,
    undefined,
    "",
    "Chrome",
    "Chrome · Plan 9",
    "chrome · windows",
    recognised[0][1],
    "x".repeat(65),
  ])
    assert.equal(isDeviceLabel(value), false, String(value));
});
