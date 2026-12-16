// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/strip-order.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded, so a run against a build
// that still has a defect reaches every step.
// DESIGN.md · Strip order, on the production server. An owner with a sparse and
// a dense record, each across three countries or regions with places split
// over several islands: the strips open in address order with Address checked;
// a click on Location sets the cookie (a year, Path=/, Lax, not Secure on
// http), regroups every strip (one segment and one tick per place, 6px between
// countries or regions and 3px elsewhere, the ruler column-identical) with each
// segment mounted anew, and another tab of the same browser follows without
// coming to the foreground, its pinned card closing; a sparse block and the
// dense card from the keyboard (Home, Enter, Shift+→, ←, End) name the
// prefixes the mapping names, the reads ask for address order indexes, and
// "#k of N in Place" counts inside the place; the raw HTML of a reload is
// already in location order with Location checked, and the hydrated page
// agrees; Tab lands on the checked item, ←/→ and ↑/↓ check and focus the other
// one, close a pinned card and delete the cookie on Address, and the strip
// then hands focus to Copy line again; bad cookies read as Address; a view
// writes no cookie without one and renews a remembered Location for a year,
// with the toggle or without it; an owner whose strips draw the same in both
// orders gets no toggle; at 390px the heading and the toggle share a line, the
// legend wraps under and nothing scrolls sideways; the thumb slides in 120ms,
// at once under reduced motion.
// Then ticket 5 (repro 1–5, AC 2–4, 6–8, 10), each step on pages of its own: a
// cookie deleted behind the page's back changes nothing until the tab returns
// to the foreground, and then the toggle and both strips change in one frame;
// a message switches a page whose cookie still says address; hover, scrub and
// the arrow keys never read the cookie, the page opens one channel and never
// hears its own message; the foreground renews a remembered Location; in dark
// mode the thumb is lighter than its track; a redraw that closes a focused
// card hands focus to the strip; a failed dense read is read again on the next
// pin, but a read in flight never twice; on https the cookie is Secure; a
// dense prefix pinned again in Location shows the same prefix without a read.
// The database's public schema must be migrated; the rows the walk needs are
// added with fresh accounts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { genericMessage } from "../../src/modules/catalog/messages";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34581;
const origin = `http://localhost:${port}`;
const secureOrigin = "https://strip.test";
const cookieName = "ledger-strip-order";
const oneYear = 31_536_000;

const soft = process.env.WALK_SOFT === "1";
const failed: string[] = [];
const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(
    `${ok ? "ok" : "NOT OK"} - ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
  );
  if (ok) return;
  failed.push(label);
  if (!soft) assert.ok(ok, label);
};
// One step of the walk. A wait that runs out, or an element that never comes,
// ends the step as one NOT OK; under WALK_SOFT the walk goes on to the next.
const step = async (label: string, body: () => Promise<void>) => {
  try {
    await body();
  } catch (error) {
    if (!soft) throw error;
    const message = error instanceof Error ? error.message : String(error);
    check(`${label}: the step ran to the end`, false, message.split("\n")[0]);
  }
};
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
// Polls `probe` until it holds or `ms` run out; never throws.
const until = async (probe: () => Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await settle(50);
  }
};

// The minimal surface of Playwright (1.64) this walk uses; the module is
// loaded at run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Locator = {
  locator(selector: string, options?: object): Locator;
  getByRole(role: string, options?: object): Locator;
  getByText(text: string | RegExp, options?: object): Locator;
  first(): Locator;
  nth(index: number): Locator;
  count(): Promise<number>;
  click(): Promise<void>;
  hover(): Promise<void>;
  focus(): Promise<void>;
  boundingBox(): Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  getAttribute(name: string): Promise<string | null>;
  innerText(): Promise<string>;
  evaluate<T>(fn: (element: never) => T): Promise<T>;
};
type Cookie = {
  name: string;
  value: string;
  expires: number;
  path: string;
  sameSite: string;
  secure: boolean;
};
type Request = {
  url(): string;
  method(): string;
  allHeaders(): Promise<Record<string, string>>;
  postData(): string | null;
};
type Route = {
  request(): Request;
  abort(): Promise<void>;
  continue(): Promise<void>;
  fulfill(response: {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
  }): Promise<void>;
};
type Session = {
  send<T>(method: string, params?: object): Promise<T>;
  detach(): Promise<void>;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  addInitScript(script: string): Promise<void>;
  cookies(): Promise<Cookie[]>;
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<Session>;
  route(
    url: string | RegExp,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  request: { get(url: string): Promise<{ text(): Promise<string> }> };
  close(): Promise<void>;
};
type Page = {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  context(): Context;
  locator(selector: string, options?: object): Locator;
  getByRole(role: string, options?: object): Locator;
  keyboard: { press(key: string): Promise<void> };
  mouse: {
    move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  };
  // A string is evaluated as it stands: page code that needs named helpers
  // goes in as a string, because a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string | (() => T)): Promise<T>;
  on(event: string, handler: (value: never) => void): void;
  route(
    url: string | RegExp,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  unroute(url: string | RegExp): Promise<void>;
};
type Browser = {
  newContext(options: {
    viewport: { width: number; height: number };
    reducedMotion?: "reduce";
    colorScheme?: "light" | "dark";
  }): Promise<Context>;
  close(): Promise<void>;
};

// A record's layout in address order: country or region, city (null for a
// country-level annotation) and how many consecutive prefixes.
type Segment = [country: string, city: string | null, count: number];

// The plan's example, sparse: Kwai Chung and Ashburn each in two islands.
const sparseLayout: Segment[] = [
  ["US", "Ashburn", 1],
  ["HK", "Kwai Chung", 2],
  ["DE", "Frankfurt", 1],
  ["HK", "Kwai Chung", 1],
  ["US", "Ashburn", 2],
  ["HK", null, 2],
];
// Dense (over 160 prefixes), the same three countries or regions, so the page
// ranks Hong Kong (105) over the United States (83) over Germany (21).
const denseLayout: Segment[] = [
  ["US", "Ashburn", 30],
  ["HK", "Kwai Chung", 40],
  ["DE", "Frankfurt", 20],
  ["HK", "Tsuen Wan", 30],
  ["HK", "Kwai Chung", 30],
  ["US", null, 20],
  ["US", "Ashburn", 30],
];
// The other owner: one country or region per strip, every place in one island
// and in count order, so both orders draw the same.
const sameLayout: Segment[] = [
  ["DE", "Berlin", 3],
  ["DE", null, 1],
];
const singleLayout: Segment[] = [["HK", null, 2]];

/*
 * What a page shows, read in the page: the checked radio's label, its
 * aria-hidden copy left out as a screen reader leaves it, and each strip's
 * ruler by record. As a string, for the reason on `Page.evaluate`.
 */
const statePrelude = `
  const label = (element) => {
    const copy = element.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
    return copy.textContent.trim();
  };
  const state = () => ({
    toggle: [
      ...document.querySelectorAll(
        '[aria-label="Order the strips by"] [role="radio"][aria-checked="true"]',
      ),
    ]
      .map(label)
      .join(" | "),
    strips: Object.fromEntries(
      [...document.querySelectorAll('[role="group"][aria-label*=" address space"]')].map(
        (group) => [
          group.getAttribute("aria-label").split(" ")[0],
          [...group.querySelectorAll(":scope > div.mt-2 > div")]
            .map((tick) => tick.getAttribute("title"))
            .join(" | "),
        ],
      ),
    ),
  });`;
type Shown = { toggle: string; strips: Record<string, string> };

/*
 * Hidden, then visible: the tab coming back to the foreground. A headless page
 * never leaves it, so the walk sets `visibilityState` and fires the event
 * itself.
 */
const flipBody = `
  for (const visibility of ["hidden", "visible"]) {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }`;

/*
 * AC 3's counters, installed before the page's own scripts: every read of
 * `document.cookie`, every channel the page opens and every message those
 * channels receive.
 */
const countingScript = `(() => {
  const counts = { reads: 0, opened: 0, received: 0 };
  window.__stripCounts = counts;
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
  Object.defineProperty(Document.prototype, "cookie", {
    configurable: true,
    enumerable: cookie.enumerable,
    get() {
      counts.reads += 1;
      return cookie.get.call(this);
    },
    set(value) {
      cookie.set.call(this, value);
    },
  });
  const Native = window.BroadcastChannel;
  const Counted = function (name) {
    const channel = new Native(name);
    counts.opened += 1;
    channel.addEventListener("message", () => {
      counts.received += 1;
    });
    return channel;
  };
  Counted.prototype = Native.prototype;
  window.BroadcastChannel = Counted;
})();`;

// WCAG 2 relative luminance and contrast, for the thumb and its track.
type Rgba = { r: number; g: number; b: number; a: number };
const rgba = (color: string): Rgba => {
  const [r = 0, g = 0, b = 0, a = 1] = (color.match(/[\d.]+/g) ?? []).map(
    Number,
  );
  return { r, g, b, a };
};
const over = (top: Rgba, base: Rgba): Rgba => ({
  r: top.r * top.a + base.r * (1 - top.a),
  g: top.g * top.a + base.g * (1 - top.a),
  b: top.b * top.a + base.b * (1 - top.a),
  a: 1,
});
const luminance = ({ r, g, b }: Rgba) => {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};
const contrast = (one: Rgba, other: Rgba) => {
  const [high, low] = [luminance(one), luminance(other)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

async function main() {
  const pool = new Pool({ connectionString: database });
  const admin = await pool.connect();
  const rows = catalogRows(admin, new PostgresIdentityStore(pool));
  await admin.query(
    `INSERT INTO countries (code, name) VALUES ('DE', 'Germany'), ('HK', 'Hong Kong'),
       ('US', 'United States') ON CONFLICT (code) DO NOTHING`,
  );
  // The names the page shows, and a retired mark where the dictionary has one.
  const named = new Map(
    (
      await admin.query(
        "SELECT code, name, retired_at IS NOT NULL AS retired FROM countries WHERE code = ANY($1)",
        [["DE", "HK", "US"]],
      )
    ).rows.map((row) => [
      row.code as string,
      row.retired ? `${row.name} retired` : (row.name as string),
    ]),
  );
  const placeName = (country: string, city: string | null) =>
    city ?? named.get(country)!;

  const owner = await rows.user();
  const other = await rows.user();
  const asBase = 4_100_000_000 + Math.floor(Math.random() * 90_000_000) * 2;
  const cityIds = new Map<string, string>();
  const seed = async (
    user: string,
    asNumber: number,
    layout: Segment[],
    octet: number,
  ) => {
    const record = await rows.record(user, asNumber);
    const cidrs: string[] = [];
    const countries: string[] = [];
    const cities: (string | null)[] = [];
    for (const [country, city, count] of layout) {
      let cityId: string | null = null;
      if (city) {
        const key = `${user} ${country} ${city}`;
        if (!cityIds.has(key))
          cityIds.set(
            key,
            (
              await admin.query(
                "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, $2, NULL, $3) RETURNING id",
                [user, country, city],
              )
            ).rows[0].id as string,
          );
        cityId = cityIds.get(key)!;
      }
      for (let k = 0; k < count; k++) {
        cidrs.push(`10.${octet}.${cidrs.length}.0/24`);
        countries.push(country);
        cities.push(cityId);
      }
    }
    await admin.query(
      `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code, city_id)
       SELECT $1, $2, t.cidr::cidr, true, t.country, t.city::uuid
         FROM unnest($3::text[], $4::text[], $5::text[]) AS t(cidr, country, city)`,
      [user, record.id, cidrs, countries, cities],
    );
    return record;
  };
  await seed(owner, asBase, sparseLayout, 10);
  await seed(owner, asBase + 1, denseLayout, 20);
  await seed(other, asBase, sameLayout, 30);
  await seed(other, asBase + 1, singleLayout, 40);
  const ownerToken = await rows.full(owner);
  const otherToken = await rows.full(other);

  // The ruler's titles a layout draws, in address order or gathered by place.
  const titlesOf = (layout: Segment[]) =>
    layout.map(
      ([country, city, count]) => `${placeName(country, city)} · ${count}`,
    );
  const sparseAddress = titlesOf(sparseLayout);
  const denseAddress = titlesOf(denseLayout);
  const sparseLocation = [
    "Kwai Chung · 3",
    `${placeName("HK", null)} · 2`,
    "Ashburn · 3",
    "Frankfurt · 1",
  ];
  const denseLocation = [
    "Kwai Chung · 70",
    "Tsuen Wan · 30",
    "Ashburn · 60",
    `${placeName("US", null)} · 20`,
    "Frankfurt · 20",
  ];

  const server = spawn("node", [".next/standalone/server.js"], {
    env: {
      ...process.env,
      PG_DATABASE_URL: database,
      IDENTITY_ORIGIN: `https://localhost:${port}`,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
    },
    stdio: "ignore",
  });
  const load = createRequire(import.meta.url);
  const { chromium } = load(process.env.PLAYWRIGHT_MODULE ?? "playwright");
  const browser: Browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ["--no-sandbox"],
  });
  const errors: string[] = [];
  try {
    for (let i = 0; i < 60; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/api/health`).catch(
        () => null,
      );
      if (up?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const context = async (
      token: string,
      width: number,
      options: {
        order?: string;
        // When the order cookie expires, in seconds since the epoch; a
        // session cookie without it.
        expires?: number;
        reducedMotion?: "reduce";
        colorScheme?: "light" | "dark";
        // Page code that runs before the page's own (AC 3's counters).
        initScript?: string;
        // The origin the cookies are for: the local server, or the https
        // name repro 5 routes to it.
        at?: string;
      } = {},
    ) => {
      const made = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
        ...(options.reducedMotion
          ? { reducedMotion: options.reducedMotion }
          : {}),
        ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
      });
      // Every wait is bounded: a check that cannot pass fails in seconds.
      made.setDefaultTimeout(8000);
      if (options.initScript) await made.addInitScript(options.initScript);
      const url = options.at ?? origin;
      await made.addCookies([
        { name: "geofeed_pg_session", value: token, url },
        ...(options.order !== undefined
          ? [
              {
                name: cookieName,
                value: options.order,
                url,
                ...(options.expires !== undefined
                  ? { expires: options.expires }
                  : {}),
              },
            ]
          : []),
      ]);
      return made;
    };
    // The page is React's once the hydration's passive effects have run, the
    // last thing it does: the toggle and every strip then listen to the order
    // store on `window`. Before that a click sets the cookie but redraws
    // nothing until the effects catch up, and a read sees the server's order.
    const hydrated = async (page: Page) => {
      const session = await page.context().newCDPSession(page);
      try {
        for (let tries = 0; ; tries++) {
          const { result } = await session.send<{
            result: { objectId: string };
          }>("Runtime.evaluate", { expression: "window" });
          const { listeners } = await session.send<{
            listeners: { type: string }[];
          }>("DOMDebugger.getEventListeners", { objectId: result.objectId });
          await session.send("Runtime.releaseObject", {
            objectId: result.objectId,
          });
          if (listeners.some((item) => item.type === "ledger:strip-order"))
            return;
          assert.ok(tries < 400, "the strips never listened to the order");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } finally {
        await session.detach();
      }
    };
    // A page's errors are the walk's, except the console lines a step causes
    // on purpose (`ignore`).
    const open = async (
      made: Context,
      { url = `${origin}/app`, ignore }: { url?: string; ignore?: RegExp } = {},
    ) => {
      const page = await made.newPage();
      page.on("pageerror", (error: Error) => errors.push(String(error)));
      page.on("console", (message: { type(): string; text(): string }) => {
        if (message.type() === "error" && !ignore?.test(message.text()))
          errors.push(message.text());
      });
      await page.goto(url);
      await hydrated(page);
      return page;
    };
    const stripOf = (page: Page, asNumber: number) =>
      page.getByRole("group", {
        name: new RegExp(`^AS${asNumber} address space`),
      });
    const sparseOf = (page: Page) => stripOf(page, asBase);
    const denseOf = (page: Page) => stripOf(page, asBase + 1);
    const toggle = (page: Page) =>
      page.getByRole("radiogroup", { name: "Order the strips by" });
    const radio = (page: Page, name: "Address" | "Location") =>
      toggle(page).getByRole("radio", { name, exact: true });
    // What the strip draws: the ruler's titles, the gaps between segments,
    // and whether every ruler column sits exactly under its segment.
    const layout = (strip: Locator) =>
      strip.evaluate((group: HTMLElement) => {
        const row = group.querySelector(":scope > div.h-8")!;
        const ruler = group.querySelector(":scope > div.mt-2")!;
        const boxes = [...row.children]
          .filter((el) => el.tagName === "DIV")
          .map((el) => el.getBoundingClientRect());
        const ticks = [...ruler.children].map((el) => ({
          box: el.getBoundingClientRect(),
          title: el.getAttribute("title"),
        }));
        return {
          titles: ticks.map((tick) => tick.title),
          gaps: boxes
            .slice(1)
            .map(
              (box, i) => Math.round((box.left - boxes[i].right) * 100) / 100,
            ),
          aligned:
            boxes.length === ticks.length &&
            boxes.every(
              (box, i) =>
                Math.abs(box.left - ticks[i].box.left) < 0.01 &&
                Math.abs(box.width - ticks[i].box.width) < 0.01,
            ),
        };
      });
    const drawn = async (
      label: string,
      strip: Locator,
      titles: string[],
      gaps: number[],
    ) => {
      const shown = await layout(strip);
      check(
        `${label}: one tick per place in order`,
        JSON.stringify(shown.titles) === JSON.stringify(titles),
        shown.titles,
      );
      check(
        `${label}: gaps ${gaps.join("/")}px`,
        JSON.stringify(shown.gaps) === JSON.stringify(gaps),
        shown.gaps,
      );
      check(`${label}: the ruler is column-identical`, shown.aligned);
    };
    const threes = (titles: string[]) => titles.slice(1).map(() => 3);
    // The checked item, found by role, accessible name and checked state:
    // the name leaves the label's aria-hidden copy out, and `count()` never
    // waits.
    const checked = async (page: Page) => {
      const on = async (name: "Address" | "Location") =>
        (await toggle(page)
          .getByRole("radio", { name, exact: true, checked: true })
          .count()) === 1;
      return (await on("Location"))
        ? "location"
        : (await on("Address"))
          ? "address"
          : "none";
    };
    // The checked radio's label in a page's raw HTML, read the same way: in the
    // strips' own group (the sidebar's Theme is a radio group too; neither has
    // a div inside), the opening tag's own attributes say radio and checked, in
    // any order, and the aria-hidden copy that holds the 500-weight width is
    // left out.
    const checkedIn = (raw: string) => {
      const group =
        raw.match(
          /<div\b[^>]*\baria-label="Order the strips by"[^>]*>([\s\S]*?)<\/div>/,
        )?.[1] ?? "";
      return [...group.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
        .filter(
          ([, attributes]) =>
            /\brole="radio"/.test(attributes) &&
            /\baria-checked="true"/.test(attributes),
        )
        .map(([, , inner]) =>
          inner
            .replace(
              /<span\b[^>]*\baria-hidden="true"[^>]*>[\s\S]*?<\/span>/g,
              "",
            )
            .replace(/<[^>]*>/g, "")
            .trim(),
        );
    };
    const stored = async (made: Context) =>
      (await made.cookies()).find((cookie) => cookie.name === cookieName);
    // Seconds until a remembered Location expires, null without one, and
    // whether that is within five minutes of a target.
    const lifeLeft = async (made: Context) => {
      const cookie = await stored(made);
      return cookie?.value === "location"
        ? Math.round(cookie.expires - Date.now() / 1000)
        : null;
    };
    const near = (seconds: number | null, target: number) =>
      seconds !== null && Math.abs(seconds - target) < 300;
    const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
    // The pinned card's prefix, its line and its dense reading.
    const card = async (strip: Locator, cidr: string) => {
      await strip.locator(`p[title^="${cidr},"]`).waitFor();
      return {
        cidr: (
          await strip.locator("p.font-semibold").first().innerText()
        ).trim(),
        reading:
          (await strip.locator("p.tabular-nums").count()) > 0
            ? (await strip.locator("p.tabular-nums").first().innerText()).trim()
            : null,
      };
    };
    const showsCidr = (strip: Locator, cidr: string) =>
      until(
        async () => (await strip.locator(`p[title^="${cidr},"]`).count()) === 1,
      );
    const copyLine = (strip: Locator) =>
      strip.getByRole("button", { name: "Copy line" });
    const gone = (target: Locator) =>
      until(async () => (await target.count()) === 0);
    // Whether focus lands on `target`: the card hands it over in an effect
    // once its buttons are there, so it gets a moment.
    const focusLands = async (target: Locator) => {
      for (let tries = 0; tries < 40; tries++) {
        if (
          await target.evaluate(
            (element: HTMLElement) => element === document.activeElement,
          )
        )
          return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    const hasFocus = (target: Locator) =>
      target
        .evaluate((element: HTMLElement) => element === document.activeElement)
        .catch(() => false);
    // Where focus is, for a failed check's detail.
    const activeOf = (page: Page) =>
      page.evaluate(() => {
        const element = document.activeElement;
        if (!element) return "nothing";
        const role = element.getAttribute("role");
        const name = element.getAttribute("aria-label") ?? element.textContent;
        return `${element.tagName.toLowerCase()}${role ? `[role=${role}]` : ""} ${(name ?? "").slice(0, 48)}`;
      });
    // What the strip's live region last said.
    const spoken = (strip: Locator) =>
      strip
        .locator('p[aria-live="polite"]')
        .evaluate((element: HTMLElement) => element.textContent ?? "");
    const sparseBlock = (page: Page, index: number) =>
      sparseOf(page).locator(":scope > div.h-8 > div > span").nth(index);
    const shown = (page: Page) =>
      page.evaluate<Shown>(`(() => {${statePrelude}
        return state();
      })()`);
    // The one order a page shows, or what disagrees with what.
    const orderOf = (state: Shown) => {
      const strip = (
        asNumber: number,
        location: string[],
        address: string[],
      ) => {
        const titles = state.strips[`AS${asNumber}`];
        return titles === location.join(" | ")
          ? "location"
          : titles === address.join(" | ")
            ? "address"
            : `AS${asNumber} "${titles}"`;
      };
      const orders = [
        state.toggle === "Location"
          ? "location"
          : state.toggle === "Address"
            ? "address"
            : `toggle "${state.toggle}"`,
        strip(asBase, sparseLocation, sparseAddress),
        strip(asBase + 1, denseLocation, denseAddress),
      ];
      return orders.every((order) => order === orders[0])
        ? orders[0]
        : `mixed: ${orders.join(", ")}`;
    };
    const showsOrder = (page: Page, order: string) =>
      until(async () => orderOf(await shown(page)) === order);
    const flip = (page: Page) =>
      page.evaluate<void>(`(() => {${flipBody}
      })()`);
    // The same flip, recording what the page shows before it, after every DOM
    // change and at the first frame after it.
    const flipWatched = (page: Page) =>
      page.evaluate<{
        states: Shown[];
        frame: Shown;
      }>(`(async () => {${statePrelude}
        const states = [state()];
        const observer = new MutationObserver(() => states.push(state()));
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        ${flipBody}
        const frame = await new Promise((resolve) =>
          requestAnimationFrame(() => resolve(state())),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        observer.disconnect();
        states.push(state());
        return { states, frame };
      })()`);
    // The cookie deleted behind the page's back, as Safari does after 7 days.
    const dropCookie = (page: Page) =>
      page.evaluate(() => {
        document.cookie = "ledger-strip-order=; Path=/; Max-Age=0";
      });
    // A message on a fresh channel of the store's name, as another tab's.
    const post = (page: Page, order: string) =>
      page.evaluate(`(() => {
        const channel = new BroadcastChannel("ledger:strip-order");
        channel.postMessage(${JSON.stringify(order)});
        setTimeout(() => channel.close(), 1000);
      })()`);
    // Everything that re-renders the strips without choosing an order: hover
    // over three sparse blocks, a scrub across the dense strip, and the arrow
    // keys on both.
    const disturb = async (page: Page) => {
      for (const index of [0, 4, 7]) await sparseBlock(page, index).hover();
      const box = await denseOf(page).locator(":scope > div.h-8").boundingBox();
      if (box) {
        const y = box.y + box.height / 2;
        await page.mouse.move(box.x + 2, y);
        await page.mouse.move(box.x + box.width - 2, y, { steps: 12 });
      }
      await page.mouse.move(0, 0);
      await sparseOf(page).focus();
      for (const key of [
        "ArrowRight",
        "ArrowRight",
        "Shift+ArrowRight",
        "ArrowLeft",
        "End",
        "Home",
      ])
        await page.keyboard.press(key);
      await denseOf(page).focus();
      for (const key of ["Home", "ArrowRight", "Shift+ArrowRight", "ArrowLeft"])
        await page.keyboard.press(key);
    };
    // And pins: on each strip Enter, an arrow while pinned, then Esc.
    const pins = async (page: Page) => {
      for (const strip of [sparseOf(page), denseOf(page)]) {
        await strip.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        await settle(200);
        await strip.focus();
        await page.keyboard.press("ArrowRight");
        await settle(300);
        await page.keyboard.press("Escape");
      }
    };
    // The dense card's reads a page asks for, by the index each one sends.
    const readsOf = (page: Page) => {
      const reads: string[] = [];
      page.on("request", (request: { url(): string }) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/strip-prefix"))
          reads.push(url.searchParams.get("index") ?? "");
      });
      return reads;
    };
    // The toggle's computed colours, and the nearest opaque background under
    // its track.
    const paint = (page: Page) =>
      page.evaluate(() => {
        const group = document.querySelector(
          '[aria-label="Order the strips by"]',
        )!;
        const thumb = group.querySelector(':scope > span[aria-hidden="true"]')!;
        let base = "rgb(255, 255, 255)";
        for (let el = group.parentElement; el; el = el.parentElement) {
          const color = getComputedStyle(el).backgroundColor;
          const parts = color.match(/[\d.]+/g) ?? [];
          if (parts.length === 3 || Number(parts[3]) === 1) {
            base = color;
            break;
          }
        }
        return {
          track: getComputedStyle(group).backgroundColor,
          thumb: getComputedStyle(thumb).backgroundColor,
          base,
        };
      });
    /*
     * Repro 5's https origin: every request to https://strip.test goes to the
     * local server through Node's fetch, so the page has an https origin
     * without a certificate. Fetch hands the body back decoded, so the
     * encoding and length headers go; cookies go back one per line, which
     * Playwright splits into separate headers.
     */
    const forward = async (route: Route) => {
      const request = route.request();
      const headers = await request.allHeaders();
      for (const name of [
        "host",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "upgrade",
        "expect",
      ])
        delete headers[name];
      try {
        const answer = await fetch(
          request.url().replace(secureOrigin, origin),
          {
            method: request.method(),
            headers,
            body: request.postData() ?? undefined,
            redirect: "manual",
          },
        );
        const out: Record<string, string> = {};
        answer.headers.forEach((value, name) => {
          if (
            !["content-encoding", "content-length", "set-cookie"].includes(name)
          )
            out[name] = value;
        });
        const cookies = answer.headers.getSetCookie();
        if (cookies.length > 0) out["set-cookie"] = cookies.join("\n");
        await route.fulfill({
          status: answer.status,
          headers: out,
          body: Buffer.from(await answer.arrayBuffer()),
        });
      } catch {
        await route.abort().catch(() => undefined);
      }
    };

    await step("the Overview walk", async () => {
      // 1. The first visit: no cookie, Address checked, strips as before.
      const owned = await context(ownerToken, 1280);
      const page = await open(owned);
      check("the toggle is offered", (await toggle(page).count()) === 1);
      check(
        "Address is checked by default",
        (await checked(page)) === "address",
      );
      check(
        "Tab stops on the checked item only",
        (await radio(page, "Address").getAttribute("tabindex")) === "0" &&
          (await radio(page, "Location").getAttribute("tabindex")) === "-1",
      );
      check(
        "with no cookie, a view writes none",
        (await stored(owned)) === undefined,
      );
      await drawn(
        "address, sparse",
        sparseOf(page),
        sparseAddress,
        threes(sparseAddress),
      );
      await drawn(
        "address, dense",
        denseOf(page),
        denseAddress,
        threes(denseAddress),
      );

      // 2. Location by click. A second tab of the same browser holds a pinned
      // card; it has to follow, and its card has to close. It stays in the
      // background throughout (AC 2): nothing brings it forward or flips its
      // visibility, so only the message can move it.
      const tab = await open(owned);
      await sparseBlock(tab, 1).click();
      await copyLine(sparseOf(tab)).waitFor();
      // Counted from here on: a visibilitychange would let the tab re-read the
      // cookie, and then the message would prove nothing.
      await tab.evaluate(() => {
        const counted = window as unknown as { flips: number };
        counted.flips = 0;
        document.addEventListener("visibilitychange", () => {
          counted.flips += 1;
        });
      });
      await page.evaluate(() => {
        for (const el of document.querySelectorAll<HTMLElement>(
          '[role="group"] > div.h-8 > div',
        ))
          el.dataset.before = "1";
      });
      await radio(page, "Location").click();
      check("a click checks Location", (await checked(page)) === "location");
      check(
        "every segment is mounted anew, so each fades in as on the first load",
        await page.evaluate(
          () =>
            document.querySelectorAll('[role="group"] > div.h-8 > div').length >
              0 &&
            document.querySelectorAll(
              '[role="group"] > div.h-8 > div[data-before]',
            ).length === 0,
        ),
      );
      const set = await stored(owned);
      const expiresIn = (set?.expires ?? 0) - Date.now() / 1000;
      check(
        "the cookie says location for about a year, Path=/, Lax",
        set?.value === "location" &&
          set.path === "/" &&
          set.sameSite === "Lax" &&
          Math.abs(expiresIn - oneYear) < 300,
        {
          value: set?.value,
          path: set?.path,
          sameSite: set?.sameSite,
          expiresIn,
        },
      );
      check(
        "repro 5: on http the cookie is not Secure",
        set?.secure === false,
        {
          secure: set?.secure,
        },
      );
      await drawn(
        "location, sparse",
        sparseOf(page),
        sparseLocation,
        [3, 6, 6],
      );
      await drawn(
        "location, dense",
        denseOf(page),
        denseLocation,
        [3, 6, 3, 6],
      );
      check(
        "the other tab's pinned card closes",
        await gone(copyLine(sparseOf(tab))),
      );
      check("the other tab follows", (await checked(tab)) === "location");
      const background = await tab.evaluate(() => ({
        flips: (window as unknown as { flips: number }).flips,
        visibility: document.visibilityState,
      }));
      check(
        "AC 2: it followed on the message alone, with no visibilitychange",
        background.flips === 0,
        background,
      );
      await drawn("the other tab", sparseOf(tab), sparseLocation, [3, 6, 6]);

      // A sparse block names the prefix it draws: the third block of Kwai
      // Chung is the record's fifth prefix.
      await sparseBlock(page, 2).click();
      check(
        "the third Location block is 10.10.4.0/24",
        (await card(sparseOf(page), "10.10.4.0/24")).cidr === "10.10.4.0/24",
      );
      await page.keyboard.press("Escape");
      await copyLine(sparseOf(page)).waitFor({ state: "detached" });

      // 3. The dense card from the keyboard. Every read asks for the address
      // order index the drawn index maps to.
      const reads = readsOf(page);
      const dense = denseOf(page);
      await dense.focus();
      const probes: [string, string, string, string][] = [
        // key(s), the prefix the mapping names, its reading
        ["Home Enter", "10.20.30.0/24", "#1 of 70 in Kwai Chung", ""],
        [
          "Shift+ArrowRight",
          "10.20.90.0/24",
          "#1 of 30 in Tsuen Wan",
          "refocus",
        ],
        ["ArrowLeft", "10.20.149.0/24", "#70 of 70 in Kwai Chung", ""],
        [
          "Shift+ArrowRight Shift+ArrowRight",
          "10.20.0.0/24",
          "#1 of 60 in Ashburn",
          "",
        ],
        ["End", "10.20.89.0/24", "#20 of 20 in Frankfurt", ""],
      ];
      for (const [keys, cidr, reading, refocus] of probes) {
        // Enter hands focus to the card's first button; the arrows belong to
        // the strip again.
        if (refocus) await dense.focus();
        for (const key of keys.split(" ")) await page.keyboard.press(key);
        const shownCard = await card(dense, cidr);
        check(
          `dense, ${keys}: ${cidr}, "${reading}"`,
          shownCard.cidr === cidr && shownCard.reading === reading,
          shownCard,
        );
      }
      check(
        "the reads asked for address order indexes",
        JSON.stringify(reads) ===
          JSON.stringify(["30", "90", "149", "0", "89"]),
        reads,
      );
      await page.keyboard.press("Escape");
      await copyLine(dense).waitFor({ state: "detached" });

      // 4. A reload: the server's HTML is already in location order with
      // Location checked, and the hydrated page agrees.
      const html = await (await owned.request.get(`${origin}/app`)).text();
      check(
        'the raw HTML checks Location (aria-checked="true")',
        JSON.stringify(checkedIn(html)) === JSON.stringify(["Location"]),
        checkedIn(html),
      );
      const htmlTitles = (asNumber: number) => {
        const from = html.indexOf(`aria-label="AS${asNumber} address space`);
        const to = html.indexOf('aria-label="AS', from + 1);
        return [
          ...html
            .slice(from, to === -1 ? undefined : to)
            .matchAll(/title="([^"]*? · \d+)"/g),
        ].map((match) => match[1]);
      };
      check(
        "the raw HTML draws the sparse strip in location order",
        JSON.stringify(htmlTitles(asBase)) === JSON.stringify(sparseLocation),
        htmlTitles(asBase),
      );
      check(
        "the raw HTML draws the dense strip in location order",
        JSON.stringify(htmlTitles(asBase + 1)) ===
          JSON.stringify(denseLocation),
        htmlTitles(asBase + 1),
      );
      await page.reload();
      await hydrated(page);
      check(
        "after the reload Location is checked",
        (await checked(page)) === "location",
      );
      await drawn(
        "reloaded, sparse",
        sparseOf(page),
        sparseLocation,
        [3, 6, 6],
      );
      await drawn(
        "reloaded, dense",
        denseOf(page),
        denseLocation,
        [3, 6, 3, 6],
      );

      // 5. The keyboard: Tab lands on the checked item; an arrow checks and
      // focuses the other one, closes a pinned card (focus, outside the card,
      // stays on the toggle) and, on Address, deletes the cookie.
      const sparse = sparseOf(page);
      await sparse.focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      await card(sparse, "10.10.1.0/24");
      await page
        .getByRole("button", { name: `Sync AS${asBase} from the registry` })
        .focus();
      await page.keyboard.press("Shift+Tab");
      check(
        "Shift+Tab from the first row lands on the checked item",
        await hasFocus(radio(page, "Location")),
        await activeOf(page),
      );
      check("the card is still pinned", (await copyLine(sparse).count()) === 1);
      await page.keyboard.press("ArrowLeft");
      check("← checks Address", (await checked(page)) === "address");
      check(
        "← focuses Address",
        await hasFocus(radio(page, "Address")),
        await activeOf(page),
      );
      check("the switch closed the pinned card", await gone(copyLine(sparse)));
      check("Address deletes the cookie", (await stored(owned)) === undefined);
      await drawn(
        "back to address",
        sparse,
        sparseAddress,
        threes(sparseAddress),
      );
      await page.keyboard.press("ArrowRight");
      check(
        "→ checks and focuses Location",
        (await checked(page)) === "location" &&
          (await hasFocus(radio(page, "Location"))),
      );
      check("the cookie is back", (await stored(owned))?.value === "location");
      await page.keyboard.press("ArrowRight");
      check(
        "→ again comes round to Address",
        (await checked(page)) === "address" &&
          (await hasFocus(radio(page, "Address"))) &&
          (await stored(owned)) === undefined,
      );
      // Ticket 5, AC 10: ↓ and ↑ do what → and ← do.
      await page.keyboard.press("ArrowDown");
      check(
        "↓ checks and focuses Location, and writes the cookie",
        (await checked(page)) === "location" &&
          (await hasFocus(radio(page, "Location"))) &&
          (await stored(owned))?.value === "location",
      );
      await page.keyboard.press("ArrowUp");
      check(
        "↑ checks and focuses Address, and deletes the cookie",
        (await checked(page)) === "address" &&
          (await hasFocus(radio(page, "Address"))) &&
          (await stored(owned)) === undefined,
      );
      // The card pinned before the switches sat at index 0 and took focus.
      // The switches closed it; pinning index 0 again hands focus over again.
      await sparse.focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      await card(sparse, "10.10.0.0/24");
      check(
        "after a keyboard switch, Home then Enter focuses Copy line",
        await focusLands(copyLine(sparse)),
      );
      await owned.close();

      // 6. Bad cookies read as Address, on the server and after the hydration.
      for (const value of ["Location", "foo", ""]) {
        const bad = await context(ownerToken, 1280, { order: value });
        const raw = await (await bad.request.get(`${origin}/app`)).text();
        check(
          `the cookie "${value}" renders Address`,
          JSON.stringify(checkedIn(raw)) === JSON.stringify(["Address"]),
          checkedIn(raw),
        );
        if (value === "Location") {
          const badPage = await open(bad);
          check(
            'the cookie "Location" stays Address once hydrated',
            (await checked(badPage)) === "address",
          );
          await drawn(
            'the cookie "Location"',
            sparseOf(badPage),
            sparseAddress,
            threes(sparseAddress),
          );
        }
        await bad.close();
      }

      // 7. Each view renews a remembered Location for a year, with the toggle
      // or without it: WebKit keeps a cookie a script wrote 7 days at most.
      // Another owner whose strips draw the same in both orders gets no
      // toggle, whatever the cookie says.
      const renewing = await context(ownerToken, 1280, {
        order: "location",
        expires: inAnHour(),
      });
      const renewingLeft = await lifeLeft(renewing);
      await open(renewing);
      const renewedLeft = await lifeLeft(renewing);
      check(
        "with the toggle, an hour left becomes a year after one view",
        near(renewingLeft, 3600) && near(renewedLeft, oneYear),
        { before: renewingLeft, after: renewedLeft },
      );
      await renewing.close();
      const same = await context(otherToken, 1280, {
        order: "location",
        expires: inAnHour(),
      });
      const sameLeft = await lifeLeft(same);
      const samePage = await open(same);
      check(
        "no toggle for strips that draw the same",
        (await toggle(samePage).count()) === 0,
      );
      const sameRenewed = await lifeLeft(same);
      check(
        "without the toggle, an hour left becomes a year after one view",
        near(sameLeft, 3600) && near(sameRenewed, oneYear),
        { before: sameLeft, after: sameRenewed },
      );
      await drawn(
        "the other owner",
        stripOf(samePage, asBase),
        titlesOf(sameLayout),
        [3],
      );
      await same.close();

      // 8. A phone: the heading and the toggle share a line, the legend wraps
      // under from the left, nothing scrolls sideways.
      const phone = await context(ownerToken, 390, { order: "location" });
      const phonePage = await open(phone);
      const header = await phonePage.evaluate(() => {
        const h2 = [...document.querySelectorAll("h2")].find(
          (h) => h.textContent === "Address space",
        )!;
        const group = document.querySelector(
          '[aria-label="Order the strips by"]',
        )!;
        const legend = h2.parentElement!.querySelector(":scope > p")!;
        // Inline on purpose: a named helper here would reach the page wrapped
        // in the build's __name, which the page does not have.
        const [heading, toggle, legendBox, row] = [
          h2,
          group,
          legend,
          h2.parentElement!,
        ].map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
          };
        });
        return {
          heading,
          toggle,
          legend: legendBox,
          row,
          scroll:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        };
      });
      check(
        "390px: the heading and the toggle share a line, 12px apart",
        header.toggle.top < header.heading.bottom &&
          header.heading.top < header.toggle.bottom &&
          Math.abs(header.toggle.left - header.heading.right - 12) < 0.5,
        header,
      );
      check(
        "390px: the legend wraps under them, from the left",
        header.legend.top >=
          Math.max(header.heading.bottom, header.toggle.bottom) &&
          Math.abs(header.legend.left - header.row.left) < 0.5,
        header,
      );
      check(
        "390px: nothing scrolls sideways",
        header.scroll <= 0,
        header.scroll,
      );
      await drawn(
        "390px, sparse",
        sparseOf(phonePage),
        sparseLocation,
        [3, 6, 6],
      );
      await phone.close();

      // At 1280px the legend shares the line, at its right end.
      const wide = await context(ownerToken, 1280);
      const widePage = await open(wide);
      const wideHeader = await widePage.evaluate(() => {
        const h2 = [...document.querySelectorAll("h2")].find(
          (h) => h.textContent === "Address space",
        )!;
        const group = document
          .querySelector('[aria-label="Order the strips by"]')!
          .getBoundingClientRect();
        const legend = h2
          .parentElement!.querySelector(":scope > p")!
          .getBoundingClientRect();
        const row = h2.parentElement!.getBoundingClientRect();
        const heading = h2.getBoundingClientRect();
        return {
          gap: group.left - heading.right,
          sameLine: legend.top < group.bottom && group.top < legend.bottom,
          right: row.right - legend.right,
        };
      });
      check(
        "1280px: toggle 12px from the heading, legend on the line at the right",
        Math.abs(wideHeader.gap - 12) < 0.5 &&
          wideHeader.sameLine &&
          Math.abs(wideHeader.right) < 0.5,
        wideHeader,
      );

      // 9. The thumb slides in 120ms, and each segment fades in again.
      const motion = await widePage.evaluate(async () => {
        const group = document.querySelector(
          '[aria-label="Order the strips by"]',
        )!;
        const thumb = group.querySelector(":scope > span")!;
        const target = [
          ...group.querySelectorAll<HTMLElement>('[role="radio"]'),
        ].find((item) => item.getAttribute("aria-checked") === "false")!;
        target.click();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const segments = [
          ...document.querySelectorAll('[role="group"] > div.h-8 > div'),
        ];
        return {
          thumb: thumb
            .getAnimations()
            .map((animation) =>
              animation instanceof CSSTransition
                ? `${animation.transitionProperty} ${animation.effect?.getTiming().duration}`
                : "other",
            ),
          fading: segments.every((segment) =>
            segment
              .getAnimations()
              .some(
                (animation) =>
                  animation instanceof CSSAnimation &&
                  animation.animationName === "ledger-fade",
              ),
          ),
        };
      });
      check(
        "the thumb slides by transform in 120ms",
        JSON.stringify(motion.thumb) === JSON.stringify(["transform 120"]),
        motion.thumb,
      );
      check("every segment fades in after the switch", motion.fading);
      await wide.close();

      // Under reduced motion the thumb is where it goes at once.
      const still = await context(ownerToken, 1280, {
        reducedMotion: "reduce",
      });
      const stillPage = await open(still);
      const instant = await stillPage.evaluate(async () => {
        const group = document.querySelector(
          '[aria-label="Order the strips by"]',
        )!;
        const thumb = group.querySelector(":scope > span")!;
        const target = [
          ...group.querySelectorAll<HTMLElement>('[role="radio"]'),
        ].find((item) => item.getAttribute("aria-checked") === "false")!;
        target.click();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const at = thumb.getBoundingClientRect();
        const to = target.getBoundingClientRect();
        return {
          running: thumb.getAnimations().length,
          offset: Math.abs(at.left - to.left),
        };
      });
      check(
        "reduced motion: the thumb moves at once",
        instant.running === 0 && instant.offset < 0.5,
        instant,
      );
      await still.close();
    });

    // Ticket 5. Each step opens pages of its own, so a step that fails leaves
    // the next one a clean start.

    // Repro 1: the cookie goes away behind the page's back. Hover, scrub, the
    // arrow keys and pins draw from the tab's memory and redraw nothing; back
    // in the foreground the toggle and both strips are Address in one frame,
    // never one by one.
    await step("repro 1", async () => {
      const made = await context(ownerToken, 1280, { order: "location" });
      try {
        const page = await open(made);
        const opened = orderOf(await shown(page));
        check(
          "repro 1: the page opens in Location",
          opened === "location",
          opened,
        );
        await dropCookie(page);
        await disturb(page);
        await pins(page);
        const after = orderOf(await shown(page));
        check(
          "repro 1: with the cookie gone, hover, scrub, the arrow keys and pins redraw nothing",
          after === "location",
          after,
        );
        const { states, frame } = await flipWatched(page);
        const seen = [...new Set(states.map(orderOf))];
        check(
          "repro 1: back in the foreground, the toggle and both strips are Address in one frame",
          orderOf(frame) === "address" &&
            orderOf(states[states.length - 1]) === "address" &&
            seen.every((order) => order === "location" || order === "address"),
          { frame: orderOf(frame), seen },
        );
      } finally {
        await made.close();
      }
    });

    // Repro 1's race, made on purpose: the message comes before the cookie.
    // A page whose cookie says address hears "location" and switches, its
    // cookie untouched; "address" switches it back.
    await step("message first", async () => {
      const made = await context(ownerToken, 1280);
      try {
        const page = await open(made);
        await post(page, "location");
        const switched = await showsOrder(page, "location");
        const cookie = await stored(made);
        check(
          "message first: the page takes the order the message carries, its cookie still address",
          switched && cookie === undefined,
          { shown: orderOf(await shown(page)), cookie: cookie?.value ?? null },
        );
        await post(page, "address");
        check(
          "message first: a message carrying address switches it back",
          await showsOrder(page, "address"),
          orderOf(await shown(page)),
        );
      } finally {
        await made.close();
      }
    });

    // AC 3: hover, scrub and the arrow keys never read the cookie; both strips
    // and the toggle share one channel, which never hears the page's own
    // message.
    await step("AC 3", async () => {
      const made = await context(ownerToken, 1280, {
        initScript: countingScript,
      });
      try {
        const page = await open(made);
        type Counts = { reads: number; opened: number; received: number };
        const counts = () =>
          page.evaluate<Counts>("({ ...window.__stripCounts })");
        await page.evaluate("window.__stripCounts.reads = 0");
        await disturb(page);
        const quiet = await counts();
        check(
          "AC 3: after hydration, hover, scrub and the arrow keys read the cookie 0 times",
          quiet.reads === 0,
          quiet,
        );
        check(
          "AC 3: two strips and the toggle open 1 channel",
          quiet.opened === 1,
          quiet,
        );
        await radio(page, "Location").click();
        await settle(300);
        const clicked = await counts();
        check(
          "AC 3: after a click, the clicking page's channels have received 0 messages",
          (await checked(page)) === "location" && clicked.received === 0,
          clicked,
        );
      } finally {
        await made.close();
      }
    });

    // AC 4: back in the foreground a remembered Location lives another year
    // and is the order in memory; with no cookie nothing is written and the
    // order in memory is Address.
    await step("AC 4", async () => {
      const made = await context(ownerToken, 1280);
      try {
        const page = await open(made);
        await made.addCookies([
          {
            name: cookieName,
            value: "location",
            url: origin,
            expires: inAnHour(),
          },
        ]);
        const before = await lifeLeft(made);
        await flip(page);
        const after = await lifeLeft(made);
        check(
          "AC 4: back in the foreground, an hour left becomes a year",
          near(before, 3600) && near(after, oneYear),
          { before, after },
        );
        check(
          "AC 4: and the page shows the remembered Location",
          await showsOrder(page, "location"),
          orderOf(await shown(page)),
        );
        await dropCookie(page);
        await flip(page);
        const left = await stored(made);
        check(
          "AC 4: without a cookie, a flip writes none",
          left === undefined,
          left ?? "none",
        );
        check(
          "AC 4: and the page shows Address",
          await showsOrder(page, "address"),
          orderOf(await shown(page)),
        );
      } finally {
        await made.close();
      }
    });

    // Repro 2: in dark mode the thumb stands up from its track at least as
    // much as in light mode (AC 5's floor, about 1.2:1), each track laid over
    // the nearest opaque background; light mode keeps its track and its white
    // thumb.
    await step("repro 2", async () => {
      const dark = await context(ownerToken, 1280, {
        order: "location",
        colorScheme: "dark",
      });
      const light = await context(ownerToken, 1280, { order: "location" });
      try {
        const lightPaint = await paint(await open(light));
        const lightRatio = contrast(
          rgba(lightPaint.thumb),
          over(rgba(lightPaint.track), rgba(lightPaint.base)),
        );
        const darkPaint = await paint(await open(dark));
        const track = over(rgba(darkPaint.track), rgba(darkPaint.base));
        const thumb = rgba(darkPaint.thumb);
        const ratio = contrast(thumb, track);
        check(
          "repro 2: in dark mode the thumb is lighter than its track, at least as much as in light mode",
          luminance(thumb) > luminance(track) && ratio >= lightRatio,
          {
            ...darkPaint,
            ratio: Math.round(ratio * 1000) / 1000,
            light: Math.round(lightRatio * 1000) / 1000,
          },
        );
        check(
          "repro 2: light mode keeps the rgba(0, 0, 0, 0.04) track and the white thumb",
          lightPaint.track === "rgba(0, 0, 0, 0.04)" &&
            lightPaint.thumb === "rgb(255, 255, 255)",
          lightPaint,
        );
      } finally {
        await dark.close();
        await light.close();
      }
    });

    // Repro 3 and AC 6: a redraw that closes a card holding focus hands focus
    // to the strip, as Esc does, and → walks on from the first prefix of the
    // new order: after another tab's switch, and after a foreground read that
    // changes the order.
    await step("repro 3", async () => {
      const made = await context(ownerToken, 1280);
      try {
        const page = await open(made);
        const other = await open(made);
        const strip = sparseOf(page);
        await strip.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        check(
          "repro 3: Home, then Enter focuses Copy line",
          await focusLands(copyLine(strip)),
        );
        await radio(other, "Location").click();
        check(
          "repro 3: the other tab's switch closes the card",
          await gone(copyLine(strip)),
        );
        check(
          "repro 3: focus is on the strip group",
          await hasFocus(strip),
          await activeOf(page),
        );
        await page.keyboard.press("ArrowRight");
        check(
          "repro 3: → announces the first prefix of the new order",
          await until(async () =>
            (await spoken(strip)).startsWith("10.10.1.0/24, Kwai Chung, HK"),
          ),
          await spoken(strip),
        );

        await strip.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        check(
          "repro 3: Home, then Enter focuses Copy line again",
          await focusLands(copyLine(strip)),
        );
        await dropCookie(page);
        await flip(page);
        check(
          "repro 3: a foreground read that changes the order closes the card",
          await gone(copyLine(strip)),
        );
        check(
          "repro 3: focus is on the strip group again",
          await hasFocus(strip),
          await activeOf(page),
        );
        await page.keyboard.press("ArrowRight");
        check(
          "repro 3: → announces the first prefix in address order",
          await until(async () =>
            (await spoken(strip)).startsWith("10.10.0.0/24, Ashburn, US"),
          ),
          await spoken(strip),
        );
      } finally {
        await made.close();
      }
    });

    // Repro 4 and AC 7: after a failed dense read, pinning the same prefix
    // again (Home on the first, End on the last) reads it again, once, and
    // shows it; a read still in flight is never asked for twice.
    await step("repro 4", async () => {
      const made = await context(ownerToken, 1280);
      const ignore = /Failed to load resource: net::ERR_FAILED/;
      const reading = /\/strip-prefix\?/;
      try {
        const page = await open(made, { ignore });
        const reads = readsOf(page);
        const dense = denseOf(page);
        const fails = () =>
          until(
            async () =>
              (await dense
                .getByText(genericMessage, { exact: true })
                .count()) === 1,
          );
        await page.route(reading, (route) => route.abort());
        await dense.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        check(
          `repro 4: a failed read of the first prefix shows "${genericMessage}"`,
          await fails(),
        );
        await page.unroute(reading);
        let before = reads.length;
        await page.keyboard.press("Home");
        const first = await showsCidr(dense, "10.20.0.0/24");
        await settle(300);
        check(
          "repro 4: Home then reads it again, once, and the card shows 10.20.0.0/24",
          first && reads.length === before + 1,
          { shown: first, reads: reads.slice(before) },
        );

        await page.route(reading, (route) => route.abort());
        await page.keyboard.press("End");
        check(
          `repro 4: a failed read of the last prefix shows "${genericMessage}"`,
          await fails(),
        );
        await page.unroute(reading);
        before = reads.length;
        await page.keyboard.press("End");
        const last = await showsCidr(dense, "10.20.199.0/24");
        await settle(300);
        check(
          "repro 4: End then reads it again, once, and the card shows 10.20.199.0/24",
          last && reads.length === before + 1,
          { shown: last, reads: reads.slice(before) },
        );

        // A read held in flight, and Home again meanwhile: still one read.
        const fresh = await open(made, { ignore });
        const freshReads = readsOf(fresh);
        const freshDense = denseOf(fresh);
        const held: Route[] = [];
        await fresh.route(reading, (route) => {
          held.push(route);
        });
        await freshDense.focus();
        await fresh.keyboard.press("Home");
        await fresh.keyboard.press("Enter");
        await until(async () => held.length === 1);
        await fresh.keyboard.press("Home");
        await settle(500);
        const inFlight = freshReads.length;
        for (const route of held) await route.continue();
        const answered = await showsCidr(freshDense, "10.20.0.0/24");
        await settle(300);
        check(
          "AC 7: Home again while the read is in flight asks for nothing more",
          inFlight === 1 && answered && freshReads.length === 1,
          { inFlight, answered, reads: freshReads },
        );
        await fresh.unroute(reading);

        // The same re-pin, but the held read fails before the re-pin's 180ms
        // debounce runs out: the failure lets the re-pin go too, so nothing
        // more is read and the card keeps the failure line. A try counts only
        // when the abort landed inside 150ms of the key.
        let raced: {
          tries: number;
          elapsed: number;
          failed: boolean;
          reads: string[];
        } | null = null;
        for (let tries = 1; tries <= 3 && raced === null; tries++) {
          const racing = await open(made, { ignore });
          const racingReads = readsOf(racing);
          const racingDense = denseOf(racing);
          const pending: Route[] = [];
          await racing.route(reading, (route) => {
            pending.push(route);
          });
          await racingDense.focus();
          await racing.keyboard.press("Home");
          await racing.keyboard.press("Enter");
          await until(async () => pending.length === 1);
          const started = Date.now();
          await racing.keyboard.press("Home");
          await pending[0].abort();
          const elapsed = Date.now() - started;
          await settle(500);
          const failed =
            (await racingDense
              .getByText(genericMessage, { exact: true })
              .count()) === 1;
          if (elapsed < 150)
            raced = { tries, elapsed, failed, reads: [...racingReads] };
          await racing.unroute(reading);
        }
        check(
          "AC 7: a read that fails inside the re-pin's debounce is not read again",
          raced !== null && raced.failed && raced.reads.length === 1,
          raced ?? "no abort landed inside 150ms of the key",
        );
      } finally {
        await made.close();
      }
    });

    // Repro 5: on https the cookie is Secure, whoever writes it: the choice, a
    // view's renewal or the foreground's. Address still deletes it.
    await step("repro 5", async () => {
      const made = await context(ownerToken, 1280, { at: secureOrigin });
      try {
        await made.route(`${secureOrigin}/**`, forward);
        const page = await open(made, { url: `${secureOrigin}/app` });
        await radio(page, "Location").click();
        const chosen = await stored(made);
        check(
          "repro 5: on https, Location stores a Secure cookie",
          chosen?.value === "location" && chosen.secure === true,
          chosen ?? "none",
        );
        const hourOut = {
          name: cookieName,
          value: "location",
          url: secureOrigin,
          expires: inAnHour(),
        };
        await made.addCookies([hourOut]);
        await page.reload();
        await hydrated(page);
        const viewed = await stored(made);
        check(
          "repro 5: a view's renewal keeps it Secure, a year out",
          viewed?.secure === true && near(await lifeLeft(made), oneYear),
          viewed ?? "none",
        );
        await made.addCookies([{ ...hourOut, expires: inAnHour() }]);
        await flip(page);
        const renewed = await stored(made);
        check(
          "repro 5: the foreground renewal keeps it Secure, a year out",
          renewed?.secure === true && near(await lifeLeft(made), oneYear),
          renewed ?? "none",
        );
        await radio(page, "Address").click();
        const deleted = await stored(made);
        check(
          "repro 5: Address still deletes it on https",
          deleted === undefined,
          deleted ?? "none",
        );
      } finally {
        await made.close();
      }
    });

    // AC 10: a dense prefix read in Location, put away with Esc and pinned
    // again, shows the same prefix and asks for no second read.
    await step("dense re-pin", async () => {
      const made = await context(ownerToken, 1280, { order: "location" });
      try {
        const page = await open(made);
        const reads = readsOf(page);
        const dense = denseOf(page);
        await dense.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        const first = await card(dense, "10.20.30.0/24");
        await page.keyboard.press("Escape");
        const closed = await gone(copyLine(dense));
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        const again = await card(dense, "10.20.30.0/24");
        check(
          "Location, dense: Home, Enter, Esc, Home, Enter shows 10.20.30.0/24 again with no new read",
          closed &&
            first.cidr === "10.20.30.0/24" &&
            again.cidr === "10.20.30.0/24" &&
            JSON.stringify(reads) === JSON.stringify(["30"]),
          { closed, first, again, reads },
        );
      } finally {
        await made.close();
      }
    });

    check("no page or console errors", errors.length === 0, errors);
  } finally {
    await browser.close();
    server.kill();
    admin.release();
    await pool.end();
  }
  if (failed.length > 0) {
    console.log(`# ${failed.length} NOT OK`);
    process.exitCode = 1;
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
