// Run after `npm run build`, with PG_TEST_DATABASE_URL naming a geofeed_test_*
// database whose role may create databases, PLAYWRIGHT_MODULE pointing at
// Playwright, and SHARED_BROWSER one of chromium (default, with
// CHROMIUM_EXECUTABLE), firefox or webkit:
//   SHARED_BROWSER=webkit npx tsx tests/browser/focus-kept.ts
// SHARED_PORT takes another port, ONLY=<regex> some of the scenes. With WALK_SOFT=1
// a failed check prints NOT OK and the walk goes on, then exits non-zero at the end.
// Every wait is bounded.
// The keyboard keeps its place through every wait (ticket 18; DESIGN.md · Focus while
// waiting), on the production server over loopback HTTPS, with a registry and a worker
// of its own.
// Every button that waits for the server, and every field that sends its form with
// Enter, is pressed by key and looked at while the request is kept waiting: the focus
// and its ring are on it at full strength, it says it cannot be used, and a second
// press or a letter does nothing. Then the answer comes, refused, lost or done, and
// the same control can be used again. A button that goes once it has done its work, or
// comes to do another thing, hands the focus to the one DESIGN.md names, without
// scrolling, and the very next Enter there publishes, restores, clears and deletes
// nothing. Enter held down through the answer counts once. A focus that has moved on
// meanwhile is not called back, and what cannot be used is no stop for Tab. By pointer
// and by finger all is as it was, the phone's field given up included, but that
// Publish stays grey until the page has the new data.
// A refused publish says so in the page's own words, on the Overview and on My ASNs,
// and a full disk has a sentence of its own.
// The walk makes a database of its own and drops it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer as createRegistry,
  type RequestListener,
} from "node:http";
import { createServer, type Server } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
assert.match(engine, /^(chromium|firefox|webkit)$/);
const port = Number(process.env.SHARED_PORT) || 34721;
const origin = `https://localhost:${port}`;

const soft = process.env.WALK_SOFT === "1";
const failed: string[] = [];

// A sync also asks RIPEstat about each network it has a location for, and that
// address is no setting: here nobody else announces any of them.
const fetched = globalThis.fetch;
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : input).hostname ===
  "stat.ripe.net"
    ? Promise.resolve(Response.json({ data: {} }))
    : fetched(input, init);

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
// Polls `probe` until it holds or `ms` run out; never throws. A busy machine can
// stand still for some seconds; a build where much fails is not waited for so long.
const until = async (
  probe: () => Promise<boolean>,
  ms = soft ? 10_000 : 30_000,
) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await settle(20);
  }
};

// The minimal surface of Playwright (1.64) this walk uses; the module is
// loaded at run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Locator = {
  first(): Locator;
  last(): Locator;
  locator(selector: string): Locator;
  filter(options: object): Locator;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  innerText(): Promise<string>;
  click(options?: object): Promise<void>;
  tap(): Promise<void>;
  count(): Promise<number>;
  fill(value: string): Promise<void>;
  focus(): Promise<void>;
  inputValue(): Promise<string>;
  isEnabled(): Promise<boolean>;
  waitFor(options?: { state?: string }): Promise<void>;
};
type Route = {
  request(): { method(): string };
  fallback(): Promise<void>;
  continue(): Promise<void>;
  abort(): Promise<void>;
  fulfill(answer: object): Promise<void>;
};
type Page = {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  keyboard: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  // A string is evaluated as it stands: page code that needs named helpers
  // goes in as a string, because a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string): Promise<T>;
  route(
    url: (url: URL) => boolean,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  unroute(
    url: (url: URL) => boolean,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  on(event: string, handler: (value: never) => void): void;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  newPage(): Promise<Page>;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  version(): string;
  close(): Promise<void>;
};

/** What has the focus, in the words a reader knows it by, and how it looks. */
type Place = {
  on: string;
  /** It is the very element that was pressed. */
  same: boolean;
  ring: boolean;
  /** Its opacity, with all that is around it. */
  strength: number;
  /** Its words or its ground have another colour than when it was pressed. */
  pales: boolean;
  /** It says that it cannot be used just now. */
  waits: boolean;
  /** How far the page has moved since the press. */
  moved: number;
};
const paint = `((at) => getComputedStyle(at).color + getComputedStyle(at).backgroundColor)`;
const look = `(() => {
  const words = (text) => (text ?? "").replace(/\\s+/g, " ").trim();
  const at = document.activeElement;
  // A page that gets shorter than it was scrolled is moved up by the browser itself.
  const end = document.documentElement.scrollHeight - innerHeight;
  const moved = Math.round(scrollY - Math.min(window.stood ?? 0, end));
  if (!at || at === document.body) return { on: "nothing", same: false, ring: false, strength: 0, pales: false, waits: false, moved };
  let strength = 1;
  for (let each = at; each; each = each.parentElement) strength *= +getComputedStyle(each).opacity;
  const names = (at.getAttribute("aria-labelledby") ?? "").split(/\\s+/).filter(Boolean);
  const kind = { A: "link", BUTTON: "button", INPUT: "field" }[at.nodeName] ?? at.nodeName.toLowerCase();
  const name = words(names.map((id) => document.getElementById(id)?.textContent).join(" "))
    || at.getAttribute("aria-label") || words(at.labels?.[0]?.innerText) || words(at.innerText);
  const row = at.matches("tbody *") ? words(at.closest("tr").cells[0].innerText) : "";
  return {
    on: kind + " " + name + (row && !name.includes(row) ? " of " + row : ""),
    same: at === window.pressed, ring: at.matches(":focus-visible"), strength: Math.round(strength * 100) / 100,
    pales: at === window.pressed && ${paint}(at) !== window.painted, waits: at.getAttribute("aria-disabled") === "true", moved,
  };
})()`;
const ready = `(() => {
  const all = [...document.querySelectorAll("main button, form button")];
  return all.length > 0 && all.every((each) => Object.keys(each).some((key) => key.startsWith("__reactProps")));
})()`;
const stands = (page: Page) => page.evaluate<Place>(look);
/** Waits until what has the focus has its final colours: they change over a moment. */
const painted = (page: Page) =>
  until(() =>
    page.evaluate<boolean>(
      "!document.activeElement.getAnimations({ subtree: true }).some((each) => each instanceof CSSTransition)",
    ),
  );
/** From here on `same`, `pales` and `moved` are about what has the focus now. */
const mark = async (page: Page) => {
  // WebKit scrolls to what has the focus some time later.
  let last: number | undefined;
  await until(async () => {
    const before = last;
    last = await page.evaluate<number>("scrollY");
    if (last !== before) await settle(60);
    return last === before;
  }, 2000);
  await painted(page);
  await page.evaluate(
    `window.pressed = document.activeElement; window.painted = ${paint}(window.pressed); window.stood = scrollY; undefined`,
  );
};

type Answer = "real" | "none" | { status: number; body: unknown };
const refused: Answer = { status: 503, body: {} };
const done = (data: unknown): Answer => ({
  status: 200,
  body: { code: 0, data },
});
/**
 * How a publish is refused, and what both pages say of it: only a full disk
 * has words of its own, and the server's are never shown.
 */
const refusals: [how: string, answer: Answer, words: string][] = [
  ["refused", refused, "The publish request was not accepted. Try again."],
  [
    "refused for a full disk",
    {
      status: 503,
      body: { code: "storage_low", message: "Not for the page." },
    },
    "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator.",
  ],
  [
    "failed",
    { status: 500, body: {} },
    "The publish request was not accepted. Try again.",
  ],
];

/** A sync's question that can be answered for a second and a half. */
const runsOut = () =>
  done({
    sync: {
      candidate: {
        id: randomUUID(),
        affected: 2,
        recordRevision: 1,
        inputDigest: "0",
        expiresAt: new Date(Date.now() + 1500).toISOString(),
      },
    },
  });

/** One tab, with a browser of its own and what it has sent. */
type Tab = {
  page: Page;
  /** Every request that is more than a question, as "POST /path". */
  sent: string[];
  check(label: string, ok: boolean, detail?: unknown): void;
};

const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: true }).first();

/** Requests like this wait until they are answered, all of them in one way. */
const hold = async (tab: Tab, method: string, path: RegExp) => {
  let open!: (answer: Answer) => void;
  const answered = new Promise<Answer>((resolve) => (open = resolve));
  const answering: Promise<void>[] = [];
  const matches = (url: URL) => path.test(url.pathname);
  const give = async (route: Route) => {
    const answer = await answered;
    if (answer === "real") await route.continue();
    else if (answer === "none") await route.abort();
    else
      await route.fulfill({
        status: answer.status,
        contentType: "application/json",
        body: JSON.stringify(answer.body),
      });
  };
  const handler = (route: Route) => {
    if (route.request().method() !== method) return route.fallback();
    // The page may have gone meanwhile, its request with it.
    answering.push(give(route).catch(() => {}));
  };
  await tab.page.route(matches, handler);
  return {
    count: () => answering.length,
    came: () => until(async () => answering.length > 0),
    answer: async (answer: Answer) => {
      open(answer);
      // A request still on its way would go to the server once nobody waits for it.
      await Promise.all(answering);
      await tab.page.unroute(matches, handler);
    },
  };
};

/** Gives it the focus once it can be used: a card asks the server first. */
const focus = async (tab: Tab, one: Locator) => {
  await until(() => one.isEnabled());
  await one.focus();
  await mark(tab.page);
};
/**
 * Presses it by key and looks at it while its request waits. The second press is
 * one too many, and so is a letter typed into a field. Only the Overview's Publish
 * turns `grey` meanwhile, the ring as strong as ever.
 */
const press = async (
  tab: Tab,
  what: string,
  one: Locator,
  method: string,
  path: RegExp,
  { key = "Enter", field = false, grey = false } = {},
) => {
  const { page } = tab;
  const request = await hold(tab, method, path);
  await focus(tab, one);
  const typed = field ? await one.inputValue() : "";
  await page.keyboard.press(key);
  const came = await request.came();
  await until(async () => (await stands(page)).waits);
  await page.keyboard.press(key);
  if (field) await page.keyboard.type("9");
  await settle(60);
  await painted(page);
  const during = await stands(page);
  const kept = !field || (await one.inputValue()) === typed;
  tab.check(
    `${what}: while it waits, the focus and its ring are on it, and it takes no ${field ? "typing and no second Enter" : "second press"}`,
    came &&
      during.same &&
      during.ring &&
      during.strength === 1 &&
      during.pales === grey &&
      during.waits &&
      kept &&
      request.count() === 1,
    { requests: request.count(), kept, ...during },
  );
  return request;
};
/** The same control has the focus still and can be used again. */
const works = async (tab: Tab, what: string) => {
  let place = await stands(tab.page);
  await until(async () => {
    place = await stands(tab.page);
    return place.same && !place.waits;
  });
  tab.check(
    `${what}: the focus is on it still, and it can be used again`,
    place.same && place.ring && !place.waits,
    place,
  );
};
/** The line under it says this, and nothing else. */
const says = async (tab: Tab, what: string, line: Locator, words: string) => {
  let said = "";
  await until(async () => {
    said = (await line.innerText()).trim();
    return said === words;
  });
  tab.check(`${what}: the page says “${words}”`, said === words, said);
};
/** Opens a dialog by key and waits until it has the focus and stands there. */
const opens = async (tab: Tab, one: Locator) => {
  await one.focus();
  await tab.page.keyboard.press("Enter");
  await until(() =>
    tab.page.evaluate<boolean>(
      '!!document.activeElement.closest("[role=dialog]")',
    ),
  );
  await until(async () => (await stands(tab.page)).strength === 1);
  return tab.page.getByRole("dialog");
};
/** The focus has come to the control that DESIGN.md names, and nothing scrolled. */
const lands = async (
  tab: Tab,
  what: string,
  on: string,
  { waits = false, moves = false } = {},
) => {
  let place = await stands(tab.page);
  await until(async () => {
    place = await stands(tab.page);
    return place.on === on && place.waits === waits;
  });
  tab.check(
    `${what}: the focus goes to “${on}”${waits ? ", busy itself" : ""}, and the page does not scroll`,
    place.on === on &&
      place.ring &&
      place.waits === waits &&
      (moves || place.moved === 0),
    place,
  );
};
/** The very next Enter does nothing that is hard to take back. */
const harmless = async (tab: Tab, what: string) => {
  tab.sent.length = 0;
  await tab.page.keyboard.press("Enter");
  await settle(150);
  tab.check(
    `${what}: the very next Enter there publishes, restores, clears and deletes nothing`,
    tab.sent.every((each) => /^POST .*\/prefix-sync$/.test(each)),
    tab.sent,
  );
};
/** Enter goes down on it and stays down until well after its work is done. */
const heldDown = async (
  tab: Tab,
  what: string,
  one: Locator,
  method: string,
  path: RegExp,
  over: () => Promise<boolean>,
) => {
  const { page, sent } = tab;
  const request = await hold(tab, method, path);
  await focus(tab, one);
  await page.evaluate(
    `if (window.clicks === undefined) addEventListener("click", () => window.clicks++, true);
    window.clicks = 0; undefined`,
  );
  sent.length = 0;
  const goOn = async (times: number) => {
    for (let k = 0; k < times; k++) {
      await page.keyboard.down("Enter");
      await settle(30);
    }
  };
  await goOn(4);
  const came = await request.came();
  await request.answer("real");
  const finished = await until(async () => {
    await page.keyboard.down("Enter");
    return over();
  });
  await goOn(6);
  await page.keyboard.up("Enter");
  await settle(150);
  const clicks = await page.evaluate<number>("window.clicks");
  tab.check(
    `${what}, Enter held down through it: one press, one request, and nothing else is pressed`,
    came && finished && sent.length === 1 && clicks === 1,
    { finished, clicks, sent },
  );
};

async function main() {
  const owned = `geofeed_test_focus_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.pathname = `/${owned}`;
  const root = new Pool({ connectionString: database });
  const dir = mkdtempSync(join(tmpdir(), "focus-kept-"));
  const feeds = join(dir, "feeds");
  mkdirSync(feeds);
  const load = createRequire(import.meta.url);
  let db: Pool | undefined;
  let browser: Browser | undefined;
  let server: Server | undefined;
  let next:
    | {
        prepare(): Promise<void>;
        getRequestHandler(): RequestListener;
        close(): Promise<void>;
      }
    | undefined;
  const errors: string[] = [];
  let working = true;
  let worker: Promise<void> | undefined;

  // Nobody announces anything: every sync asks whether to deactivate.
  const registry = createRegistry((request, response) => {
    const { searchParams } = new URL(request.url ?? "", origin);
    const now = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        status: "ok",
        status_code: 200,
        data_call_status: "supported",
        data: {
          resource: (searchParams.get("resource") ?? "").slice(2),
          query_starttime: now,
          query_endtime: now,
          latest_time: now,
          earliest_time: now,
          prefixes: [],
        },
      }),
    );
  });
  try {
    await root.query(`CREATE DATABASE "${owned}"`);
    const pool = new Pool({ connectionString: url.toString() });
    // `end()` does not wait until its connections are closed, and the database is
    // dropped right after it: one that is still closing is told so.
    pool.on("error", () => {});
    db = pool;
    const migrating = await pool.connect();
    await migrateConnection(migrating).finally(() => migrating.release());

    /* ---- people and what they have ---- */

    const store = new PostgresIdentityStore(pool);
    const rows = catalogRows(pool, store);
    const jobs = new PostgresFeedJobs(store);
    const publishing = {
      queue: new PostgresFeedQueue(pool),
      source: new PostgresFeedSource(pool),
      generator: new LegacyFeedGenerator(),
      lookup: {
        overview: async () => ({ relatedPrefixes: [], originAsn: null }),
      },
      files: new FileFeedStore(feeds),
    };
    /** Publishes what waits to be published, as the worker would. */
    const work = async () =>
      (await runOneFeedJob(publishing)).state === "succeeded";
    await pool.query(
      "INSERT INTO countries (code, name) VALUES ('HK', 'Hong Kong'), ('JP', 'Japan'), ('US', 'United States')",
    );
    /**
     * An account whose records have so many published versions and, one network
     * more, a draft; a record without any was never published.
     */
    const account = async (
      records: [asNumber: number, versions: number][] = [],
    ) => {
      const id = await rows.user();
      const token = await rows.full(id);
      const made: { id: string; cidrs: string[] }[] = [];
      for (const [n, [asNumber, versions]] of records.entries()) {
        const record = { id: (await rows.record(id, asNumber)).id, cidrs: [] };
        made.push(record);
        for (let version = 1; version <= versions + 1; version++) {
          await networks(record, `10.${n}`, 2);
          if (version > versions) break;
          await jobs.enqueue(token, record.id, randomBytes(16).toString("hex"));
          assert.ok(await work(), "a version could not be made");
        }
      }
      return { id, token, records: made };
    };
    const networks = async (
      record: { id: string; cidrs: string[] },
      within: string,
      count: number,
    ) => {
      const more = Array.from(
        { length: count },
        (_, k) => `${within}.${record.cidrs.length + k}.0/24`,
      );
      await pool.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at, country_code)
         SELECT user_id, id, cidr::cidr, true, now(), 'HK' FROM user_asns, unnest($2::text[]) AS cidr WHERE id = $1`,
        [record.id, more],
      );
      await pool.query(
        "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
        [record.id],
      );
      record.cidrs.push(...more);
    };
    const inRow = await account([
      [64510, 0],
      [64511, 0],
    ]);
    const onCard = await account([
      [64510, 3],
      [64511, 0],
    ]);
    const byPointer = await account([[64510, 1]]);
    const noticed = await account([
      [64510, 2],
      [64511, 2],
    ]);
    const lister = await account([[64510, 0]]);
    const places = await account();
    const listed = await account([[64510, 0]]);
    await networks(listed.records[0], "10.0", 50); // 52: two more than one page
    const versions = await account([[64510, 2]]);
    const person = await account();
    const inspected = await account([[64510, 0]]);
    const admin = await account();
    await pool.query("UPDATE users SET role = 'platform_admin' WHERE id = $1", [
      admin.id,
    ]);
    await pool.query("UPDATE users SET email = $2 WHERE id = $1", [
      inspected.id,
      "inspected@example.test",
    ]);
    // One page of accounts and two more.
    await pool.query(
      `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
       SELECT 'more-' || lpad(n::text, 2, '0') || '@example.test','test-only','argon2id','active',now(),'email'
         FROM generate_series(1, 52) AS n`,
    );
    for (const table of ["cities", "zipcodes"])
      await pool.query(
        table === "cities"
          ? "INSERT INTO cities (user_id,country_code,name) VALUES ($1,'HK','Tai Po')"
          : "INSERT INTO zipcodes (user_id,country_code,code) VALUES ($1,'HK','999077')",
        [places.id],
      );
    worker = (async () => {
      while (working) if (!(await work().catch(() => false))) await settle(50);
    })();

    /* ---- the site and the browser ---- */

    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"),
        "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"],
      { stdio: "ignore" },
    );
    await new Promise<void>((resolve) =>
      registry.listen(0, "127.0.0.1", resolve),
    );
    const key = randomBytes(32).toString("base64");
    Object.assign(process.env, {
      NODE_ENV: "production",
      PG_DATABASE_URL: url.toString(),
      IDENTITY_ORIGIN: origin,
      IDENTITY_PASSKEY_RP_ID: "localhost",
      IDENTITY_MFA_KEY_ID: "browser",
      IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
      IDENTITY_MAIL_KEY_ID: "browser",
      IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
      SESSION_SECRET: randomBytes(48).toString("base64"),
      DATA_DIR: join(dir, "data"),
      FEED_STORAGE_DIR: feeds,
      RIPE_ANNOUNCED_PREFIXES_URL: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
    });
    next = load("next")({
      dev: false,
      dir: process.cwd(),
      hostname: "localhost",
      port,
    }) as NonNullable<typeof next>;
    await next.prepare();
    server = createServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
      },
      next.getRequestHandler(),
    );
    const listening = server;
    // A port somebody else holds has to end in the clean-up below, not in a
    // database and a directory left behind.
    await new Promise<void>((resolve, reject) =>
      listening.once("error", reject).listen(port, "127.0.0.1", resolve),
    );
    browser = (await load(process.env.PLAYWRIGHT_MODULE ?? "playwright")[
      engine
    ].launch(
      engine === "chromium"
        ? {
            executablePath: process.env.CHROMIUM_EXECUTABLE,
            args: ["--no-sandbox"],
          }
        : {},
    )) as Browser;
    const launched = browser;
    console.log(`# ${engine} ${browser.version()}`);

    /* ---- the scenes, four at a time ---- */

    type Scene = {
      name: string;
      as?: { token: string };
      path: string;
      options?: object;
      run(tab: Tab): Promise<void>;
    };
    const play = async ({ name, as, path, options, run }: Scene) => {
      const said: string[] = [];
      const tab: Tab = {
        page: undefined as never,
        sent: [],
        check(label, ok, detail = "") {
          said.push(
            `${ok ? "ok" : "NOT OK"} - ${name} · ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
          );
          if (!ok) failed.push(label);
          if (!ok && !soft) throw new Error(label);
        },
      };
      const context = await launched.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
        timezoneId: "UTC",
        ...options,
      });
      context.setDefaultTimeout(60_000);
      try {
        if (as)
          await context.addCookies([
            { name: "geofeed_pg_session", value: as.token, url: origin },
          ]);
        const page = (tab.page = await context.newPage());
        page.on("pageerror", (error: Error) =>
          errors.push(`${name}: ${error.message}`),
        );
        page.on("console", (message: { type(): string; text(): string }) => {
          // The answers this walk makes up, and what a lost one is called.
          const own =
            /status of (401|404|503)|Failed to load resource|NetworkError|access control checks/;
          if (message.type() === "error" && !own.test(message.text()))
            errors.push(`${name}: ${message.text()}`);
        });
        page.on("request", (request: { method(): string; url(): string }) => {
          if (request.method() !== "GET")
            tab.sent.push(
              `${request.method()} ${new URL(request.url()).pathname}`,
            );
        });
        // Asked for its requests from the start: asked right before a press,
        // Chromium lets the one that follows slip through now and then.
        await page.route(
          () => true,
          (route) => route.fallback(),
        );
        await page.goto(origin + path);
        // A page takes what is pressed and typed some time after it shows.
        await until(() => page.evaluate<boolean>(ready));
        await run(tab);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const shown = await tab.page
          ?.evaluate<string>("document.body.innerText")
          .catch(() => "");
        said.push(`# ${name}, when it stopped: ${JSON.stringify(shown)}`);
        if (soft) {
          said.push(
            `NOT OK - ${name} · the scene ran to its end: ${message.split("\n")[0]}`,
          );
          failed.push(name);
        } else throw error;
      } finally {
        console.log(said.join("\n"));
        await context.close().catch(() => {});
      }
    };

    // WebKit moves a page up when the last button of it goes, the focus on it or
    // not, and did so before this ticket.
    const moves = engine === "webkit";
    const sync = "Sync AS64510 from the registry";
    const copy = "button Copy the public link";
    const scenes: Scene[] = [
      {
        name: "a row of the Overview",
        as: inRow,
        path: "/app",
        async run(tab) {
          const { page } = tab;
          const path = /\/prefix-sync$/;
          await button(page, "Publish v1").waitFor();
          let request = await press(
            tab,
            "Sync",
            button(page, sync),
            "POST",
            path,
          );
          await request.answer(refused);
          await works(tab, "Sync, refused");
          request = await press(tab, "Sync", button(page, sync), "POST", path, {
            key: "Space",
          });
          await request.answer("none");
          await works(tab, "Sync, no connection");
          request = await press(tab, "Sync", button(page, sync), "POST", path);
          await request.answer("real");
          await works(tab, "Sync, done");
          await button(page, "Cancel").waitFor();
          request = await press(
            tab,
            "Cancel",
            button(page, "Cancel"),
            "POST",
            /\/cancel$/,
            { key: "Space" },
          );
          await request.answer("real");
          await lands(tab, "Cancel, done", `button ${sync}`);
          await harmless(tab, "Cancel, done");
          // That one was a sync, so the question is back.
          await button(page, "Confirm").waitFor();
          request = await press(
            tab,
            "Confirm",
            button(page, "Confirm"),
            "POST",
            /\/confirm$/,
          );
          await request.answer("none");
          await works(tab, "Confirm, no connection");
          await heldDown(
            tab,
            "Confirm",
            button(page, "Confirm"),
            "POST",
            /\/confirm$/,
            async () => (await stands(page)).on === `button ${sync}`,
          );
          await lands(tab, "Confirm, done", `button ${sync}`);
          // One that runs out while the focus is on it: it cannot be confirmed any more.
          request = await press(tab, "Sync", button(page, sync), "POST", path);
          await request.answer(runsOut());
          await button(page, "Confirm").focus();
          await mark(page);
          await lands(tab, "Confirm, run out", `button ${sync}`);
        },
      },
      {
        name: "Tab while an Overview's row waits",
        as: inRow,
        path: "/app",
        async run(tab) {
          const { page } = tab;
          await button(page, "Publish v1").waitFor();
          const request = await press(
            tab,
            "Sync",
            button(page, "Sync AS64511 from the registry"),
            "POST",
            /\/prefix-sync$/,
          );
          const stops: Place[] = [];
          while (
            stops.length < 12 &&
            !/Next draft/.test(stops.at(-1)?.on ?? "")
          ) {
            await page.keyboard.press("Tab");
            stops.push(await stands(page));
          }
          const left = stops.at(-1);
          await request.answer(refused);
          await settle(300);
          const after = await stands(page);
          tab.check(
            "Tab goes on from the button that waits, past every other that cannot be used",
            stops.length > 1 &&
              stops.every(({ on, waits }) => on !== "nothing" && !waits),
            stops.map(({ on, waits }) => (waits ? `${on} (waits)` : on)),
          );
          tab.check(
            "a focus that has moved on is not called back",
            after.on === left?.on,
            after,
          );
        },
      },
      {
        name: "the Overview's card",
        as: onCard,
        path: "/app",
        async run(tab) {
          const { page } = tab;
          const list = /\/feed-versions$/;
          await button(page, "Restore v2").waitFor();
          const before = await page.evaluate<unknown>(
            `fetch("/api/manage/asns/${onCard.records[0].id}/feed-versions").then((answer) => answer.json())`,
          );
          let request = await press(
            tab,
            "Restore v2",
            button(page, "Restore v2"),
            "POST",
            /\/restore$/,
          );
          const late = await hold(tab, "GET", list);
          await request.answer(refused);
          await late.came();
          await works(tab, "Restore v2, refused");
          request = await press(
            tab,
            "Restore v2",
            button(page, "Restore v2"),
            "POST",
            /\/restore$/,
            { key: "Space" },
          );
          let after = await hold(tab, "GET", list);
          await request.answer("real");
          await after.came();
          // The list asked for after the refusal: it still offers v2.
          await late.answer({ status: 200, body: before });
          await settle(100);
          await works(tab, "Restore v2, done");
          tab.sent.length = 0;
          await page.keyboard.press("Enter");
          await settle(100);
          tab.check(
            "Restore v2, done: pressed again before it goes, it does nothing",
            tab.sent.length === 0,
            tab.sent,
          );
          await after.answer("real");
          await lands(tab, "Restore v2, done", copy);
          await harmless(tab, "Restore v2, done");

          const publish = button(page, /^Publish v\d+$/);
          for (const [how, answer, words] of refusals) {
            request = await press(
              tab,
              "Publish",
              publish,
              "POST",
              /\/feed-jobs$/,
              { grey: true },
            );
            await request.answer(answer);
            await works(tab, `Publish, ${how}`);
            const line = page.locator("#pending [role=status]");
            await says(tab, `Publish, ${how}`, line, words);
          }
          request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
            { grey: true },
          );
          after = await hold(tab, "GET", /^\/app$/);
          await request.answer("real");
          await after.came();
          tab.sent.length = 0;
          await page.keyboard.press("Enter");
          await settle(100);
          const place = await stands(page);
          tab.check(
            "Publish, done: until the page has the new data it keeps the focus, says it cannot be used, and does nothing",
            place.same && place.ring && place.waits && tab.sent.length === 0,
            { ...place, sent: tab.sent },
          );
          // Something else has changed by then: the next version of the same record.
          await networks(onCard.records[0], "10.0", 1);
          await after.answer("real");
          await lands(tab, "Publish, done, the next version waiting", copy);
          await harmless(tab, "Publish, done, the next version waiting");
          request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
            { grey: true },
          );
          await request.answer("real");
          // The other record's: it was never published and has no link yet.
          await lands(
            tab,
            "Publish, done, the next record without a public link",
            "section Pending publish",
          );
          await harmless(tab, "Publish, done, the next record");
          await heldDown(
            tab,
            "Publish v1",
            button(page, "Publish v1"),
            "POST",
            /\/feed-jobs$/,
            async () => (await stands(page)).on === copy,
          );
          await lands(tab, "Publish v1, done", copy);
        },
      },
      {
        name: "the notice on top",
        as: noticed,
        path: "/app",
        async run(tab) {
          const { page } = tab;
          const publish = button(page, /^Publish v\d+$/);
          await button(page, "Restore v1").waitFor();
          let request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
            { grey: true },
          );
          await request.answer("real");
          await lands(tab, "Publish, done", copy);
          const notice = page.locator("[data-toast], [class*=shadow-popover]");
          const restore = notice.getByRole("button", { name: "Restore v2" });
          await restore.waitFor();
          await mark(page);
          await restore.focus();
          await page.keyboard.press("Enter");
          await lands(tab, "Restore in the notice, done", copy);
          await harmless(tab, "Restore in the notice, done");
          await button(page, "Dismiss notification").focus();
          await page.keyboard.press("Enter");
          await lands(tab, "the notice closed", copy);
          // Closed from Publish, which goes before the notice does.
          request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
            { grey: true },
          );
          const after = await hold(tab, "GET", /^\/app$/);
          await request.answer("real");
          await after.came();
          await button(page, "Dismiss notification").focus();
          await after.answer("real");
          await until(() =>
            page.evaluate<boolean>("!window.pressed.isConnected"),
          );
          await page.keyboard.press("Enter");
          await lands(
            tab,
            "the notice closed, what had the focus before gone",
            "link Overview",
          );
        },
      },
      {
        name: "My ASNs",
        as: lister,
        path: "/manage/asns",
        async run(tab) {
          const { page } = tab;
          const field = page.locator("#asn");
          const add = /^\/api\/manage\/asns$/;
          const main = page.locator("main");
          await button(page, "Delete").waitFor();
          await field.fill("64600");
          let request = await press(
            tab,
            "Add ASN",
            button(page, "Add ASN"),
            "POST",
            add,
            { key: "Space" },
          );
          await request.answer(refused);
          await works(tab, "Add ASN, refused");
          request = await press(tab, "Enter in AS number", field, "POST", add, {
            field: true,
          });
          await request.answer(refused);
          await works(tab, "Enter in AS number, refused");
          await field.fill("64601");
          await heldDown(tab, "Enter in AS number", field, "POST", add, () =>
            field.inputValue().then((value) => value === ""),
          );
          await works(tab, "Enter in AS number, done");
          const said = await page.evaluate<string>(
            'document.querySelector("main [role=status]").innerText',
          );
          await page.keyboard.type("64602");
          tab.check(
            "Enter in AS number, done: its result stands and the next number can be typed",
            /64601/.test(said) && (await field.inputValue()) === "64602",
            { said, value: await field.inputValue() },
          );
          const publish = main.getByRole("button", { name: "Publish" }).last();
          for (const [how, answer, words] of refusals) {
            request = await press(
              tab,
              "Publish",
              publish,
              "POST",
              /\/feed-jobs$/,
            );
            await request.answer(answer);
            await works(tab, `Publish, ${how}`);
            const line = main.locator(".ledger-settle [role=status]").last();
            await says(tab, `Publish, ${how}`, line, words);
          }
          request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
          );
          await request.answer("real");
          await works(tab, "Publish, done");
          const dialog = await opens(
            tab,
            main.getByRole("button", { name: "Delete" }).last(),
          );
          request = await press(
            tab,
            "Delete record in its dialog",
            dialog.getByRole("button", { name: "Delete record" }),
            "POST",
            /\/asns\/[^/]+\/delete$/,
          );
          await request.answer(refused);
          await works(tab, "Delete record in its dialog, refused");
          // The row goes with the dialog, and the nearest is a link.
          await page.keyboard.press("Escape");
          // Opened again while it still closes, it would give the focus back to
          // the row it was first opened from.
          await dialog.waitFor({ state: "detached" });
          await heldDown(
            tab,
            "Delete record in its dialog",
            (
              await opens(
                tab,
                main.getByRole("button", { name: "Delete" }).first(),
              )
            ).getByRole("button", { name: "Delete record" }),
            "POST",
            /\/asns\/[^/]+\/delete$/,
            async () => (await stands(page)).on === "link AS64601",
          );
          await lands(tab, "Delete record in its dialog, done", "link AS64601");
        },
      },
      {
        name: "Locations",
        as: places,
        path: "/manage/locations",
        async run(tab) {
          const { page } = tab;
          for (const [form, id, first, next] of [
            ["city", "#city-name", "Sha Tin", "Yuen Long"],
            ["zip", "#zip-code", "999078", "999079"],
          ] as const) {
            const what = form === "city" ? "City name" : "Zipcode";
            const add = button(
              page,
              form === "city" ? "Add city" : "Add zipcode",
            );
            const path = form === "city" ? /\/cities$/ : /\/zipcodes$/;
            const field = page.locator(id);
            await button(page, /^Delete city Tai Po$/).waitFor();
            await page.locator(`#${form}-country`).focus();
            await page.keyboard.press("Space");
            await page.getByRole("option", { name: "Hong Kong" }).waitFor();
            await page.getByRole("option", { name: "Hong Kong" }).click();
            await field.fill(first);
            let request = await press(
              tab,
              form === "city" ? "Add city" : "Add zipcode",
              add,
              "POST",
              path,
            );
            await request.answer(refused);
            await works(
              tab,
              `${form === "city" ? "Add city" : "Add zipcode"}, refused`,
            );
            request = await press(
              tab,
              `Enter in ${what}`,
              field,
              "POST",
              path,
              {
                field: true,
              },
            );
            await request.answer("none");
            await works(tab, `Enter in ${what}, no connection`);
            request = await press(
              tab,
              `Enter in ${what}`,
              field,
              "POST",
              path,
              {
                field: true,
              },
            );
            await request.answer("real");
            await until(async () => (await field.inputValue()) === "");
            await works(tab, `Enter in ${what}, done`);
            await page.keyboard.type(next);
            tab.check(
              `Enter in ${what}, done: the next one can be typed`,
              (await field.inputValue()) === next,
            );
          }
          const dialog = await opens(
            tab,
            button(page, "Delete zipcode 999077"),
          );
          const request = await press(
            tab,
            "Delete zipcode in its dialog",
            dialog.getByRole("button", { name: "Delete zipcode" }),
            "POST",
            /\/zipcodes\/[^/]+\/delete$/,
          );
          await request.answer(refused);
          await works(tab, "Delete zipcode in its dialog, refused");
        },
      },
      {
        name: "a record's prefixes",
        as: listed,
        path: `/manage/asns/${listed.records[0].id}`,
        async run(tab) {
          const { page } = tab;
          const more = button(page, "Load more");
          const list = /\/prefixes$/;
          const cidr = "10.0.0.0/24";
          const edit = `button Edit location of ${cidr}`;
          const place = /\/location$/;
          await more.waitFor();
          let request = await press(tab, "Load more", more, "GET", list);
          await request.answer(refused);
          await works(tab, "Load more, refused");
          request = await press(tab, "Load more", more, "GET", list);
          await request.answer("real");
          await lands(
            tab,
            "Load more, the last page",
            "button Edit location of 10.0.50.0/24",
            { moves },
          );
          await harmless(tab, "Load more, the last page");

          const clear = button(page, `Clear location of ${cidr}`);
          request = await press(tab, "Clear", clear, "PUT", place);
          await request.answer(refused);
          await works(tab, "Clear, refused");
          request = await press(tab, "Clear", clear, "PUT", place);
          await request.answer("real");
          await lands(tab, "Clear, done", edit);
          await harmless(tab, "Clear, done");
          const save = button(page, "Save location");
          await save.waitFor();
          request = await press(tab, "Save location", save, "PUT", place);
          await request.answer("none");
          await works(tab, "Save location, no connection");
          request = await press(tab, "Save location", save, "PUT", place);
          await request.answer("real");
          await lands(tab, "Save location, done", edit);
          await page.keyboard.press("Enter");
          await button(page, "Cancel").focus();
          await mark(page);
          await page.keyboard.press("Space");
          await lands(tab, "Cancel in the editor", edit);
          await harmless(tab, "Cancel in the editor");
          await button(page, "Cancel").focus();
          await page.keyboard.press("Enter");

          const refresh = button(page, "Refresh from registry");
          const onRefresh = "button Refresh from registry";
          const path = /\/prefix-sync$/;
          request = await press(
            tab,
            "Refresh from registry",
            refresh,
            "POST",
            path,
          );
          await request.answer(refused);
          await works(tab, "Refresh from registry, refused");
          // Try again goes as soon as it is pressed, and Refresh does its work.
          request = await hold(tab, "POST", path);
          await button(page, "Try again").focus();
          await mark(page);
          await page.keyboard.press("Enter");
          await lands(tab, "Try again", "button Refreshing…", { waits: true });
          await request.came();
          await page.keyboard.press("Enter");
          await settle(100);
          tab.check(
            "Try again: the next Enter does nothing while Refresh is busy",
            request.count() === 1,
            { requests: request.count() },
          );
          await request.answer("real");
          await lands(tab, "Try again, done", onRefresh);
          const confirm = button(page, "Confirm deactivation");
          await confirm.waitFor();
          request = await press(
            tab,
            "Confirm deactivation",
            confirm,
            "POST",
            /\/confirm$/,
          );
          await request.answer("none");
          await works(tab, "Confirm deactivation, no connection");
          request = await press(
            tab,
            "Cancel",
            button(page, "Cancel"),
            "POST",
            /\/cancel$/,
          );
          await request.answer("real");
          await lands(tab, "Cancel, done", onRefresh);
          await harmless(tab, "Cancel, done");
          await confirm.waitFor();
          await heldDown(
            tab,
            "Confirm deactivation",
            confirm,
            "POST",
            /\/confirm$/,
            async () => {
              const { on, waits } = await stands(page);
              return on === onRefresh && !waits;
            },
          );
          await lands(tab, "Confirm deactivation, done", onRefresh);
          request = await press(
            tab,
            "Refresh from registry",
            refresh,
            "POST",
            path,
          );
          await request.answer(runsOut());
          await confirm.focus();
          await mark(page);
          await lands(tab, "Confirm deactivation, run out", onRefresh);
        },
      },
      {
        name: "a record's prefixes, nothing more to load",
        as: listed,
        path: `/manage/asns/${listed.records[0].id}`,
        async run(tab) {
          const { page } = tab;
          const more = button(page, "Load more");
          await more.waitFor();
          const request = await press(
            tab,
            "Load more",
            more,
            "GET",
            /\/prefixes$/,
          );
          await request.answer(done({ prefixes: [], nextAfter: null }));
          await lands(
            tab,
            "Load more, nothing came",
            "button Edit location of 10.0.49.0/24",
          );
        },
      },
      {
        name: "a record's versions",
        as: versions,
        path: `/manage/asns/${versions.records[0].id}/versions`,
        async run(tab) {
          const { page } = tab;
          const restore = page.locator("main table").getByRole("button", {
            name: "Restore",
          });
          let request = await press(
            tab,
            "Restore",
            restore.first(),
            "POST",
            /\/restore$/,
          );
          await request.answer(refused);
          await works(tab, "Restore, refused");
          request = await press(
            tab,
            "Restore",
            restore.first(),
            "POST",
            /\/restore$/,
          );
          await request.answer("real");
          await lands(tab, "Restore, done", "link Versions");
          await harmless(tab, "Restore, done");
          await heldDown(
            tab,
            "Restore",
            restore.first(),
            "POST",
            /\/restore$/,
            async () => (await stands(page)).on === "link Versions",
          );
        },
      },
      {
        name: "Users",
        as: admin,
        path: "/admin/users",
        async run(tab) {
          const { page } = tab;
          const find = async (words: string, first: string) => {
            await page.locator("#user-search").fill(words);
            await page.keyboard.press("Enter");
            await page
              .getByRole("cell", { name: first, exact: true })
              .waitFor();
          };
          const all = /^\/api\/admin\/users$/;
          await page.locator("main table").first().waitFor();
          await find("more-", "more-01@example.test");
          const more = button(page, "Load more");
          let request = await press(tab, "Load more", more, "GET", all);
          await request.answer(refused);
          await works(tab, "Load more, refused");
          request = await press(tab, "Load more", more, "GET", all);
          await request.answer("real");
          await lands(
            tab,
            "Load more, the last page",
            "button Inspect of more-51@example.test",
            { moves },
          );
          await harmless(tab, "Load more, the last page");
          await find("more-", "more-01@example.test");
          request = await press(tab, "Load more", more, "GET", all);
          await request.answer(done({ users: [], nextAfter: null }));
          await lands(
            tab,
            "Load more, nothing came",
            "button Inspect of more-50@example.test",
            { moves },
          );

          await find("inspected@", "inspected@example.test");
          await button(page, "Inspect").focus();
          await page.keyboard.press("Enter");
          const edit = "button Edit location of 10.0.0.0/24";
          const place = /\/location$/;
          const clear = button(page, "Clear location of 10.0.0.0/24");
          await clear.waitFor();
          request = await press(tab, "Clear", clear, "PUT", place);
          await request.answer("real");
          await lands(tab, "Clear, done", edit);
          await harmless(tab, "Clear, done");
          const save = button(page, "Save location");
          await save.waitFor();
          request = await press(tab, "Save location", save, "PUT", place);
          await request.answer(refused);
          await works(tab, "Save location, refused");
          request = await press(tab, "Save location", save, "PUT", place);
          await request.answer("real");
          await lands(tab, "Save location, done", edit);
          await page.keyboard.press("Enter");
          await button(page, "Cancel").focus();
          await mark(page);
          await page.keyboard.press("Enter");
          await lands(tab, "Cancel in the editor", edit);

          const dialog = await opens(tab, button(page, "Block"));
          const note = dialog.locator(
            'input:not([type="hidden"]):not([aria-hidden="true"]), textarea',
          );
          if ((await note.count()) > 0) await note.first().fill("looked at");
          request = await press(
            tab,
            "Block record in its dialog",
            dialog.getByRole("button", { name: "Block record" }),
            "POST",
            /\/block$/,
          );
          await request.answer(refused);
          await works(tab, "Block record in its dialog, refused");
        },
      },
      {
        name: "Settings",
        as: admin,
        path: "/admin/settings",
        async run(tab) {
          const { page } = tab;
          for (const [label, value] of [
            ["SMTP server", "smtp.example.test"],
            ["Username", "geofeed"],
            ["SMTP password", "not a real one"],
            ["From", "geofeed@example.test"],
          ])
            await page.getByLabel(label, { exact: true }).fill(value);
          const test = /\/settings\/email\/test$/;
          let request = await press(
            tab,
            "Send test email",
            button(page, "Send test email"),
            "POST",
            test,
          );
          await request.answer(refused);
          await works(tab, "Send test email, refused");
          request = await press(
            tab,
            "Enter in Send a test to",
            page.getByLabel("Send a test to", { exact: true }),
            "POST",
            test,
            { field: true },
          );
          await request.answer(refused);
          // The page's own destination.
          await lands(
            tab,
            "Enter in Send a test to, refused",
            "button Send test email",
          );
        },
      },
      {
        name: "the dictionary",
        as: admin,
        path: "/admin/dictionary",
        async run(tab) {
          const request = await press(
            tab,
            "Check for updates",
            button(tab.page, "Check for updates"),
            "POST",
            /\/dictionary\/check$/,
          );
          await request.answer(refused);
          await works(tab, "Check for updates, refused");
        },
      },
      {
        name: "the account",
        as: person,
        path: "/account",
        async run(tab) {
          const { page } = tab;
          await button(page, "Change password").focus();
          await page.keyboard.press("Enter");
          const form = page.locator("main form");
          await form
            .getByLabel("Current password", { exact: true })
            .fill("a long password");
          await form
            .getByLabel("New password", { exact: true })
            .fill("another long password");
          const request = await press(
            tab,
            "Change password",
            form.getByRole("button", { name: "Change password" }),
            "POST",
            /\/change-password$/,
          );
          await request.answer(refused);
          await lands(
            tab,
            "Change password, refused",
            "field Current password",
          );
        },
      },
      {
        name: "the shell",
        as: person,
        path: "/account",
        async run(tab) {
          const { page } = tab;
          const request = await press(
            tab,
            "Sign out",
            page.locator("aside").getByRole("button", { name: "Sign out" }),
            "POST",
            /\/logout$/,
          );
          await request.answer(refused);
        },
      },
      {
        name: "sign-in",
        path: "/identity/login",
        async run(tab) {
          const { page } = tab;
          const field = page.locator("#login-password");
          await page.locator("#login-email").fill("somebody@example.test");
          await field.fill("a long password");
          const wrong = { status: 401, body: {} };
          let request = await press(
            tab,
            "the arrow",
            page.locator('form button[type="submit"]'),
            "POST",
            /\/login$/,
          );
          await request.answer(wrong);
          await works(tab, "the arrow, refused");
          request = await press(
            tab,
            "Enter in the password",
            field,
            "POST",
            /\/login$/,
            { field: true },
          );
          await request.answer("none");
          await works(tab, "Enter in the password, no connection");
        },
      },
      {
        name: "by pointer",
        as: byPointer,
        path: "/app",
        async run(tab) {
          const { page } = tab;
          const publish = button(page, /^Publish/);
          await button(page, "Publish v2").waitFor();
          const state = () =>
            page.evaluate<string>(
              `[...document.querySelectorAll("#pending button")].filter((each) => /^Publish/.test(each.innerText)).map((each) => [each.matches(":disabled") ? "disabled" : "enabled", each.ariaDisabled, each === document.activeElement].join(" ")).join()`,
            );
          let request = await press(
            tab,
            "Publish",
            publish,
            "POST",
            /\/feed-jobs$/,
            { grey: true },
          );
          await publish.click({ force: true });
          await settle(60);
          const clicked = await stands(page);
          tab.check(
            "Publish, pressed by key and clicked while it waits: the focus and its ring stay on it",
            clicked.same &&
              clicked.ring &&
              clicked.waits &&
              request.count() === 1,
            { requests: request.count(), ...clicked },
          );
          await request.answer(refused);
          await works(tab, "Publish, refused");
          request = await hold(tab, "POST", /\/feed-jobs$/);
          // It has the ring already, and is given up all the same.
          await page.keyboard.press("Tab");
          await publish.focus();
          const { ring } = await stands(page);
          await publish.click();
          const came = await request.came();
          await until(async () => (await state()) === "disabled  false");
          const during = await state();
          await page.keyboard.press("Tab");
          const next = await stands(page);
          await request.answer(refused);
          await until(async () => (await state()) === "enabled  false");
          tab.check(
            "a clicked Publish is given up as ever while it waits, and Tab goes on after it",
            ring &&
              during === "disabled  false" &&
              next.on === copy &&
              (await stands(page)).on === copy,
            { ring, came, during, next: next.on, after: await state() },
          );
          request = await hold(tab, "POST", /\/feed-jobs$/);
          await publish.click();
          const after = await hold(tab, "GET", /^\/app$/);
          await request.answer("real");
          await after.came();
          await settle(100);
          const stale = await state();
          await after.answer("real");
          await publish.waitFor({ state: "detached" });
          tab.check(
            "a clicked Publish stays grey until the page has the new data, and nothing takes the focus",
            stale === "disabled  false" &&
              (await stands(page)).on === "nothing",
            { stale, on: (await stands(page)).on },
          );
        },
      },
      {
        name: "by finger",
        as: lister,
        path: "/manage/asns",
        options: { hasTouch: true, viewport: { width: 390, height: 844 } },
        async run(tab) {
          const { page } = tab;
          const field = page.locator("#asn");
          await button(page, "Delete").waitFor();
          await field.tap();
          await page.keyboard.type("64603");
          let request = await hold(tab, "POST", /^\/api\/manage\/asns$/);
          await page.keyboard.press("Enter");
          const came = await request.came();
          const state = () =>
            page.evaluate<boolean>(
              'document.querySelector("#asn").matches(":disabled") && document.activeElement !== document.querySelector("#asn")',
            );
          const gone = await until(state);
          await request.answer(refused);
          tab.check(
            "a sent form gives its field up, which closes the phone's keyboard",
            gone,
            { came, value: await field.inputValue(), ...(await stands(page)) },
          );
          const add = button(page, "Add ASN");
          await until(() => page.evaluate<boolean>(ready));
          request = await hold(tab, "POST", /^\/api\/manage\/asns$/);
          await add.tap();
          await request.came();
          const how = () =>
            page.evaluate<string>(
              `[...document.querySelectorAll("form button[type=submit]")].map((each) => [each.matches(":disabled") ? "disabled" : "enabled", getComputedStyle(each).opacity, each === document.activeElement].join(" ")).join()`,
            );
          await until(async () => (await how()) === "disabled 0.5 false");
          tab.check(
            "a tapped button pales and is given up as ever while it waits",
            (await how()) === "disabled 0.5 false",
            await how(),
          );
          await request.answer(refused);
        },
      },
    ];
    const chosen = scenes.filter(({ name }) =>
      new RegExp(process.env.ONLY ?? "").test(name),
    );
    // Each on an account of its own but for two that change nothing of it.
    const queue = [...chosen];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let one = queue.shift(); one; one = queue.shift()) await play(one);
      }),
    );
    const label = "no page or console errors";
    console.log(
      `${errors.length === 0 ? "ok" : "NOT OK"} - ${label} ${JSON.stringify(errors)}`,
    );
    if (errors.length > 0) failed.push(label);
  } finally {
    // The pages first: Next complains about a request that outlives it.
    await browser?.close().catch(() => undefined);
    working = false;
    await worker;
    await next?.close().catch(() => undefined);
    server?.closeAllConnections();
    server?.close();
    registry.close();
    await db?.end().catch(() => undefined);
    await root
      .query(`DROP DATABASE IF EXISTS "${owned}" WITH (FORCE)`)
      .catch(() => undefined);
    await root.end().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
  if (failed.length > 0) console.log(`# ${failed.length} NOT OK`);
  // The server's own pool and timers would keep the process alive.
  process.exit(failed.length > 0 ? 1 : 0);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
