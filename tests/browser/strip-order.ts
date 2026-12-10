// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/strip-order.ts
// DESIGN.md · Strip order, on the production server. An owner with a sparse and
// a dense record, each across three countries or regions with places split
// over several islands: the strips open in address order with Address checked;
// a click on Location sets the cookie (a year, Path=/, Lax), regroups every
// strip (one segment and one tick per place, 6px between countries or regions
// and 3px elsewhere, the ruler column-identical) with each segment mounted
// anew, and another tab of the same browser follows, its pinned card closing;
// a sparse block and the dense card from the keyboard (Home, Enter, Shift+→,
// ←, End) name the prefixes the mapping names, the reads ask for address order
// indexes, and "#k of N in Place" counts inside the place; the raw HTML of a
// reload is already in location order with Location checked, and the hydrated
// page agrees; Tab lands on the checked item, the arrows check and focus the
// other one, close a pinned card and delete the cookie on Address, and the
// strip then hands focus to Copy line again; bad cookies read as Address; a
// view writes no cookie without one and renews a remembered Location for a
// year, with the toggle or without it; an owner whose strips draw the same in
// both orders gets no toggle; at 390px the heading and the toggle share a
// line, the legend wraps under and nothing scrolls sideways; the thumb slides
// in 120ms, at once under reduced motion. The database's public schema must be
// migrated; the rows the walk needs are added with fresh accounts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34581;
const origin = `http://localhost:${port}`;
const cookieName = "ledger-strip-order";
const oneYear = 31_536_000;

const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(
    `${ok ? "ok" : "NOT OK"} - ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
  );
  assert.ok(ok, label);
};

// The minimal surface of Playwright this walk uses; the module is loaded at
// run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Locator = {
  locator(selector: string, options?: object): Locator;
  getByRole(role: string, options?: object): Locator;
  getByText(text: string | RegExp, options?: object): Locator;
  first(): Locator;
  nth(index: number): Locator;
  count(): Promise<number>;
  click(): Promise<void>;
  focus(): Promise<void>;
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
};
type Session = {
  send<T>(method: string, params?: object): Promise<T>;
  detach(): Promise<void>;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  cookies(): Promise<Cookie[]>;
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<Session>;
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
  evaluate<T>(fn: () => T): Promise<T>;
  on(event: string, handler: (value: never) => void): void;
};
type Browser = {
  newContext(options: object): Promise<Context>;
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
      } = {},
    ) => {
      const made = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
        ...(options.reducedMotion
          ? { reducedMotion: options.reducedMotion }
          : {}),
      });
      await made.addCookies([
        { name: "geofeed_pg_session", value: token, url: origin },
        ...(options.order !== undefined
          ? [
              {
                name: cookieName,
                value: options.order,
                url: origin,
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
    const open = async (made: Context) => {
      const page = await made.newPage();
      page.on("pageerror", (error: Error) => errors.push(String(error)));
      page.on("console", (message: { type(): string; text(): string }) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.goto(`${origin}/app`);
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
    const checked = async (page: Page) =>
      (await radio(page, "Location").getAttribute("aria-checked")) === "true"
        ? "location"
        : (await radio(page, "Address").getAttribute("aria-checked")) === "true"
          ? "address"
          : "none";
    // The checked item's label in a page's raw HTML (the label is drawn
    // twice: once at the 500 weight to hold the width, once to be read).
    const checkedIn = (raw: string) =>
      [...raw.matchAll(/<button[^>]*role="radio"[^>]*>([\s\S]*?)<\/button>/g)]
        .filter((match) => /aria-checked="true"/.test(match[0]))
        .map((match) => match[1].replace(/<[^>]*>/g, ""))
        .map((text) => text.slice(0, text.length / 2));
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
    const copyLine = (strip: Locator) =>
      strip.getByRole("button", { name: "Copy line" });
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
    const sparseBlock = (page: Page, index: number) =>
      sparseOf(page).locator(":scope > div.h-8 > div > span").nth(index);

    // 1. The first visit: no cookie, Address checked, strips as before.
    const owned = await context(ownerToken, 1280);
    const page = await open(owned);
    check("the toggle is offered", (await toggle(page).count()) === 1);
    check("Address is checked by default", (await checked(page)) === "address");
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
    // card; it has to follow, and its card has to close.
    const tab = await open(owned);
    await sparseBlock(tab, 1).click();
    await copyLine(sparseOf(tab)).waitFor();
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
    await drawn("location, sparse", sparseOf(page), sparseLocation, [3, 6, 6]);
    await drawn("location, dense", denseOf(page), denseLocation, [3, 6, 3, 6]);
    await copyLine(sparseOf(tab)).waitFor({ state: "detached", timeout: 2000 });
    check("the other tab follows", (await checked(tab)) === "location");
    await drawn("the other tab", sparseOf(tab), sparseLocation, [3, 6, 6]);

    // A sparse block names the prefix it draws: the third block of Kwai Chung
    // is the record's fifth prefix.
    await sparseBlock(page, 2).click();
    check(
      "the third Location block is 10.10.4.0/24",
      (await card(sparseOf(page), "10.10.4.0/24")).cidr === "10.10.4.0/24",
    );
    await page.keyboard.press("Escape");
    await copyLine(sparseOf(page)).waitFor({ state: "detached" });

    // 3. The dense card from the keyboard. Every read asks for the address
    // order index the drawn index maps to.
    const reads: string[] = [];
    page.on("request", (request: { url(): string }) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/strip-prefix"))
        reads.push(url.searchParams.get("index") ?? "");
    });
    const dense = denseOf(page);
    await dense.focus();
    const probes: [string, string, string, string][] = [
      // key(s), the prefix the mapping names, its reading
      ["Home Enter", "10.20.30.0/24", "#1 of 70 in Kwai Chung", ""],
      ["Shift+ArrowRight", "10.20.90.0/24", "#1 of 30 in Tsuen Wan", "refocus"],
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
      const shown = await card(dense, cidr);
      check(
        `dense, ${keys}: ${cidr}, "${reading}"`,
        shown.cidr === cidr && shown.reading === reading,
        shown,
      );
    }
    check(
      "the reads asked for address order indexes",
      JSON.stringify(reads) === JSON.stringify(["30", "90", "149", "0", "89"]),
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
      JSON.stringify(htmlTitles(asBase + 1)) === JSON.stringify(denseLocation),
      htmlTitles(asBase + 1),
    );
    await page.reload();
    await hydrated(page);
    check(
      "after the reload Location is checked",
      (await checked(page)) === "location",
    );
    await drawn("reloaded, sparse", sparseOf(page), sparseLocation, [3, 6, 6]);
    await drawn("reloaded, dense", denseOf(page), denseLocation, [3, 6, 3, 6]);

    // 5. The keyboard: Tab lands on the checked item; an arrow checks and
    // focuses the other one, closes a pinned card and, on Address, deletes
    // the cookie.
    const sparse = sparseOf(page);
    await sparse.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await card(sparse, "10.10.1.0/24");
    await page
      .getByRole("button", { name: `Sync AS${asBase} from the registry` })
      .focus();
    await page.keyboard.press("Shift+Tab");
    const focused = () =>
      page.evaluate(() =>
        document.activeElement?.getAttribute("role") === "radio"
          ? (document.activeElement.textContent ?? "")
          : `not a radio: ${document.activeElement?.tagName}`,
      );
    check(
      "Shift+Tab from the first row lands on the checked item",
      (await focused()) === "LocationLocation",
      await focused(),
    );
    check("the card is still pinned", (await copyLine(sparse).count()) === 1);
    await page.keyboard.press("ArrowLeft");
    check("← checks Address", (await checked(page)) === "address");
    check("← focuses Address", (await focused()) === "AddressAddress");
    await copyLine(sparse).waitFor({ state: "detached", timeout: 2000 });
    check("the switch closed the pinned card", true);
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
        (await focused()) === "LocationLocation",
    );
    check("the cookie is back", (await stored(owned))?.value === "location");
    await page.keyboard.press("ArrowRight");
    check(
      "→ again comes round to Address",
      (await checked(page)) === "address" &&
        (await focused()) === "AddressAddress" &&
        (await stored(owned)) === undefined,
    );
    // The card pinned before the switches sat at index 0 and took focus. The
    // switches closed it; pinning index 0 again hands focus over again.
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
    // Another owner whose strips draw the same in both orders gets no toggle,
    // whatever the cookie says.
    const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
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
      const group = document.querySelector('[role="radiogroup"]')!;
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
    check("390px: nothing scrolls sideways", header.scroll <= 0, header.scroll);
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
        .querySelector('[role="radiogroup"]')!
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
      const group = document.querySelector('[role="radiogroup"]')!;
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
    const still = await context(ownerToken, 1280, { reducedMotion: "reduce" });
    const stillPage = await open(still);
    const instant = await stillPage.evaluate(async () => {
      const group = document.querySelector('[role="radiogroup"]')!;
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

    check("no page or console errors", errors.length === 0, errors);
  } finally {
    await browser.close();
    server.kill();
    admin.release();
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
