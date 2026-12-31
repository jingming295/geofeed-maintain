// Run after `npm run build`, with PG_TEST_DATABASE_URL naming a geofeed_test_*
// database whose role may create databases, PLAYWRIGHT_MODULE pointing at
// Playwright, and SHARED_BROWSER one of chromium (default, with
// CHROMIUM_EXECUTABLE), firefox or webkit:
//   SHARED_BROWSER=webkit npx tsx tests/browser/overview-refresh.ts
// SHARED_PORT takes another port. With WALK_SOFT=1 a failed check prints NOT OK
// and the walk goes on, then exits non-zero at the end. Every wait is bounded.
// An open Overview changes in place (ticket 17; DESIGN.md · Page turn), on the
// production server over loopback HTTPS, with a registry of its own. The page
// waits a quarter of a second for its data and then goes ahead with "Loading
// overview…", so there are two ways it can come. Opened either way, with a sync's
// unanswered Confirm and Cancel, the older log entries opened and the page
// scrolled, everything that ends in a refresh is done for real and by key: Sync,
// Restore, Publish, Cancel, Confirm. The refresh comes in time or late, and the page
// is the same after all four: what the action said, the question that waits, the
// focus, the place on the page and the opened log, in the same elements; while a
// late one is on its way, all of that is there, undimmed, and answers. The arrows
// to the next draft, by pointer, and to the one before, by key: a late answer
// leaves the old card, dimmed once a quarter of a second has passed since the press
// and never sooner, reduced motion or not, and the arrow's focus ring as strong as
// it was; what a sync has said stays too. A first arrival, by address and by link,
// is whole in time and behind the loading line when late, also when the view was
// open before; a late one takes a click from the first frame it rises in, in the
// sidebar and in the body (ticket 18). A sync that only sees a published record's
// networks again leaves no draft: the sidebar keeps the version, the sentence is as
// it was, and the record's own page reports the counts and nothing more. When a
// network with a location is gone there is a draft, and that page says what to do;
// once the network is back there is none again (ticket 26). A read that fails says
// so, and the next good one brings the body back.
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
import { publishRequiredMessage } from "../../src/modules/catalog/messages";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
assert.match(engine, /^(chromium|firefox|webkit)$/);
const port = Number(process.env.SHARED_PORT) || 34681;
const origin = `https://localhost:${port}`;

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

// Whether an answer is in time is decided here and not by how busy the machine
// is: the server runs in this process, and the one timer of 250 ms
// (`WHOLE_PAGE_WAIT_MS` in the page) runs as long as the walk says.
type Timing = "quick" | "late";
const patient = 600_000;
const impatient = 0;
let patience = patient;
/** The page has gone ahead without its data since the last `answer`. */
let ahead = false;
const timer = globalThis.setTimeout;
globalThis.setTimeout = ((act: () => void, ms?: number, ...more: []) =>
  ms === 250
    ? timer(() => {
        ahead = true;
        act();
      }, patience)
    : timer(act, ms, ...more)) as typeof setTimeout;

// What is late is the operator log, which nothing but the page's body reads. It is
// read as always, and the server learns that its transaction is over only once
// `release` is called. A lock in the database would hold up more: the log would wait
// for it with the user's row locked, and the sidebar's read behind it for that row.
// The driver is the one the server loads, from the folder it is started in.
const { Client } = createRequire(join(process.cwd(), "package.json"))(
  "pg",
) as typeof import("pg");
const ask = Client.prototype.query;
const reading = new WeakSet<object>();
let gate: Promise<void> | undefined;
/** The log is being kept from the server. */
let kept = false;
let release = () => {};
const hold = () => {
  kept = false;
  gate = new Promise((resolve) => {
    release = () => {
      gate = undefined;
      resolve();
    };
  });
};
Client.prototype.query = function (this: object, ...asked: unknown[]) {
  const answer = Reflect.apply(ask, this, asked);
  const [text] = asked;
  if (typeof text !== "string") return answer;
  if (text.includes("FROM identity_audit_events e")) reading.add(this);
  if (text !== "COMMIT" || !reading.delete(this) || !gate) return answer;
  const open = gate;
  kept = true;
  return answer.then((result: unknown) => open.then(() => result));
} as typeof ask;

// A sync also asks RIPEstat about each network it has a location for, and that
// address is no setting: here nobody else announces any of them.
const fetched = globalThis.fetch;
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : input).hostname ===
  "stat.ripe.net"
    ? Promise.resolve(Response.json({ data: {} }))
    : fetched(input, init);

const settle = (ms: number) => new Promise((resolve) => timer(resolve, ms));
/** How long something may take on a busy machine; it costs nothing on another. */
const limit = 60_000;
// Polls `probe` until it holds or `ms` run out; never throws.
const until = async (probe: () => Promise<boolean>, ms = limit) => {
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
  click(): Promise<void>;
  dispatchEvent(type: string): Promise<void>;
  focus(): Promise<void>;
  waitFor(): Promise<void>;
};
type Route = { continue(): Promise<void> };
type Page = {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options?: object): Locator;
  getByText(text: string, options?: object): Locator;
  keyboard: { press(key: string): Promise<void> };
  mouse: { click(x: number, y: number): Promise<void> };
  addInitScript(script: string): Promise<void>;
  // A string is evaluated as it stands: page code that needs named helpers
  // goes in as a string, because a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string): Promise<T>;
  route(
    url: (url: URL) => boolean,
    handler: (route: Route) => unknown,
    options?: { times: number },
  ): Promise<void>;
  request: { get(url: string): Promise<{ text(): Promise<string> }> };
  on(event: string, handler: (value: never) => void): void;
  context(): { close(): Promise<void> };
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  newPage(): Promise<Page>;
  setDefaultTimeout(timeout: number): void;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  version(): string;
  close(): Promise<void>;
};

const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: true }).first();
/** Pressed by key, it keeps the focus, or hands it on once it goes. */
const enters = async (page: Page, name: string | RegExp) => {
  await button(page, name).focus();
  await page.keyboard.press("Enter");
};
/** The fold under the log's first entries, which the walk opens. */
const fold = (page: Page) => page.locator("details summary");
/** The pointer goes on to the next draft, the key back to the one before. */
const arrows = { pointer: "Next draft", key: "Previous draft" } as const;
type By = keyof typeof arrows;
const arrow = (page: Page, by: By) =>
  page.getByRole("link", { name: new RegExp(`^${arrows[by]}: AS\\d+$`) });
/** Every answer the page itself asks for after it was opened. */
const answers = (url: URL) =>
  url.pathname === "/app" && url.searchParams.has("_rsc");

// Put into a page once it is open. `kept` are elements that have to be the same
// ones at the end; `line` says whether "Loading overview…" was ever there;
// `strength` is the card's opacity, frame by frame, from the next press on.
const watch = `(() => {
  const at = (selector) => document.querySelector(selector);
  const card = () => at("#pending > div + div");
  window.kept = at("#pending") && {
    body: at("main section > div"), row: at("main button[aria-labelledby]"),
    strip: at("main [role=group]"), heading: at("#pending"), card: card(), log: at("details"),
  };
  window.line = false;
  new MutationObserver(() => {
    if (/Loading overview/.test(document.body.innerText)) window.line = true;
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
  // Transitions go by the clock of the frames, and a busy machine's frames are long.
  const now = () => document.timeline.currentTime;
  let pressed = null;
  window.strength = [];
  addEventListener("click", () => { pressed = now(); window.strength = []; }, true);
  const look = () => {
    if (pressed !== null && card()) window.strength.push([Math.round(now() - pressed), +getComputedStyle(card()).opacity]);
    requestAnimationFrame(look);
  };
  look();
})()`;
type Look = {
  /** What a reader has, wherever the answers were quick or late. */
  has: {
    focus: string;
    said: string[];
    asked: string[];
    card: string;
    log: boolean;
    scroll: number;
  };
  gone: string[];
  line: boolean;
  /** One of the arrows has not had its answer yet. */
  pending: boolean;
  /** A browser that translates the page (translated.cjs) is through with it. */
  worded: boolean;
  /** The card's opacity since the last press: [ms, opacity]. */
  strength: [number, number][];
  /** The opacity of what has the focus, with all that is around it. */
  focused: number;
};
const look = `(() => {
  const words = (text) => (text ?? "").replace(/\\s+/g, " ").trim();
  const at = document.activeElement;
  const nothing = !at || at === document.body;
  const named = at?.getAttribute("aria-labelledby");
  let focused = 1;
  for (let each = nothing ? null : at; each; each = each.parentElement) focused *= +getComputedStyle(each).opacity;
  return {
    has: {
      focus: nothing ? "nothing" : words(named ? document.getElementById(named)?.textContent : at.innerText),
      said: [...document.querySelectorAll("main section [role=status]")].map((each) => words(each.textContent)).filter(Boolean),
      asked: [...document.querySelectorAll("main button")].map((each) => words(each.innerText)).filter((name) => /^(Confirm|Cancel)$/.test(name)),
      card: words(document.querySelector("#pending p")?.textContent),
      log: document.querySelector("details")?.open ?? false,
      scroll: Math.round(scrollY),
    },
    gone: Object.keys(window.kept ?? {}).filter((name) => !window.kept[name]?.isConnected),
    line: window.line, pending: !!document.querySelector("[data-waiting]"),
    worded: window.__translation?.atRest !== false, strength: window.strength, focused,
  };
})()`;
const seen = (page: Page) => page.evaluate<Look>(look);
const same = (one: unknown, other: unknown) =>
  JSON.stringify(one) === JSON.stringify(other);
/** Nothing dims within the first quarter of a second: no quick answer shows. */
const waited = (strength: Look["strength"]) =>
  strength.every(([ms, each]) => ms >= 248 || each === 1); // clocks are rounded
/** The frames in which the card's strength changed. */
const changes = (strength: Look["strength"]) =>
  strength.filter(([, each], k) => each !== strength[k - 1]?.[1]);
/** A refresh never dims the card. */
const undimmed = ({ strength }: Look) =>
  strength.length > 0 && strength.every(([, each]) => each === 1);
/**
 * The same once nothing moves: WebKit scrolls to what has the focus later. When the
 * words of a translated page come in after that, its scroll anchoring may move the
 * page by itself; `worded` waits for them too.
 */
const rested = async (page: Page, worded = false) => {
  let last = await seen(page);
  await until(async () => {
    await settle(150);
    const before = last;
    last = await seen(page);
    return same(last.has, before.has) && (last.worded || !worded);
  }, 5000);
  return last;
};

async function main() {
  const owned = `geofeed_test_refresh_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.pathname = `/${owned}`;
  const root = new Pool({ connectionString: database });
  const dir = mkdtempSync(join(tmpdir(), "overview-refresh-"));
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

  // Who announces what, by AS number; the walk's third record gets nothing, until
  // the step about drafts.
  const announced = new Map<string, string[]>();
  const registry = createRegistry((request, response) => {
    const { searchParams } = new URL(request.url ?? "", origin);
    const asn = searchParams.get("resource") ?? "";
    const now = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19);
    const timelines = [{ starttime: now, endtime: now }];
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        status: "ok",
        status_code: 200,
        data_call_status: "supported",
        data: {
          resource: asn.slice(2),
          query_starttime: now,
          query_endtime: now,
          latest_time: now,
          earliest_time: now,
          prefixes: (announced.get(asn) ?? []).map((prefix) => ({
            prefix,
            timelines,
          })),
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
    type Owner = { token: string; records: string[]; networks: number };
    const network = async (owner: Owner, n: number, k: number) => {
      const cidr = `10.${90 + n}.${k}.0/24`;
      await pool.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at, country_code)
         SELECT user_id, id, $2::cidr, true, now(), $3 FROM user_asns WHERE id = $1`,
        [owner.records[n], cidr, ["HK", "JP", "US"][k % 3]],
      );
      owner.networks++;
      return cidr;
    };
    /**
     * Three records with three versions each, more than the log shows at once.
     * The first two have a draft; nobody announces the third's networks any more.
     */
    const account = async () => {
      const id = await rows.user();
      const owner: Owner = {
        token: await rows.full(id),
        records: [],
        networks: 0,
      };
      for (const [n, asNumber] of [64510, 64511, 64512].entries()) {
        const record = (await rows.record(id, asNumber)).id;
        owner.records.push(record);
        const cidrs: string[] = [];
        for (const version of [1, 2, 3, 4]) {
          for (let k = 0; k < (version === 4 ? 1 : 3); k++)
            if (version < 4 || n < 2)
              cidrs.push(await network(owner, n, cidrs.length));
          if (version === 4 && n === 2) break;
          await pool.query(
            "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
            [record],
          );
          if (version === 4) break;
          await jobs.enqueue(
            owner.token,
            record,
            randomBytes(16).toString("hex"),
          );
          assert.ok(await work(), "a version could not be made");
        }
        announced.set(`AS${asNumber}`, n === 2 ? [] : cidrs);
      }
      return owner;
    };

    /** The page has gone ahead without the data that is held back. */
    const held = () => until(async () => ahead && kept);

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

    /** A browser of its own for this account, with nothing opened yet. */
    const visit = async (owner: Owner, more: object = {}) => {
      const context = await launched.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 700 },
        locale: "en-US",
        timezoneId: "UTC",
        ...more,
      });
      context.setDefaultTimeout(limit);
      await context.addCookies([
        { name: "geofeed_pg_session", value: owner.token, url: origin },
      ]);
      const page = await context.newPage();
      page.on("pageerror", (error: Error) => errors.push(error.message));
      page.on(
        "console",
        (message: { type(): string; text(): string }) =>
          message.type() === "error" && errors.push(message.text()),
      );
      return page;
    };
    /** Opens the Overview by its address, in time or late, until it takes a click. */
    const enter = async (page: Page, timing: Timing) => {
      patience = timing === "late" ? impatient : patient;
      await page.goto(`${origin}/app`);
      patience = patient;
      // The card has asked for both of its buttons by then.
      await button(page, /^Restore v\d+$/).waitFor();
    };
    /** The Overview, opened in time or late, its older log entries unfolded. */
    const open = async (owner: Owner, opened: Timing, more?: object) => {
      const page = await visit(owner, more);
      await enter(page, opened);
      await fold(page).click();
      await page.evaluate("scrollTo(0, 60)");
      return page;
    };
    /** The next answer the page asks for comes in time or late. */
    const answer = async (
      page: Page,
      timing: Timing,
      first: () => Promise<unknown> = async () => {},
    ) => {
      patience = timing === "late" ? 250 : patient;
      ahead = false;
      await page.route(
        answers,
        async (route) => {
          await first();
          if (timing === "late") hold();
          await route.continue();
        },
        { times: 1 },
      );
    };
    // By then what the page went ahead with is there, and the card has dimmed.
    const wellPast = 600;
    /** The sentence at the top says so many networks now. */
    const says = (page: Page, networks: number) =>
      until(() =>
        page.evaluate<boolean>(
          `new RegExp("announce ${networks} prefixes").test(document.querySelector("main h1")?.innerText ?? "")`,
        ),
      );

    /* ---- everything that ends in a refresh, four times over ---- */

    const actions: {
      name: string;
      press(page: Page): Promise<unknown>;
      /** What has the focus until the refresh is over, if not the same as then. */
      meanwhile?: string;
      /** What has to be there once the refresh is over. */
      then: Partial<Look["has"]>;
      /** Networks that are not announced any more afterwards. */
      fewer?: number;
    }[] = [
      {
        name: "Sync",
        press: (page) => enters(page, "Sync AS64510 from the registry"),
        then: {
          focus: "Sync AS64510 from the registry",
          said: [
            "Synced AS64510 — no prefix changes.",
            "Registry reports 0 active prefixes. Confirm to deactivate 9 prefixes.",
          ],
          asked: ["Confirm", "Cancel"],
        },
      },
      {
        name: "Restore",
        press: (page) => enters(page, "Restore v2"),
        then: {
          focus: "Copy the public link",
          said: [
            "Synced AS64510 — no prefix changes.",
            "Registry reports 0 active prefixes. Confirm to deactivate 9 prefixes.",
            "The public link now serves v2. Your annotations are unchanged.",
          ],
          asked: ["Confirm", "Cancel"],
          card: "as64510.csv · v2 → v3",
        },
      },
      {
        name: "Publish",
        press: async (page) => {
          await enters(page, /^Publish v\d+$/);
          assert.ok(await until(work), "nothing was there to publish");
        },
        // It cannot be used until the page shows what it has done.
        meanwhile: "Publish v3",
        then: {
          focus: "Copy the public link",
          said: [
            "Synced AS64510 — no prefix changes.",
            "Registry reports 0 active prefixes. Confirm to deactivate 9 prefixes.",
          ],
          asked: ["Confirm", "Cancel"],
          card: "as64511.csv · v3 → v4",
        },
      },
      {
        name: "Cancel",
        press: (page) => enters(page, "Cancel"),
        then: {
          focus: "Sync AS64512 from the registry",
          said: [
            "Synced AS64510 — no prefix changes.",
            "Cancelled — 9 prefixes stay active.",
          ],
          asked: [],
        },
      },
      {
        name: "Confirm",
        press: async (page) => {
          await enters(page, "Sync AS64512 from the registry");
          await enters(page, "Confirm");
        },
        then: {
          focus: "Sync AS64512 from the registry",
          said: [
            "Synced AS64510 — no prefix changes.",
            "9 prefixes deactivated.",
          ],
          asked: [],
        },
        fewer: 9,
      },
    ];
    // What a quick refresh of a page that was there in time leaves behind: the
    // other three have to leave the same.
    const reference = new Map<string, Look["has"]>();
    for (const opened of ["quick", "late"] as const)
      for (const refreshed of ["quick", "late"] as const) {
        const way = `opened ${opened}, refreshed ${refreshed}`;
        await step(way, async () => {
          const owner = await account();
          const page = await open(owner, opened);
          await button(page, "Sync AS64512 from the registry").click();
          await button(page, "Confirm").waitFor();
          await page.evaluate(watch);
          for (const { name, press, meanwhile, then, fewer = 0 } of actions) {
            // Something new for the refresh to show.
            await network(owner, 1, owner.networks);
            owner.networks -= fewer;
            const before: Look[] = [];
            await answer(page, refreshed, async () => {
              const at = meanwhile ?? then.focus;
              await until(async () => (await seen(page)).has.focus === at);
              before.push(await rested(page, refreshed === "late"));
            });
            await press(page);
            if (refreshed === "late") {
              const waits = await held();
              await settle(wellPast);
              const during = await seen(page);
              check(
                `${way}: while ${name}'s refresh is on its way, everything stays`,
                waits &&
                  during.gone.length === 0 &&
                  !during.line &&
                  undimmed(during) &&
                  same(during.has, before[0]?.has),
                same(during.has, before[0]?.has)
                  ? {
                      gone: during.gone,
                      line: during.line,
                      strength: changes(during.strength),
                    }
                  : { before: before[0]?.has, during: during.has },
              );
              release();
            }
            const came = await says(page, owner.networks);
            const expected = { ...reference.get(name) };
            let after = await seen(page);
            await until(async () => {
              after = await seen(page);
              return same(after.has, reference.get(name) ?? after.has);
            }, 1500);
            if (!reference.has(name)) {
              await settle(300);
              after = await seen(page);
              reference.set(name, after.has);
              check(
                `${way}: ${name} leaves what it said, the question, the focus and the opened log`,
                after.has.log &&
                  after.has.scroll > 0 &&
                  Object.entries(then).every(([part, value]) =>
                    same(after.has[part as keyof Look["has"]], value),
                  ),
                after.has,
              );
            }
            check(
              `${way}: after ${name} the page is the same one, with the new numbers`,
              came &&
                after.gone.length === 0 &&
                !after.line &&
                undimmed(after) &&
                same(after.has, reference.get(name)),
              came && same(after.has, reference.get(name))
                ? {
                    gone: after.gone,
                    line: after.line,
                    strength: changes(after.strength),
                  }
                : { came, expected, after: after.has, gone: after.gone },
            );
          }
          await page.context().close();
        });
        release();
      }

    /* ---- the arrows to another draft ---- */

    const drafts = await account();
    const [first, second] = ["as64510.csv · v3 → v4", "as64511.csv · v3 → v4"];
    const synced = "Synced AS64510 — no prefix changes.";
    /** From the first draft to the second: there are two, so either arrow does. */
    const turn = async (page: Page, timing: Timing, by: By) => {
      // First something for the page to keep: a sync's result, its refresh over.
      let refreshed = false;
      page.on("requestfinished", (request: { url(): string }) => {
        refreshed ||= answers(new URL(request.url()));
      });
      await button(page, "Sync AS64510 from the registry").click();
      await page.getByText(synced, { exact: true }).waitFor();
      await until(async () => refreshed);
      await page.evaluate(watch);
      await answer(page, timing);
      await arrow(page, by).focus();
      if (by === "key") await page.keyboard.press("Enter");
      else await arrow(page, by).click();
      if (timing === "quick") return null;
      const waits = await held();
      await settle(wellPast);
      // A busy machine paints the last frames of the dimming late.
      await until(
        async () => (await seen(page)).strength.at(-1)?.[1] === 0.6,
        1500,
      );
      const during = await seen(page);
      release();
      return { waits, ...during };
    };
    /** The page once the second draft's card is there at full strength. */
    const arrives = async (page: Page) => {
      const came = await until(async () => {
        const { has, strength } = await seen(page);
        return has.card === second && strength.at(-1)?.[1] === 1;
      });
      await settle(200);
      return { came, ...(await seen(page)) };
    };
    const places = new Map<string, Look["has"]>();
    for (const by of ["pointer", "key"] as const) {
      const which = arrows[by].toLowerCase();
      for (const timing of ["quick", "late"] as const)
        for (const opened of ["quick", "late"] as const) {
          // A page that came late is turned by each of them once.
          if (opened === "late" && (by === "key") === (timing === "late"))
            continue;
          const way = `opened ${opened}, the ${which} by ${by}, ${timing}`;
          await step(way, async () => {
            const page = await open(drafts, opened);
            const during = await turn(page, timing, by);
            if (during)
              check(
                `${way}: the old card stays and dims after a quarter of a second, the arrow and its focus do not`,
                during.waits &&
                  during.has.card === first &&
                  during.has.focus === `${arrows[by]}: AS64511` &&
                  same(during.has.said, [synced]) &&
                  during.focused === 1 &&
                  during.gone.length === 0 &&
                  !during.line &&
                  waited(during.strength) &&
                  during.strength.at(-1)?.[1] === 0.6,
                {
                  card: during.has.card,
                  focus: during.has.focus,
                  said: during.has.said,
                  focused: during.focused,
                  gone: during.gone,
                  line: during.line,
                  strength: changes(during.strength),
                },
              );
            const after = await arrives(page);
            if (!places.has(by)) places.set(by, after.has);
            check(
              `${way}: the other draft is in the same card, the focus on the arrow, the page where a quick one leaves it`,
              after.came &&
                after.has.focus === `${arrows[by]}: AS64510` &&
                same(after.has.said, [synced]) &&
                after.has.log &&
                after.gone.length === 0 &&
                !after.line &&
                same(after.has, places.get(by)) &&
                waited(after.strength),
              { ...after, strength: changes(after.strength) },
            );
            await page.context().close();
          });
          release();
        }
    }
    await step("reduced motion", async () => {
      const page = await open(drafts, "quick", { reducedMotion: "reduce" });
      const during = await turn(page, "late", "key");
      const strength = during?.strength ?? [];
      check(
        "under reduced motion the card waits just as long and then dims at once",
        // One frame may fall into the hundredth of a millisecond it still takes.
        waited(strength) &&
          strength.at(-1)?.[1] === 0.6 &&
          changes(strength).length <= 3,
        changes(strength),
      );
      await arrives(page);
      await page.context().close();
    });
    release();

    /* ---- while it waits, the page answers ---- */

    await step("the page answers while it waits", async () => {
      const page = await open(drafts, "quick");
      await page.evaluate(watch);
      await answer(page, "late");
      await button(page, "Sync AS64510 from the registry").click();
      const waits = await held();
      await settle(wellPast);
      await fold(page).click();
      const folded = !(await seen(page)).has.log;
      await fold(page).click();
      await page.locator("main [role=group]").first().focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      const pinned = await until(async () => {
        await button(page, "Copy line").waitFor();
        return true;
      });
      release();
      check(
        "while a refresh is on its way, the log folds and unfolds and a network's card opens",
        waits && folded && pinned && (await seen(page)).has.log,
        { waits, folded, pinned },
      );
      await page.context().close();
    });
    release();

    /* ---- the first arrival ---- */

    const link = (page: Page, name: string) =>
      page.getByRole("link", { name, exact: true }).first();
    for (const timing of ["quick", "late"] as const)
      await step(`a first arrival, ${timing}`, async () => {
        const page = await visit(drafts);
        patience = timing === "late" ? impatient : patient;
        const sent = await (await page.request.get(`${origin}/app`)).text();
        patience = patient;
        const line = sent.search(/aria-busy="true"[^>]*>Loading overview…</);
        const body = sent.indexOf("Address space");
        check(
          `by its address, ${timing}: ${timing === "late" ? "the loading line is sent first, then the body" : "sent whole, without the loading line"}`,
          timing === "late" ? line > 0 && body > line : line < 0 && body > 0,
          { line, body },
        );
        // By a link: from another page, or once more after it was left. It came
        // the other way then, and that must not matter.
        const other = timing === "late" ? "quick" : "late";
        for (const before of ["never", other] as const) {
          const page = await visit(drafts);
          if (before === "never") await page.goto(`${origin}/manage/asns`);
          else {
            await enter(page, before);
            await link(page, "My ASNs").click();
          }
          await button(page, "Add ASN").waitFor();
          await page.evaluate(watch);
          await answer(page, timing);
          // A pointer on its way to the link has the page fetched, and the router
          // answers that with the page it showed a moment ago, if there was one. A
          // bare click asks the server.
          if (before === "never") await link(page, "Overview").click();
          else await link(page, "Overview").dispatchEvent("click");
          const waits = timing === "quick" || (await held());
          const shown =
            timing === "late" &&
            (await until(() => page.evaluate<boolean>("window.line")));
          release();
          await page.getByText("Address space", { exact: true }).waitFor();
          const ever = await page.evaluate<boolean>("window.line");
          check(
            `by a link, opened ${before} before, ${timing}: ${timing === "late" ? "the loading line, then the body" : "whole, without the loading line"}`,
            waits && (timing === "late" ? shown : !ever),
            { waits, shown, ever },
          );
          await page.context().close();
        }
        await page.context().close();
      });
    release();

    /* ---- a late body, pressed from its first frame on ---- */

    // What the pointer meets in the middle of a link of the sidebar and of a button
    // of the body, in each of the first frames that have the body.
    const meet = `(() => {
      const link = () => document.querySelector('aside a[href="/manage/asns"]');
      const sync = () => document.querySelector("main button[aria-labelledby]");
      const middle = (one) => {
        const { left, top, width, height } = one.getBoundingClientRect();
        return [left + width / 2, top + height / 2];
      };
      const meets = (one) => one.contains(document.elementFromPoint(...middle(one)));
      window.places = () => ({ link: middle(link()), sync: middle(sync()) });
      window.met = [];
      const look = () => {
        if (sync()) window.met.push([meets(link()), meets(sync())]);
        if (window.met.length < 20) requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    })()`;
    // The same rise, drawn out until a click has surely come in time.
    const slowly = `new MutationObserver((changes, seen) => {
      if (!document.head) return;
      seen.disconnect();
      document.head.append(Object.assign(document.createElement("style"), {
        textContent: ".ledger-arrive, ::view-transition-new(.ledger-reveal) { animation-duration: 4s !important }",
      }));
    }).observe(document, { childList: true, subtree: true })`;
    for (const press of ["link", "sync", null] as const)
      await step(`a late body, ${press ?? "each frame"}`, async () => {
        const page = await visit(drafts);
        await page.addInitScript(meet);
        if (press) await page.addInitScript(slowly);
        patience = impatient;
        ahead = false;
        hold();
        // It is over once the last of the page has come.
        const opening = page.goto(`${origin}/app`);
        const waits = await held();
        patience = patient;
        await page.getByText("Loading overview…", { exact: true }).waitFor();
        release();
        await until(() => page.evaluate<boolean>("window.met.length > 0"));
        if (press) {
          const places =
            await page.evaluate<Record<typeof press, [number, number]>>(
              "window.places()",
            );
          await page.mouse.click(...places[press]);
          const rises = await page.evaluate<boolean>(
            'document.getAnimations().some((each) => each.animationName === "ledger-turn-in")',
          );
          await opening;
          const lands = await until(() =>
            page.evaluate<boolean>(
              press === "link"
                ? 'location.pathname === "/manage/asns"'
                : `[...document.querySelectorAll("main [role=status]")].some((each) => each.textContent.includes("${synced}"))`,
            ),
          );
          check(
            `while a late body rises in, ${press === "link" ? "a link of the sidebar" : "a button of the body"} takes a click`,
            waits && rises && lands,
            { waits, rises, lands },
          );
        } else {
          await opening;
          await until(() => page.evaluate<boolean>("window.met.length >= 20"));
          const met = await page.evaluate<[boolean, boolean][]>("window.met");
          check(
            "from the first frame of a late body on, the pointer meets the sidebar's link and the body's button",
            waits && met.every(([link, sync]) => link && sync),
            met.map((each) => each.map(Number).join("")).join(" "),
          );
        }
        await page.context().close();
      });
    release();

    /* ---- a sync, and the draft it leaves or does not ---- */

    // What a page tells of the third record, which is published and no draft: the
    // sidebar's row, the sentence at the top and what the last sync has said.
    type Told = { feed: string; sentence: string; said: string[] };
    const tell = `(() => {
      const words = (text) => (text ?? "").replace(/\\s+/g, " ").trim();
      return {
        feed: [...(document.querySelector('aside li[title^="as64512.csv"]')?.children ?? [])]
          .filter((each) => each.getAttribute("aria-hidden") !== "true").map((each) => words(each.textContent)).join(" "),
        sentence: words(document.querySelector("main h1")?.innerText),
        said: [...document.querySelectorAll("main [role=status]")].map((each) => words(each.textContent))
          .filter((each) => /^(Synced|Registry refresh)/.test(each)),
      };
    })()`;
    await step("a sync and its draft", async () => {
      const owner = await account();
      const record = owner.records[2];
      const stored = await pool.query<{ cidr: string }>(
        "SELECT canonical_cidr::text AS cidr FROM prefixes WHERE user_asn_id = $1 ORDER BY canonical_cidr",
        [record],
      );
      const all = stored.rows.map(({ cidr }) => cidr);
      /** The next sync hears of these, each seen more recently than the record knows. */
      const announces = async (cidrs: string[]) => {
        announced.set("AS64512", cidrs);
        await pool.query(
          "UPDATE prefixes SET last_seen_at = now() - interval '1 day' WHERE user_asn_id = $1",
          [record],
        );
      };
      const page = await visit(owner);
      /** What the page tells as soon as it is this, or in the end. */
      const tells = async (expected: Told) => {
        let told = await page.evaluate<Told>(tell);
        await until(async () => {
          told = await page.evaluate<Told>(tell);
          return same(told, expected);
        });
        return told;
      };

      await enter(page, "quick");
      await announces(all);
      // Something new for the refresh to show, in a record that is a draft anyway.
      await network(owner, 1, owner.networks);
      await button(page, "Sync AS64512 from the registry").click();
      const came = await says(page, owner.networks);
      const still: Told = {
        feed: "as64512.csv v3",
        sentence: `3 networks announce ${owner.networks} prefixes across 3 locations. 2 drafts are waiting.`,
        said: ["Synced AS64512 — 9 refreshed."],
      };
      const overview = await tells(still);
      check(
        "on the Overview, a sync that only sees the networks again leaves the version in the sidebar and the sentence as it was",
        came && same(overview, still),
        overview,
      );

      // The page asks for itself again after a refresh from the registry.
      let refreshed = false;
      page.on("requestfinished", (request: { url(): string }) => {
        const { pathname, searchParams } = new URL(request.url());
        refreshed ||=
          pathname === `/manage/asns/${record}` && searchParams.has("_rsc");
      });
      await page.goto(`${origin}/manage/asns/${record}`);
      await button(page, `Edit location of ${all[0]}`).waitFor();
      for (const { what, cidrs, counts, draft } of [
        {
          what: "that only sees the networks again",
          cidrs: all,
          counts: "0 added, 9 refreshed, 0 deactivated, 0 unchanged.",
          draft: false,
        },
        {
          what: "that finds a network with a location gone",
          cidrs: all.slice(1),
          counts: "0 added, 8 refreshed, 1 deactivated, 0 unchanged.",
          draft: true,
        },
        {
          what: "that finds it back",
          cidrs: all,
          counts: "0 added, 9 refreshed, 0 deactivated, 0 unchanged.",
          draft: false,
        },
      ]) {
        await announces(cidrs);
        refreshed = false;
        await button(page, "Refresh from registry").click();
        const again = await until(async () => refreshed);
        await settle(300);
        const expected: Told = {
          feed: `as64512.csv ${draft ? "draft" : "v3"}`,
          sentence: `AS64512 announces ${cidrs.length} prefixes.${draft ? " A draft is waiting." : ""}`,
          said: [
            `Registry refresh: ${counts}${draft ? ` ${publishRequiredMessage}` : ""}`,
          ],
        };
        const told = await tells(expected);
        check(
          `on the record's page, a refresh ${what} ${draft ? "leaves a draft and names the step to publish" : "leaves no draft and reports its counts and nothing more"}`,
          again && same(told, expected),
          told,
        );
      }
      await page.context().close();
    });

    /* ---- a read that fails ---- */

    for (const opened of ["quick", "late"] as const)
      await step(`opened ${opened}, a read that fails`, async () => {
        const page = await open(drafts, opened);
        await page.evaluate(watch);
        // The sync itself still finds its table, its refresh does not.
        await answer(page, "quick", () =>
          pool.query("ALTER TABLE prefixes RENAME TO prefixes_away"),
        );
        await button(page, "Sync AS64510 from the registry").click();
        await page
          .getByText(
            "The overview could not be loaded. Try again in a moment.",
            { exact: true },
          )
          .waitFor();
        await pool.query("ALTER TABLE prefixes_away RENAME TO prefixes");
        await link(page, "Overview").click();
        const back = await says(page, drafts.networks);
        check(
          `opened ${opened}: a read that fails says so, and the next good one brings the body back`,
          back && !(await seen(page)).line,
          { back },
        );
        await page.context().close();
      });

    check("no page or console errors", errors.length === 0, errors);
  } finally {
    release();
    // The pages first: Next complains about a request that outlives it.
    await browser?.close().catch(() => undefined);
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
