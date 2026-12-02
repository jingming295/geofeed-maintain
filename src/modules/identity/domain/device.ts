/*
 * Story 9.3: the coarse "Browser · OS" label a sign-in records for its session
 * (epic 9 decision, 2026-11-13), so the account page can tell one signed-in
 * browser from another. Only the label is kept: the raw User-Agent is read
 * here and dropped, and no IP address is ever involved.
 *
 * Sign-in is the riskiest path this touches, so the label must never decide
 * whether a sign-in succeeds: the scan is bounded, every pattern is a plain
 * token match that runs in linear time, the result is one of a fixed set of
 * short strings, and anything unexpected becomes `null` (shown as "Unknown
 * device").
 */

/** A real User-Agent fits well inside this; the tail of a longer one is ignored. */
const userAgentScanLimit = 1024;

// Order matters: every Chromium browser also says "Chrome/", and Edge on iOS
// also carries Safari's "Version/… Safari/", so the specific tokens come first.
// A Chromium browser without a token of its own (Brave, Vivaldi, a webview)
// reads as Chrome — coarse on purpose.
const browsers: readonly (readonly [string, (userAgent: string) => boolean])[] =
  [
    ["Edge", (ua) => /\b(?:Edg|EdgA|EdgiOS|Edge)\//.test(ua)],
    ["Opera", (ua) => /\b(?:OPR|OPiOS|OPT)\/|\bOpera\b/.test(ua)],
    ["Samsung Internet", (ua) => /\bSamsungBrowser\//.test(ua)],
    ["Firefox", (ua) => /\b(?:Firefox|FxiOS)\//.test(ua)],
    // No leading word boundary: headless Chrome says "HeadlessChrome/".
    ["Chrome", (ua) => /(?:Chrome|CriOS|Chromium)\//.test(ua)],
    // Android's old stock browser also says "Version/… Safari/".
    [
      "Safari",
      (ua) =>
        /\bVersion\/\d/.test(ua) &&
        /\bSafari\//.test(ua) &&
        !/\bAndroid\b/.test(ua),
    ],
  ];

// Order matters here too: iOS says "like Mac OS X", Android says "Linux", and
// Windows Phone says both "Android" and "iPhone".
const systems: readonly (readonly [string, RegExp])[] = [
  ["Windows", /\bWindows\b/],
  ["iOS", /\b(?:iPhone|iPad|iPod)\b/],
  ["Android", /\bAndroid\b/],
  ["ChromeOS", /\bCrOS\b/],
  ["macOS", /\bMacintosh\b|\bMac OS X\b/],
  ["Linux", /\bLinux\b/],
];

/** Every label `deviceLabel` can produce; the store keeps nothing else. */
const labels: ReadonlySet<string> = new Set(
  browsers.flatMap(([browser]) =>
    systems.map(([system]) => `${browser} · ${system}`),
  ),
);

/**
 * "Chrome · Windows", "Safari · iOS", … from a User-Agent, or `null` when
 * either half is not recognised (or the header is missing). Total: it never
 * throws, whatever it is given.
 */
export function deviceLabel(userAgent: unknown): string | null {
  try {
    if (typeof userAgent !== "string" || userAgent === "") return null;
    const ua = userAgent.slice(0, userAgentScanLimit);
    const browser = browsers.find(([, matches]) => matches(ua))?.[0];
    const system = systems.find(([, pattern]) => pattern.test(ua))?.[0];
    return browser && system ? `${browser} · ${system}` : null;
  } catch {
    return null;
  }
}

/** Whether a value is one of the labels `deviceLabel` produces. */
export function isDeviceLabel(value: unknown): value is string {
  return typeof value === "string" && labels.has(value);
}
