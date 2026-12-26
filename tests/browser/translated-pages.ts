// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a
// geofeed_test_* database whose role may create databases, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/translated-pages.ts
// SHARED_BROWSER=firefox or webkit takes that engine and its way of putting its
// own words on a page, SHARED_PORT another port, TRANSLATED=at-once lets every
// translation arrive at once (translated.cjs), and ONLY=<regular expression>
// does only the things so named.
// DESIGN.md · Changing words (ticket 16), on the production server. Each thing
// is done on two pages at once: one the browser has translated and one as it was
// sent. As opened, while the server has still to answer, and after the answer,
// both say the same to the eye and to a screen reader and have the focus in the
// same place. No page is lost, none logs an error, every sentence that changed
// was drawn as a whole, and no word a reader meets stays in the old language.
// First every row of the ticket's table, which all fail on the version before
// it; then the other actions, at least one on each page of the application.
// A request that would write is held, and answered here. Where the server has to
// know better afterwards, its rows change here in between. The walk makes a
// database of its own and drops it.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { catalogRows, fixture } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
assert.match(engine, /^(chromium|firefox|webkit)$/);
const port = Number(process.env.SHARED_PORT) || 34651;
const origin = `http://localhost:${port}`;
const only = new RegExp(process.env.ONLY ?? "");
const atOnce = 4;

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
type Named = { name?: string | RegExp; exact?: boolean };
type Finder = {
  locator(selector: string): Locator;
  getByRole(role: string, options?: Named): Locator;
  getByLabel(text: string, options?: { exact?: boolean }): Locator;
};
type Locator = Finder & {
  and(other: Locator): Locator;
  filter(options: { hasText: string }): Locator;
  first(): Locator;
  all(): Promise<Locator[]>;
  click(options?: { position?: { x: number; y: number } }): Promise<void>;
  check(): Promise<void>;
  focus(): Promise<void>;
  fill(value: string): Promise<void>;
  waitFor(options?: { state: "detached" }): Promise<void>;
  boundingBox(): Promise<{ x: number; y: number; width: number } | null>;
  ariaSnapshot(): Promise<string>;
};
type Page = Finder & {
  goto(url: string): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  waitForFunction(fn: string): Promise<unknown>;
  route(
    url: string,
    handler: (route: Route) => unknown,
    options?: { times?: number },
  ): Promise<void>;
  on(event: string, handler: (value: never) => void): void;
  clock: { setFixedTime(time: Date): Promise<void> };
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  mouse: { move(x: number, y: number): Promise<void> };
};
type Route = {
  request(): { method(): string };
  fallback(): Promise<void>;
  fulfill(reply: Reply): Promise<void>;
};
type Reply = { status: number; json: unknown };
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  addInitScript(script: string): Promise<void>;
  newPage(): Promise<Page>;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  close(): Promise<void>;
};

/** A thing under way on both pages. */
type Both = {
  /** The same move on both. */
  each(move: (page: Page) => Promise<unknown>): Promise<void>;
  /** Both say the same now, and nothing of the old language is left. */
  look(when: string): Promise<void>;
  /**
   * A move that asks the server: looks while it waits and once it is answered.
   * `null` lets the server itself answer, `meanwhile` changes what it knows.
   */
  ask(
    url: string,
    move: (page: Page) => Promise<unknown>,
    reply?: Reply | null,
    more?: { method?: string; meanwhile?: () => Promise<void> },
  ): Promise<void>;
};

const button = (page: Finder, name: string | RegExp) =>
  page.getByRole("button", { name, exact: true });
const press = (name: string | RegExp) => (page: Page) =>
  button(page, name).first().click();
const field = (page: Finder, name: string) =>
  page.getByLabel(name, { exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const strip = (page: Page) =>
  page.locator('main [role="group"][tabindex="0"]').first();

/** Ten recovery codes, well formed. */
const issued = Array.from({ length: 10 }, (_, code) =>
  Array(4).fill(`${code}`.repeat(8)).join("-"),
);

const ok = (data: unknown): Reply => ({
  status: 200,
  json: { code: 0, message: "", data },
});
const refused: Reply = { status: 503, json: {} };
/** Which second steps an account has: none, at first. */
const firstTime = {
  enrollment: true,
  management: false,
  passkey: false,
  totp: false,
  recovery: false,
};

// What has the focus: its role and its name, or the id the page gave it.
const focusProbe = `(() => {
  const at = document.activeElement;
  if (!at || at === document.body) return "nothing";
  const name = at.getAttribute("aria-label") || at.innerText ||
    document.getElementById(at.getAttribute("aria-labelledby"))?.textContent || at.id;
  return (at.getAttribute("role") || at.tagName.toLowerCase()) + " " + name.replace(/\\s+/g, " ").trim();
})()`;
/** What a page shows, tells a screen reader, and has the focus on, word by word. */
const says = async (page: Page) => {
  const read = await page.locator("body").ariaSnapshot();
  return [
    await page.evaluate<string>("document.body.innerText"),
    // The one alert is Next's own, at a page turn: the title, or the heading
    // when that is there first.
    `read aloud: ${read.replace(/^- alert.*$/m, "")}`,
    `with the focus on: ${await page.evaluate<string>(focusProbe)}`,
  ].flatMap((text) => text.split(/\s+/).filter(Boolean));
};
/** Where the second list leaves the first, with a few words around it. */
const difference = (should: string[], does: string[]) => {
  const at = should.findIndex((word, index) => word !== does[index]);
  const [wanted, found] = [should, does].map((words) =>
    words.slice(Math.max(0, at - 3), at + 8).join(" "),
  );
  return `should say “${wanted}”, says “${found}”`;
};
const lost = (page: Page) =>
  page.evaluate<boolean>(
    `/This page couldn.t load/.test(document.body.innerText)`,
  );

async function main() {
  const owned = `geofeed_test_translated_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.pathname = `/${owned}`;
  const root = new Pool({ connectionString: database });
  const dir = mkdtempSync(join(tmpdir(), "translated-pages-"));
  const feeds = join(dir, "feeds");
  let db: Pool | undefined;
  let server: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    await root.query(`CREATE DATABASE "${owned}"`);
    const pool = new Pool({ connectionString: url.toString() });
    db = pool;
    const migrating = await pool.connect();
    await migrateConnection(migrating).finally(() => migrating.release());
    mkdirSync(feeds);

    /* ---- people and what they have ---- */

    const store = new PostgresIdentityStore(pool);
    const rows = catalogRows(pool, store);
    const files = new FileFeedStore(feeds);
    const one = async (sql: string, values: unknown[]) =>
      (await pool.query<{ id: string }>(sql, values)).rows[0].id;
    // As many as it takes for their list to have a search box.
    await pool.query(
      `INSERT INTO countries (code, name, retired_at) VALUES
         ('AD', 'Andorra', now()), ('DE', 'Germany', NULL), ('FR', 'France', NULL),
         ('HK', 'Hong Kong', NULL), ('IT', 'Italy', NULL), ('JP', 'Japan', NULL),
         ('KR', 'South Korea', NULL), ('NL', 'Netherlands', NULL), ('SG', 'Singapore', NULL),
         ('US', 'United States', NULL)`,
    );
    await pool.query(
      `INSERT INTO subdivisions (country_code, code, name, retired_at) VALUES
         ('HK', 'NKT', 'Kwai Tsing District', now()), ('HK', 'KI', 'Kwai Tsing', NULL),
         ('US', 'CA', 'California', NULL)`,
    );
    const city = (user: string, country: string, name: string, code?: string) =>
      one(
        "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1,$2,$3,$4) RETURNING id",
        [user, country, code ?? null, name],
      );
    const zipcode = (user: string, at: string, code: string) =>
      one(
        `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
         SELECT user_id, country_code, subdivision_code, id, $3 FROM cities WHERE user_id = $1 AND id = $2 RETURNING id`,
        [user, at, code],
      );
    /** One network, and where it is: country or region, subdivision, city, zipcode. */
    const network = async (
      user: string,
      record: string,
      cidr: string,
      place: (string | null | undefined)[] = [],
      live = true,
    ) => {
      const [country, subdivision, cityId, zipcodeId] = place;
      await pool.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at,
           country_code, subdivision_code, city_id, zipcode_id)
         VALUES ($1,$2,$3::cidr,$4,now(),$5,$6,$7,$8)`,
        [user, record, cidr, live, country, subdivision, cityId, zipcodeId],
      );
    };
    /** A version as a publish leaves it: file, row, public link, finished job. */
    const publish = async (
      user: string,
      record: string,
      version: number,
      lines: string[],
    ) => {
      const id = randomUUID();
      const text = lines.map((line) => `${line}\r\n`).join("");
      await files.writeFeedVersion(id, Buffer.from(text, "utf8"));
      await pool.query(
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count, input_revision)
         SELECT $1, id, $3, 'successful', $4, $5, $6, input_revision FROM user_asns WHERE id = $2`,
        [
          id,
          record,
          version,
          createHash("sha256").update(text).digest("hex"),
          Buffer.byteLength(text),
          lines.length,
        ],
      );
      await pool.query(
        `INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)
         ON CONFLICT (user_asn_id) DO UPDATE SET version_id = EXCLUDED.version_id, updated_at = now()`,
        [record, id],
      );
      await pool.query(
        `INSERT INTO feed_jobs (user_asn_id, requested_by, idempotency_key, state, requester_auth_version,
           owner_auth_version, record_revision, received_at, deadline_at, finished_at, attempts, version_id)
         VALUES ($1,$2,$3,'succeeded',1,1,1,now(),now() + interval '60 seconds',now(),1,$4)`,
        [record, user, randomBytes(16).toString("hex"), id],
      );
      return id;
    };
    /** The record is annotated once more: a draft waits. */
    const annotate = (record: string) =>
      pool.query(
        "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
        [record],
      );
    /** A passkey, and ten recovery codes of which one is used. */
    const twoStep = async (user: string) => {
      const account = await one(
        "INSERT INTO mfa_accounts (user_id, enabled) VALUES ($1, true) RETURNING id",
        [user],
      );
      await pool.query(
        `INSERT INTO passkey_credentials (id, user_id, account_id, public_key, counter, backup_eligible, backed_up)
         VALUES ($1,$2,$3,'bm90LWEta2V5',0,true,true)`,
        [randomBytes(16).toString("hex"), user, account],
      );
      await pool.query(
        `INSERT INTO mfa_recovery_codes (user_id, credential_id, set_version, code_digest, consumed_at)
         SELECT $1, $2, 1, replace(gen_random_uuid()::text || gen_random_uuid(), '-', ''), CASE WHEN n = 1 THEN now() END
           FROM generate_series(1, 10) n`,
        [user, account],
      );
    };
    /** A session on another device, and one sign-in that waits for its second step. */
    const elsewhere = async (user: string) => {
      const { token } = await store.issueSession(
        user,
        "password_verified",
        fixture,
      );
      await store.rotateSession(token, "full", fixture);
      const id = await one(
        `UPDATE sessions SET device_label = 'Firefox · macOS' WHERE id =
           (SELECT id FROM sessions WHERE user_id = $1 AND purpose = 'full' AND revoked_at IS NULL
             ORDER BY created_at DESC LIMIT 1) RETURNING id`,
        [user],
      );
      await store.issueSession(user, "password_verified", fixture);
      return id;
    };

    // Three records: one with three versions and a draft, one longer than a
    // page of its list, and one that was never published.
    const owner = await rows.user();
    const drafted = (await rows.record(owner, 64500)).id;
    const long = (await rows.record(owner, 64501)).id;
    const unpublished = (await rows.record(owner, 64502)).id;
    const places = [
      ["HK", null, await city(owner, "HK", "Ha Kwai Chung")],
      ["US", null, await city(owner, "US", "San Jose")],
      ["JP", null, await city(owner, "JP", "Tokyo")],
      ["DE"],
    ];
    const lines: string[] = [];
    for (let k = 0; k < 12; k++) {
      // Every place twice, so the strip's two orders draw it differently.
      const place = places[Math.floor((k * 8) / 12) % 4];
      await network(owner, drafted, `10.80.${k}.0/24`, place);
      lines.push(`10.80.${k}.0/24,${place[0]},,,`);
    }
    for (let k = 0; k < 170; k++)
      await network(owner, long, `10.81.${k}.0/24`, places[(k >> 5) % 4]);
    await network(owner, unpublished, "10.82.0.0/24", places[0]);
    for (const [version, count] of [4, 8, 10].entries())
      await publish(owner, drafted, version + 1, lines.slice(0, count));
    await publish(owner, long, 1, ["10.81.0.0/24,HK,,Ha Kwai Chung,"]);
    await annotate(drafted);

    // Codes ISO has retired, a network nobody announces any more, a passkey, a
    // session elsewhere.
    const keeper = await rows.user();
    const marked = (await rows.record(keeper, 64503)).id;
    const chung = await city(keeper, "HK", "Kwai Chung", "NKT");
    const jose = await city(keeper, "US", "San Jose", "CA");
    const zip = await zipcode(keeper, chung, "999077");
    const unused = await zipcode(keeper, jose, "95112");
    for (const [k, place] of [
      ["HK", "NKT", chung, zip],
      ["HK", "NKT", chung],
      ["HK", "NKT"],
      ["US", "CA", jose],
      ["US"],
      ["AD"],
      [],
    ].entries())
      await network(keeper, marked, `10.83.${k}.0/24`, place);
    await network(keeper, marked, "10.83.9.0/24", ["HK", "NKT"], false);
    await publish(keeper, marked, 1, ["10.83.0.0/24,HK,,Kwai Chung,999077"]);
    await annotate(marked);
    await twoStep(keeper);
    await elsewhere(keeper);

    // Two whose rows change while their page is open.
    const publisher = await rows.user();
    const published = (await rows.record(publisher, 64504)).id;
    await network(publisher, published, "10.84.0.0/24", ["DE"]);
    await network(publisher, published, "10.84.1.0/24", ["JP"]);
    await publish(publisher, published, 1, ["10.84.0.0/24,DE,,,"]);
    await annotate(published);
    const spender = await rows.user();
    await twoStep(spender);
    const elsewhereId = await elsewhere(spender);
    // One with a draft, and with one published record more for the asking.
    const grower = await rows.user();
    const grow = async (asNumber: number) => {
      const { id } = await rows.record(grower, asNumber);
      const cidr = `10.85.${asNumber - 64500}.0/24`;
      await network(grower, id, cidr, ["DE"]);
      await publish(grower, id, 1, [`${cidr},DE,,,`]);
      return id;
    };
    await annotate(await grow(64505));

    const admin = await rows.user();
    await pool.query("UPDATE users SET role = 'platform_admin' WHERE id = $1", [
      admin,
    ]);
    const { email } = (
      await pool.query<{ email: string }>(
        "SELECT email FROM users WHERE id = $1",
        [keeper],
      )
    ).rows[0];
    const newcomer = (
      await store.issueSession(await rows.user(), "password_verified", fixture)
    ).token;
    const tokens = {
      owner: await rows.full(owner),
      keeper: await rows.full(keeper),
      publisher: await rows.full(publisher),
      spender: await rows.full(spender),
      grower: await rows.full(grower),
      admin: await rows.full(admin),
      newcomer,
      nobody: null,
    };

    /* ---- the site and the browser ---- */

    const key = randomBytes(32).toString("base64");
    // The Overview waits for its data for a quarter of a second
    // (`WHOLE_PAGE_WAIT_MS`); later than that it is drawn as another page, where
    // nothing keeps the focus. Here it waits, however busy the machine is.
    const patient = `const wait = setTimeout;
      globalThis.setTimeout = (act, ms, ...more) =>
        wait(act, ms === 250 ? 60_000 : ms, ...more);`;
    server = spawn(process.execPath, [".next/standalone/server.js"], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(patient)}`,
        NODE_ENV: "production",
        PG_DATABASE_URL: url.toString(),
        IDENTITY_ORIGIN: `https://localhost:${port}`,
        IDENTITY_PASSKEY_RP_ID: "localhost",
        IDENTITY_MFA_KEY_ID: "browser",
        IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
        IDENTITY_MAIL_KEY_ID: "browser",
        IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
        SESSION_SECRET: randomBytes(48).toString("base64"),
        DATA_DIR: join(dir, "data"),
        FEED_STORAGE_DIR: feeds,
        PORT: String(port),
        HOSTNAME: "127.0.0.1",
      } as unknown as NodeJS.ProcessEnv,
      stdio: "ignore",
    });
    assert.ok(
      await until(async () => (await fetch(`${origin}/api/health`)).ok, 30_000),
      "the server never came up",
    );
    const load = createRequire(import.meta.url);
    const { translate } = load("./translated.cjs") as {
      translate(context: Context, engine: string): Promise<Set<string>>;
    };
    const launched: Browser = await load(
      process.env.PLAYWRIGHT_MODULE ?? "playwright",
    )[engine].launch(
      engine === "chromium"
        ? {
            executablePath: process.env.CHROMIUM_EXECUTABLE,
            args: ["--no-sandbox"],
          }
        : {},
    );
    browser = launched;
    // Both pages of a pair print the same minutes, however long they take.
    const now = new Date();
    const later = (minutes: number) =>
      new Date(now.getTime() + minutes * 60_000).toISOString();

    /** A page of its own, the way it was sent or translated, with what it logs. */
    const open = async (
      who: keyof typeof tokens,
      path: string,
      translated: boolean,
    ) => {
      const context = await launched.newContext({
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
        timezoneId: "UTC",
      });
      context.setDefaultTimeout(8000);
      // Several pages open at once, which takes long on a busy machine.
      context.setDefaultNavigationTimeout(25_000);
      const errors = translated
        ? await translate(context, engine)
        : new Set<string>();
      await context.addInitScript(
        `Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } })`,
      );
      if (tokens[who])
        await context.addCookies([
          { name: "geofeed_pg_session", value: tokens[who], url: origin },
        ]);
      const page = await context.newPage();
      page.on("pageerror", (error: Error) =>
        errors.add(error.message.split("\n")[0]),
      );
      page.on(
        "console",
        (message: { type(): string; text(): string }) =>
          message.type() === "error" &&
          // The browser names each request that is refused here.
          !message.text().startsWith("Failed to load resource") &&
          errors.add(message.text().split("\n")[0]),
      );
      await page.clock.setFixedTime(now);
      // Nothing is written that is not asked for by name below.
      await page.route("**/api/**", (route) =>
        route.request().method() === "GET"
          ? route.fallback()
          : route.fulfill(refused),
      );
      await page.route("**/identity/mfa/actions", (route) =>
        route.fulfill(ok(firstTime)),
      );
      await page.goto(origin + path);
      return { page, errors, close: () => context.close() };
    };

    /* ---- one thing on both pages ---- */

    type Thing = {
      name: string;
      /** A row of the ticket's table. */
      row: boolean;
      who: keyof typeof tokens;
      path: string;
      act: (both: Both) => Promise<void>;
    };
    const run = async ({ name, row, who, path, act }: Thing) => {
      const wrong: string[] = [];
      const [plain, translated] = await Promise.all(
        [false, true].map((each) => open(who, path, each)),
      );
      const pages = [plain.page, translated.page];
      const each: Both["each"] = async (move) => {
        await Promise.all(pages.map(move));
      };
      let stage = "as opened";
      const look: Both["look"] = async (when) => {
        stage = when;
        if (await lost(translated.page)) throw new Error("the page is gone");
        await translated.page.waitForFunction("window.__translation.atRest");
        let should: string[] = [];
        let does: string[] = [];
        const same = await until(async () => {
          [should, does] = await Promise.all(pages.map(says));
          return should.join(" ") === does.join(" ");
        }, 4000);
        if (same) return;
        if (await lost(translated.page)) throw new Error("the page is gone");
        wrong.push(`${when}: ${difference(should, does)}`);
      };
      const ask: Both["ask"] = async (
        url,
        move,
        reply = refused,
        { method = "POST", meanwhile } = {},
      ) => {
        stage = "asking the server";
        let answer = () => {};
        const answered = new Promise<void>((resolve) => (answer = resolve));
        const came: Promise<void>[] = [];
        for (const page of pages) {
          let arrive = () => {};
          came.push(new Promise((resolve) => (arrive = resolve)));
          await page.route(url, async (route) => {
            if (route.request().method() !== method) return route.fallback();
            arrive();
            await answered;
            await (reply ? route.fulfill(reply) : route.fallback());
          });
        }
        try {
          await each(move);
          await Promise.race([
            Promise.all(came),
            settle(5000).then(() => {
              throw new Error(`nothing asked ${url}`);
            }),
          ]);
          await look("while it waits");
          await meanwhile?.();
        } finally {
          answer();
        }
        await settle(150);
        await look("once answered");
      };
      try {
        await translated.page.waitForFunction(
          "window.__translation.atRest && window.__translation.texts > 0",
        );
        await look("as opened");
        await act({ each, look, ask });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const gone = await lost(translated.page).catch(() => false);
        wrong.push(
          `${stage}: ${gone ? "“This page couldn’t load”" : text.split("\n")[0]}`,
        );
      }
      wrong.push(
        ...translated.errors,
        ...[...plain.errors].map(
          (each) => `on the page as it was sent: ${each}`,
        ),
      );
      await Promise.all([plain.close(), translated.close()]);
      console.log(`${wrong.length === 0 ? "ok" : "NOT OK"} - ${name}`);
      for (const each of wrong) console.log(`    ${each}`);
      return { row, good: wrong.length === 0 };
    };

    const things: Thing[] = [];
    const thing = (
      name: string,
      who: Thing["who"],
      path: string,
      act: Thing["act"],
      row = false,
    ) => things.push({ name, who, path, act, row });
    const row = (...of: [string, Thing["who"], string, Thing["act"]]) =>
      thing(...of, true);

    /* ---- the ticket's table ---- */

    row("Overview: Publish", "owner", "/app", ({ ask }) =>
      ask("**/feed-jobs/anchor", press("Publish v4"), refused, {
        method: "GET",
      }),
    );
    row("Overview: Restore", "owner", "/app", ({ ask }) =>
      ask("**/restore", press("Restore v2")),
    );
    /** The pointer, that far along the strip. */
    const over = (share: number) => async (page: Page) => {
      const at = await strip(page).boundingBox();
      assert.ok(at);
      await page.mouse.move(at.x + at.width * share, at.y + 14);
    };
    const away = (page: Page) => page.mouse.move(2, 600);
    row(
      "Overview: the pointer on a block of the strip, and away",
      "owner",
      "/app",
      async ({ each, look }) => {
        await each((page) =>
          page.evaluate(`(() => {
            window.rewritten = 0;
            new MutationObserver((records) => { window.rewritten += records.length; })
              .observe(document.querySelector('main [role="group"][tabindex="0"] > div.mt-2'), {
                subtree: true, childList: true, characterData: true,
              });
          })()`),
        );
        for (const share of [0.02, 0.3, 0.6, 0.97]) {
          await each(over(share));
          await look(`the pointer at ${share}`);
        }
        await each(away);
        await look("the pointer away");
        await each(async (page) =>
          assert.equal(
            await page.evaluate("window.rewritten"),
            0,
            "a name under the strip was rewritten",
          ),
        );
      },
    );
    row("My ASNs: Add ASN", "owner", "/manage/asns", async ({ each, ask }) => {
      await each((page) => page.locator("#asn").fill("64999"));
      await ask("**/api/manage/asns", press("Add ASN"));
    });
    row("My ASNs: Publish", "owner", "/manage/asns", ({ ask }) =>
      ask("**/feed-jobs", press(/^Publish/)),
    );
    row(
      "My ASNs: Delete record",
      "owner",
      "/manage/asns",
      async ({ each, look, ask }) => {
        await each(press(/^Delete/));
        await each((page) => dialog(page).waitFor());
        await look("the dialog");
        await ask("**/delete", (page) =>
          button(dialog(page), "Delete record").click(),
        );
      },
    );
    row(
      "Record, Prefixes: Refresh from registry",
      "owner",
      `/manage/asns/${long}`,
      ({ ask }) => ask("**/prefix-sync", press("Refresh from registry")),
    );
    row(
      "Record, Prefixes: Load more",
      "owner",
      `/manage/asns/${long}`,
      ({ ask }) =>
        ask("**/prefixes?**", press("Load more"), null, { method: "GET" }),
    );
    row(
      "Record, Prefixes: Save location",
      "owner",
      `/manage/asns/${drafted}`,
      async ({ each, look, ask }) => {
        await each(press(/^Edit location of 10\.80\.0\.0/));
        await each((page) => button(page, "Save location").waitFor());
        await look("the editor");
        await ask("**/location", press("Save location"), refused, {
          method: "PUT",
        });
      },
    );
    row(
      "Record, Versions: Restore",
      "owner",
      `/manage/asns/${drafted}/versions`,
      ({ ask }) => ask("**/restore", press(/^Restore/)),
    );
    row(
      "Locations: Add city",
      "owner",
      "/manage/locations",
      async ({ each, look, ask }) => {
        await each((page) => page.locator("#city-country").click());
        for (const words of ["nowhere", "hong"]) {
          await each((page) => field(page, "Search").fill(words));
          await look(`the list, searched for “${words}”`);
        }
        await each((page) => page.keyboard.press("Enter"));
        await look("Hong Kong chosen");
        await each((page) => page.locator("#city-name").fill("Nowhere"));
        await ask("**/api/manage/cities", press("Add city"));
      },
    );
    /** Opens a row of the account page, and fills in what its form asks for. */
    const unfold =
      (toggle: string, ...labels: string[]) =>
      async ({ each, look }: Both) => {
        await each((page) =>
          button(page, toggle).and(page.locator("[aria-expanded]")).click(),
        );
        await each((page) => field(page, "Current password").waitFor());
        await look("the form");
        await each(async (page) => {
          for (const label of ["Current password", ...labels])
            await field(page, label).fill("a good long password");
        });
      };
    const submit = (page: Page) =>
      page.locator('main form button[type="submit"]').first().click();
    row("Account: Change password", "owner", "/account", async (both) => {
      await unfold("Change password", "New password")(both);
      await both.ask("**/change-password", submit);
    });
    const release: Reply = ok({
      check: {
        version: "4.21.0",
        digest: "a".repeat(64),
        upToDate: false,
        needsConfirmation: true,
        affected: { records: 1, owners: 1 },
        countries: {
          added: [],
          renamed: [{ code: "CI", from: "Ivory Coast", to: "Côte d'Ivoire" }],
          retired: [
            {
              code: "AN",
              name: "Netherlands Antilles",
              prefixes: 1,
              routed: 1,
              cities: 0,
              zipcodes: 0,
            },
          ],
          restored: [],
        },
        subdivisions: {
          added: [{ code: "SG-01", name: "Central Singapore" }],
          retired: [],
          restored: [],
        },
      },
    });
    row(
      "Dictionary: Check for updates",
      "admin",
      "/admin/dictionary",
      ({ ask }) =>
        ask("**/dictionary/check", press("Check for updates"), release),
    );
    /** What an email gateway needs, all made up. */
    const gateway = async (page: Page) => {
      for (const [label, value] of [
        ["SMTP server", "smtp.example.test"],
        ["Username", "geofeed"],
        ["SMTP password", "nobody uses this"],
        ["From", "geofeed@example.test"],
      ])
        await field(page, label).fill(value);
    };
    row(
      "Settings: Send test email",
      "admin",
      "/admin/settings",
      async (both) => {
        await both.each(gateway);
        await both.ask("**/email/test", press("Send test email"));
      },
    );
    row("Settings: STARTTLS", "admin", "/admin/settings", async (both) => {
      await both.each((page) =>
        page.getByRole("radio", { name: "STARTTLS", exact: true }).click(),
      );
      await both.look("STARTTLS chosen");
    });

    /* ---- everything else ---- */

    /**
     * Asks each page by itself. Both come from the same build, so where they
     * lose the focus both do, and comparing them shows nothing.
     */
    const hasFocus = (each: Both["each"], what: string) =>
      each(async (page) => {
        const at = await page.evaluate<string>(focusProbe);
        assert.equal(at, what, `the focus is on “${at}”, not on “${what}”`);
      });
    thing(
      "Overview: a block's card, by pointer and by key",
      "keeper",
      "/app",
      async ({ each, look }) => {
        for (const share of [0.05, 0.45, 0.7, 0.95]) {
          await each(over(share));
          await each(async (page) => {
            const at = await strip(page).boundingBox();
            assert.ok(at);
            await strip(page).click({
              position: { x: at.width * share, y: 14 },
            });
          });
          await each((page) => button(page, "Copy line").waitFor());
          await look(`the card at ${share}`);
        }
        await each(press("Copy line"));
        await look("the line copied");
        await each(async (page) => {
          await page.keyboard.press("Escape");
          await button(page, /^Cop(y line|ied)$/).waitFor({
            state: "detached",
          });
        });
        for (const key of ["ArrowRight", "ArrowRight", "Shift+ArrowRight"]) {
          await each((page) => page.keyboard.press(key));
          await look(`after ${key}`);
        }
      },
    );
    thing(
      "Overview: the strips by location, and in the dark",
      "owner",
      "/app",
      async ({ each, look }) => {
        for (const name of ["Location", "Dark"]) {
          await each((page) =>
            page.getByRole("radio", { name, exact: true }).first().click(),
          );
          await look(name);
        }
      },
    );
    /** The registry announces nothing: nothing changes before the owner says so. */
    const nothingAnnounced = ok({
      sync: {
        added: 0,
        refreshed: 0,
        deactivated: 0,
        unchanged: 0,
        candidate: {
          id: "c1",
          affected: 12,
          recordRevision: 2,
          inputDigest: "d",
          expiresAt: later(10),
        },
      },
    });
    thing(
      "Overview: a row's sync, nothing announced",
      "owner",
      "/app",
      ({ ask }) =>
        ask(
          "**/prefix-sync",
          press("Sync AS64500 from the registry"),
          nothingAnnounced,
        ),
    );
    thing(
      "Overview: another draft",
      "owner",
      "/app",
      async ({ each, look }) => {
        await each(async (page) => {
          await page
            .getByRole("link", { name: "Next draft: AS64502", exact: true })
            .focus();
          await page.keyboard.press("Enter");
          await button(page, "Publish v1").waitFor();
        });
        await look("the other draft");
        await hasFocus(each, "a Next draft: AS64500");
      },
    );
    thing(
      "Overview and My ASNs: the sentence's link while it has the focus",
      "grower",
      "/app",
      async ({ each, look }) => {
        const tail = "One draft is waiting.";
        for (const [path, asNumber] of [
          ["/app", 64506],
          ["/manage/asns", 64507],
        ] as const) {
          await each((page) => page.goto(origin + path));
          await look(path);
          await each(async (page) => {
            await page.getByRole("link", { name: tail, exact: true }).focus();
            await page.evaluate("window.tail = document.activeElement");
          });
          await grow(asNumber);
          await each(async (page) => {
            await page.evaluate("window.next.router.refresh()");
            await page.waitForFunction("!window.tail.isConnected");
          });
          await look(`${path} with another number in the sentence`);
          await hasFocus(each, `a ${tail}`);
        }
      },
    );
    // The sentence, the card, the log, the sidebar and a toast, all at once.
    thing(
      "Overview: a publish that goes through",
      "publisher",
      "/app",
      ({ ask }) =>
        ask(
          "**/feed-jobs",
          press("Publish v2"),
          ok({
            job: {
              id: "job",
              state: "succeeded",
              deadlineAt: later(1),
              receivedAt: later(0),
              failureCode: null,
              versionId: "v2",
            },
          }),
          {
            meanwhile: async () => {
              await publish(publisher, published, 2, [
                "10.84.0.0/24,DE,,,",
                "10.84.1.0/24,JP,,,",
              ]);
            },
          },
        ),
    );

    thing(
      "Record: search, and sort",
      "owner",
      `/manage/asns/${long}`,
      async ({ each, look }) => {
        for (const words of ["10.81.1", "nothing like it", ""]) {
          await each((page) => page.locator("#prefix-search").fill(words));
          await settle(700);
          await look(`searched for “${words}”`);
        }
        for (const way of ["up", "down"]) {
          await each((page) =>
            button(page.locator("main thead"), "Location").click(),
          );
          await settle(300);
          await look(`by location, ${way}`);
        }
      },
    );
    thing(
      "Record: Replace… a retired subdivision",
      "keeper",
      `/manage/asns/${marked}`,
      async ({ each, look, ask }) => {
        await each(press("Replace…"));
        await look("the card");
        await each((page) =>
          page
            .getByRole("combobox")
            .filter({ hasText: "retired" })
            .first()
            .click(),
        );
        await look("the list");
        await each((page) =>
          page
            .getByRole("option", { name: "No subdivision", exact: true })
            .click(),
        );
        await look("No subdivision chosen");
        await ask("**/retired-subdivision", press("Save"));
      },
    );
    thing(
      "Record: nothing announced, then Clear",
      "keeper",
      `/manage/asns/${marked}`,
      async ({ ask }) => {
        await ask(
          "**/prefix-sync",
          press("Refresh from registry"),
          nothingAnnounced,
        );
        await ask("**/candidates/c1/confirm", press("Confirm deactivation"));
        await ask(
          "**/location",
          press(/^Clear location of 10\.83\.0\.0/),
          refused,
          { method: "PUT" },
        );
      },
    );
    thing(
      "Locations: a city in use, a zipcode that goes",
      "keeper",
      "/manage/locations",
      async ({ each, look, ask }) => {
        await each(press("Delete city Kwai Chung"));
        await each((page) => dialog(page).waitFor());
        await look("the city's dialog");
        await each((page) => button(dialog(page), "Cancel").click());
        await look("the dialog closed");
        await each(press("Delete zipcode 95112"));
        await each((page) => dialog(page).waitFor());
        await ask(
          "**/api/manage/zipcodes/**",
          (page) => button(dialog(page), "Delete zipcode").click(),
          ok({}),
          {
            meanwhile: async () => {
              await pool.query("DELETE FROM zipcodes WHERE id = $1", [unused]);
            },
          },
        );
      },
    );

    // One piece of a sentence changes, "9 of 10 left"; a session is gone.
    thing(
      "Account: one recovery code fewer",
      "spender",
      "/account",
      ({ ask }) =>
        ask(
          "**/sessions/revoke",
          press(/^Sign out Firefox/),
          ok({ revoked: 1 }),
          {
            meanwhile: async () => {
              await pool.query(
                `UPDATE mfa_recovery_codes SET consumed_at = now() WHERE id =
               (SELECT id FROM mfa_recovery_codes WHERE user_id = $1 AND consumed_at IS NULL LIMIT 1)`,
                [spender],
              );
              await pool.query(
                "UPDATE sessions SET revoked_at = now() WHERE id = $1",
                [elsewhereId],
              );
            },
          },
        ),
    );
    thing(
      "Account: Sign out all other sessions",
      "keeper",
      "/account",
      ({ ask }) =>
        ask(
          "**/sessions/revoke-others",
          press("Sign out all other sessions"),
          ok({ revoked: 2 }),
        ),
    );
    for (const toggle of [
      "Replace passkey",
      "Reset two-step verification",
      "Delete account",
    ])
      thing(`Account: ${toggle}`, "keeper", "/account", async (both) => {
        await unfold(toggle)(both);
        await both.ask("**/passkey/begin", submit);
        await both.each((page) =>
          button(page.locator("main form"), "Cancel").click(),
        );
        await settle(300);
        await both.look("folded");
      });
    thing(
      "Account: Regenerate recovery codes",
      "keeper",
      "/account",
      async (both) => {
        await unfold("Regenerate recovery codes")(both);
        await both.each((page) =>
          page.route("**/passkey/begin", (route) =>
            route.fulfill(
              ok({
                action: "regenerate",
                challenge: "c",
                recoveryEvidence: true,
              }),
            ),
          ),
        );
        await both.ask(
          "**/passkey/regenerate",
          submit,
          ok({ recoveryCodes: issued }),
        );
        await both.each(press("Copy codes"));
        await both.look("the codes copied");
        await both.each(press("Done"));
        await settle(300);
        await both.look("done");
      },
    );

    /** The user directory, with the keeper's record open. */
    const inspect = async ({ each }: Both) => {
      await each(async (page) => {
        await page.locator("#user-search").fill(email);
        await page.keyboard.press("Enter");
        await page
          .getByRole("row")
          .filter({ hasText: email })
          .getByRole("button", { name: "Inspect", exact: true })
          .click();
        await button(page, /^Edit location of 10\.83\.0\.0/)
          .first()
          .waitFor();
      });
      await settle(300);
    };
    thing(
      "User directory: inspect, Save location",
      "admin",
      "/admin/users",
      async (both) => {
        await inspect(both);
        await both.look("the account");
        await both.each(press(/^Edit location of 10\.83\.0\.0/));
        await both.each((page) => button(page, "Save location").waitFor());
        await both.look("the editor");
        await both.ask("**/location", press("Save location"), refused, {
          method: "PUT",
        });
      },
    );
    for (const [opens, does, asks] of [
      ["Reset MFA", "Reset MFA", "**/mfa-reset"],
      ["Disable account", "Disable account", "**/disable"],
      ["Delete account", "Delete account", "**/delete"],
      ["Block", "Block record", "**/block"],
      ["Delete", "Delete record", "**/delete"],
    ] as const)
      thing(
        `User directory: ${does}`,
        "admin",
        "/admin/users",
        async (both) => {
          await inspect(both);
          await both.each(press(opens));
          await both.each((page) => dialog(page).waitFor());
          await both.look("the dialog");
          await both.each(async (page) => {
            for (const input of await dialog(page).locator("input").all())
              await input.fill("Checked by phone");
          });
          await both.ask(asks, (page) => button(dialog(page), does).click());
          await both.each((page) => button(dialog(page), "Cancel").click());
          await both.look("the dialog closed");
        },
      );
    thing(
      "Dictionary: apply a rare release, Cancel",
      "admin",
      "/admin/dictionary",
      async (both) => {
        await both.each(async (page) => {
          await page.route("**/dictionary/check", (route) =>
            route.fulfill(release),
          );
          await button(page, "Check for updates").click();
          await field(page, "I've checked the list.").check();
        });
        await both.look("ticked");
        await both.ask("**/dictionary/apply", press("Apply iso-codes 4.21.0"));
        await both.each(press("Cancel"));
        await both.look("cancelled");
      },
    );
    thing(
      "Settings: nothing filled in, then Save…, Back",
      "admin",
      "/admin/settings",
      async (both) => {
        await both.each(press("Save…"));
        await both.look("refused");
        await both.each(gateway);
        await both.each(press("Save…"));
        await both.look("before the save");
        await both.each((page) =>
          field(page, "Your sign-in password").fill("not this one"),
        );
        await both.ask("**/settings/email", press("Save settings"), {
          status: 401,
          json: {},
        });
        await both.each(press("Back"));
        await settle(300);
        await both.look("back");
      },
    );
    thing("Settings: Public pages", "admin", "/admin/settings", ({ ask }) =>
      ask("**/settings/public-pages", (page) =>
        page
          .getByRole("radiogroup", { name: "Public pages" })
          .getByRole("radio", { name: "On", exact: true })
          .click(),
      ),
    );

    const signIn = async (page: Page) => {
      await page.locator("#login-email").fill("someone@example.test");
      await page.locator("#login-password").fill("a good long password");
      await page.keyboard.press("Enter");
    };
    thing(
      "Sign in: refused, Create account, and back",
      "nobody",
      "/identity/login",
      async ({ each, look, ask }) => {
        await ask("**/identity/login", signIn, { status: 401, json: {} });
        for (const name of ["Create account", "Back to sign in"]) {
          await each(press(name));
          await look(name);
        }
      },
    );
    thing(
      "Two-step at sign-in: each way, and back",
      "nobody",
      "/identity/login",
      async ({ each, look, ask }) => {
        await each(async (page) => {
          for (const [path, data] of [
            ["login", { purpose: "password_verified" }],
            [
              "mfa/actions",
              {
                ...firstTime,
                enrollment: false,
                passkey: true,
                totp: true,
                recovery: true,
              },
            ],
            ["mfa/begin", { challenge: "c", action: "recovery" }],
          ] as const)
            await page.route(`**/api/identity/${path}`, (route) =>
              route.fulfill(ok(data)),
            );
        });
        await ask("**/passkey/begin", signIn);
        await each(press("Use a recovery code"));
        await look("a recovery code");
        await each(press("Back"));
        await look("back");
      },
    );
    for (const [name, path, address] of [
      ["Register", "/identity/register", "register"],
      ["Request reset", "/identity/request-reset", "request-reset"],
      [
        "Resend verification",
        "/identity/resend-verification",
        "resend-verification",
      ],
      [
        "Reset password",
        `/identity/reset-password#token=${"A".repeat(43)}`,
        "reset-password",
      ],
    ] as const)
      thing(`${name}: send`, "nobody", path, async ({ each, ask }) => {
        await each(async (page) => {
          for (const [type, value] of [
            ["email", "someone@example.test"],
            ["password", "a good long password"],
          ])
            for (const input of await page
              .locator(`form input[type="${type}"]`)
              .all())
              await input.fill(value);
        });
        await ask(`**/identity/${address}`, (page) =>
          page.locator('form button[type="submit"]').first().click(),
        );
      });
    thing(
      "Verify email: a link that is no good",
      "nobody",
      `/identity/verify-email#token=${"A".repeat(43)}`,
      ({ look }) => look("answered"),
    );
    thing(
      "Account verification: Sign out",
      "keeper",
      "/identity/status",
      ({ ask }) => ask("**/identity/logout", press(/^Sign out/)),
    );
    thing(
      "Two-step verification: set up an authenticator app",
      "newcomer",
      "/identity/mfa",
      async ({ look, ask }) => {
        await look("the ways");
        await ask(
          "**/mfa/begin",
          press("Set up an authenticator app"),
          ok({
            challenge: "c",
            action: "setup",
            uri: "otpauth://totp/Geofeed:someone?secret=AAAAAAAAAAAAAAAA",
            recoveryCodes: issued,
          }),
        );
      },
    );

    const results: { row: boolean; good: boolean }[] = [];
    const queue = things.filter(({ name }) => only.test(name));
    await Promise.all(
      Array.from({ length: atOnce }, async () => {
        for (let next; (next = queue.shift());) results.push(await run(next));
      }),
    );
    const rowsDone = results.filter((each) => each.row);
    const good = (list: typeof results) =>
      `${list.filter((each) => each.good).length} of ${list.length}`;
    console.log(
      `${engine}: ${good(rowsDone)} rows of the ticket's table and ${good(results.filter((each) => !each.row))} other things as on a page nobody translated`,
    );
    if (results.length === 0 || results.some((each) => !each.good))
      process.exitCode = 1;
  } finally {
    await browser?.close();
    server?.kill();
    await db?.end();
    await root.query(`DROP DATABASE IF EXISTS "${owned}" WITH (FORCE)`);
    await root.end();
    rmSync(dir, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
