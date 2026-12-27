// Run after `npm run build`, with PG_TEST_DATABASE_URL naming a
// geofeed_test_* database, PLAYWRIGHT_MODULE pointing at Playwright, and
// SHARED_BROWSER one of chromium (default, with CHROMIUM_EXECUTABLE), firefox or
// webkit:
//   SHARED_BROWSER=webkit npx tsx tests/browser/shared-components.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// The controls every page shares (components/ui, on UI SDK since ticket 7; every
// button, switch, tick box and text box since ticket 8), on the production
// server over loopback HTTPS, against a random schema of its own with the
// bundled seed and HK-NKT retired. Sign-in: an authenticator set up on
// /identity/mfa with its shared buttons, then the password and a code through
// the sign-in sentence. Select: nothing typed on a closed field changes it; the
// search finds by code or name and Enter takes the highlighted row; no match
// leaves the list open and submits nothing; the arrows, Escape and Tab; the
// chosen row taken again is no change; autofill is none either; another window
// taking over leaves an open list as it was; a stored retired code opens
// highlighted, its name cut and never the word; a press beside the list closes
// it and still works; the page scrolls under it and the list follows. Forms:
// submitted by their button and by Enter, once; /account's Change too, refused
// and accepted. Overview: its strip's card. Dialogs, all eight: the focus goes
// in, stays in and comes back; Escape, a press outside, the close button and
// Cancel close one at rest, and nothing closes or resubmits one while its
// request runs; a failure leaves it open with its fields; success closes it. The
// one that deletes an account, at 1280 and 390px: its words, and the page's
// afterwards, say it is erased 30 days later.
// The last city and the last zipcode deleted: the focus on the form's field, the
// page not moved. The dictionary's checkbox: by pointer, Space and label, and
// Apply waits for it.
// What ticket 8 moved onto the shared controls, each worked at 1280 and 390px
// with its answers held or made up here: Theme, Strip order and Encryption, one
// segmented control (a press, the arrows and past the end, Enter and Space, a
// held key, the chosen half again; the first two change in another tab too); the
// sidebar's fold and sign out; a network row's Sync and its Confirm and Cancel;
// the public link's copy button; what a blocked record leaves of both; the
// pending card's Publish and Restore; the toast's own two buttons; the strip's
// Copy line; the sortable headers; the sign-in sentence, its field, arrow and
// links; two-step at sign-in, its buttons in the one focus ring, and
// /identity/mfa, its text box in a field's and its links in the buttons', each
// with the box for the saved codes. Two presses count once.
// Every page file, opened and gone through with Tab from its first stop to its
// last: each stop wears the app's focus ring, never the browser's own box. A page
// file the list does not name fails the walk too.
// Scripts held back: the controls already drawn as they will stay, each switch
// on what this browser remembers. 390px: a list and a dialog inside the screen,
// no sideways scroll. No page or console error, and no request a page did not
// mean to send.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { RequestListener } from "node:http";
import { createServer, type Server } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "@node-rs/argon2";
import { build } from "esbuild";
import { generate } from "otplib";
import type { Pool, PoolClient, PoolConfig } from "pg";
import { quoteSchema } from "../../src/infra/db/migrate";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { feedStorageRoot } from "../../src/infra/feed-store/root";
import locations from "../../seed/locations.json";
import { testSchema } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
assert.match(engine, /^(chromium|firefox|webkit)$/);
const port = Number(process.env.SHARED_PORT) || 34593;
const origin = `https://localhost:${port}`;
const password = "Shared components test password";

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
const until = async (probe: () => Promise<boolean>, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await settle(50);
  }
};

// The minimal surface of Playwright (1.64) this walk uses; the module is
// loaded at run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Box = { x: number; y: number; width: number; height: number };
type Locator = {
  first(): Locator;
  nth(index: number): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  getByText(text: string | RegExp, options?: object): Locator;
  filter(options: object): Locator;
  click(options?: object): Promise<void>;
  dblclick(): Promise<void>;
  check(): Promise<void>;
  fill(value: string): Promise<void>;
  focus(): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  isVisible(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  isChecked(): Promise<boolean>;
  allInnerTexts(): Promise<string[]>;
  boundingBox(): Promise<Box | null>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  getAttribute(name: string): Promise<string | null>;
  evaluate<T>(fn: (element: HTMLElement) => T): Promise<T>;
};
type Route = {
  request(): { url(): string; method(): string };
  continue(): Promise<void>;
  fulfill(answer: {
    status: number;
    contentType: string;
    body: string;
  }): Promise<void>;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  clearCookies(): Promise<void>;
  newPage(): Promise<Page>;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Page = {
  goto(url: string, options?: object): Promise<unknown>;
  url(): string;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  getByText(text: string | RegExp, options?: object): Locator;
  locator(selector: string): Locator;
  addInitScript(script: string): Promise<void>;
  keyboard: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    type(t: string): Promise<void>;
  };
  mouse: {
    move(x: number, y: number): Promise<void>;
    click(x: number, y: number): Promise<void>;
    wheel(x: number, y: number): Promise<void>;
  };
  // A string is evaluated as it stands: page code that needs named helpers
  // goes in as a string, because a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string | (() => T)): Promise<T>;
  route(
    url: string | RegExp,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  unroute(url: string | RegExp): Promise<void>;
  waitForURL(url: string, options?: { timeout?: number }): Promise<void>;
  request: {
    post(url: string, options: object): Promise<{ status(): number }>;
  };
  on(event: string, handler: (value: never) => void): void;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  version(): string;
  close(): Promise<void>;
};

// What has the focus: the id a page gave it, or its role and name.
const focused = (page: Page) =>
  page.evaluate<string>(`(() => {
    const at = document.activeElement;
    if (!at || at === document.body) return "nothing";
    if (at.id && !/^(ui-sdk|_r_)/i.test(at.id)) return "#" + at.id;
    const name = at.getAttribute("aria-label") || at.innerText ||
      document.getElementById(at.getAttribute("aria-labelledby"))?.textContent || "";
    return (at.getAttribute("role") || at.tagName.toLowerCase()) + " " + name.trim();
  })()`);
const focusInDialog = (page: Page) =>
  page.evaluate<boolean>(
    `!!document.activeElement?.closest('[role="dialog"]')`,
  );
const noSideScroll = (page: Page) =>
  page.evaluate<boolean>(
    "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
  );

async function main() {
  const load = createRequire(import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "shared-components-"));
  // Every pool of this process, the server's included, reads this walk's
  // schema: the server has no setting for one, on purpose.
  const pg = load("pg") as { Pool: new (config: PoolConfig) => Pool };
  const OriginalPool = pg.Pool;
  const setup = new OriginalPool({ connectionString: database });
  let adminCleanup: PoolClient | undefined;
  let schema: string | undefined;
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
  try {
    const admin = await setup.connect();
    adminCleanup = admin;
    schema = await testSchema(admin, "browser_shared");
    const activeSchema = schema;
    pg.Pool = class extends (OriginalPool as new (config: PoolConfig) => Pool) {
      constructor(config: PoolConfig) {
        super({
          ...config,
          options: `-c search_path=${activeSchema} -c timezone=UTC`,
        });
      }
    } as typeof pg.Pool;

    const row = async <T>(sql: string, values: unknown[] = []) =>
      (await admin.query(sql, values)).rows[0] as T;

    const alpha2 = new Map(locations.countries.map((c) => [c.id, c.alpha2]));
    await admin.query(
      "INSERT INTO countries (code, name) SELECT * FROM unnest($1::text[], $2::text[])",
      [
        locations.countries.map((c) => c.alpha2),
        locations.countries.map((c) => c.name),
      ],
    );
    await admin.query(
      "INSERT INTO subdivisions (country_code, code, name) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])",
      [
        locations.subdivisions.map((s) => alpha2.get(s.countryId)),
        locations.subdivisions.map((s) => s.code),
        locations.subdivisions.map((s) => s.name),
      ],
    );
    await admin.query(
      "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
    );
    const passwordHash = await hash(password, {
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
      outputLen: 32,
    });
    // A verified account, and the cookie of a `full` session of it.
    const account = async (role = "user") => {
      const email = `${randomUUID()}@example.test`;
      const { id } = await row<{ id: string }>(
        `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
         VALUES ($1,$2,'argon2id','active',$3,clock_timestamp(),'email') RETURNING id`,
        [email, passwordHash, role],
      );
      const token = randomBytes(32).toString("base64url");
      await admin.query(
        `INSERT INTO sessions (user_id,token_digest,purpose,auth_version,expires_at,password_verified_at,mfa_verified_at)
         VALUES ($1,$2,'full',1,clock_timestamp() + interval '1 day',clock_timestamp(),clock_timestamp())`,
        [id, createHash("sha256").update(token).digest("hex")],
      );
      return { id, email, token };
    };
    const city = async (user: string, name: string, country = "US") =>
      (
        await row<{ id: string }>(
          "INSERT INTO cities (user_id,country_code,name) VALUES ($1,$2,$3) RETURNING id",
          [user, country, name],
        )
      ).id;
    const zipcode = (user: string, code: string) =>
      admin.query(
        "INSERT INTO zipcodes (user_id,country_code,code) VALUES ($1,'US',$2)",
        [user, code],
      );

    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"),
        "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"],
      { stdio: "ignore" },
    );
    const key = randomBytes(32).toString("base64");
    Object.assign(process.env, {
      NODE_ENV: "production",
      PG_DATABASE_URL: database,
      IDENTITY_ORIGIN: origin,
      IDENTITY_PASSKEY_RP_ID: "localhost",
      IDENTITY_MFA_KEY_ID: "browser",
      IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
      IDENTITY_MAIL_KEY_ID: "browser",
      IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
      DATA_DIR: join(dir, "data"),
      SESSION_SECRET: randomBytes(48).toString("base64"),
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
    await new Promise<void>((resolve) =>
      listening.listen(port, "127.0.0.1", resolve),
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

    // Every write a page sends, and whatever it complains about. `expected`
    // are the answers a step makes up on purpose, which the console also names.
    const writes: string[] = [];
    let expected = false;
    // An address nobody made, a record nobody has, and the public pages while
    // they are closed.
    const unknownRecord = `/manage/asns/${randomUUID()}`;
    const closedGuide = "/guides/what-is-a-geofeed";
    const notThere = [
      ...["/no-such-page", unknownRecord, closedGuide],
      ...["/zh", "/ms/privacy"],
    ];
    // `beside`: another tab of that page's browser, and signed in as it is.
    const open = async (
      token: string | null,
      { width = 1280, height = 900 } = {},
      beside?: Page,
    ) => {
      const context =
        beside?.context() ??
        (await launched.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width, height },
        }));
      context.setDefaultTimeout(10_000);
      if (token)
        await context.addCookies([
          {
            name: "geofeed_pg_session",
            value: token,
            url: origin,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ]);
      const page = await context.newPage();
      // WebKit reports a request that leaving the page cut off as a failed
      // access control check. One to our own origin never goes through such a
      // check, so there it can mean nothing else.
      const cutOff = new RegExp(
        `^/localhost:${port}/\\S* due to access control checks\\.$`,
      );
      page.on("pageerror", (error: Error) => {
        if (engine === "webkit" && cutOff.test(error.message)) return;
        errors.push(`page: ${error.message.slice(0, 300)}`);
      });
      page.on(
        "console",
        (message: {
          type(): string;
          text(): string;
          location(): { url: string };
        }) => {
          if (message.type() !== "error") return;
          const answer = /status of [45]\d\d/.test(message.text());
          // An unpublished feed answers 404, which is what My ASNs asks it; so
          // do the pages that are not there.
          const from = message.location().url;
          const missing =
            /\/geofeed\/f_[^/]+\/geofeed\.csv(\?|$)/.test(from) ||
            notThere.some((path) => from === origin + path);
          if (answer && (expected || missing)) return;
          errors.push(
            `console: ${message.text().slice(0, 300)} (${message.location().url}, on ${page.url()})`,
          );
        },
      );
      page.on("request", (request: { method(): string; url(): string }) => {
        if (request.method() !== "GET")
          writes.push(new URL(request.url()).pathname);
      });
      return page;
    };
    const button = (page: Page, name: string | RegExp) =>
      page.getByRole("button", { name, exact: true });
    // What the pointer reads over an icon button: the `title` of the layer that
    // covers it (`IconButton`).
    const hintOf = (one: Locator) =>
      one.locator(":scope > span[aria-hidden][title]").getAttribute("title");
    // And that layer does cover it, though only the button's flex box puts it there.
    const covered = async (one: Locator) => {
      const apart = await one.evaluate((button) => {
        const own = button.getBoundingClientRect();
        const layer = button.lastElementChild!.getBoundingClientRect();
        return (["left", "top", "right", "bottom"] as const).map(
          (side) => layer[side] - own[side],
        );
      });
      assert.ok(
        apart.every((by) => Math.abs(by) < 0.1),
        `an icon button's layer is off by ${apart.join(", ")}px`,
      );
    };
    // UI SDK keeps a closed list in the page, hidden, once it has been opened:
    // roles skip it, and `:popover-open` is the one on screen.
    const lists = (page: Page) => page.getByRole("listbox");
    const highlighted = (page: Page) =>
      page.locator(':popover-open [role="option"][data-highlighted]');
    // Pages hydrate after they show: a select answers from then on.
    const ready = async (page: Page, trigger: string | Locator) => {
      const one = typeof trigger === "string" ? page.locator(trigger) : trigger;
      await one.waitFor();
      assert.ok(
        await until(async () => {
          if (await one.isDisabled()) return false;
          return one.evaluate((element) =>
            Object.keys(element).some((key) => key.startsWith("__reactProps")),
          );
        }, 10_000),
        `${trigger} never became usable`,
      );
    };
    const openList = async (page: Page, trigger: string) => {
      await page.locator(trigger).click();
      await lists(page).waitFor();
    };
    const closed = (page: Page) =>
      until(async () => (await lists(page).count()) === 0);

    /* ---- Sign-in: password plus authenticator ---- */
    await step("sign-in", async () => {
      const person = await account();
      const page = await open(null);
      try {
        const answer = await page.request.post(`${origin}/api/identity/login`, {
          headers: { Origin: origin },
          data: { email: person.email, password },
        });
        assert.equal(answer.status(), 200);
        await page.goto(`${origin}/identity/mfa`);
        const startMfa = button(page, "Set up an authenticator app");
        await startMfa.waitFor();
        let releaseBegin = () => {};
        const beginHeld = new Promise<void>(
          (resolve) => (releaseBegin = resolve),
        );
        let beginContinued = () => {};
        const beginDone = new Promise<void>(
          (resolve) => (beginContinued = resolve),
        );
        let beginSeen = false;
        let asyncButtonQuiet = false;
        await page.route(/\/api\/identity\/mfa\/begin$/, async (route) => {
          beginSeen = true;
          await beginHeld;
          try {
            await route.continue();
          } finally {
            beginContinued();
          }
        });
        try {
          await startMfa.click();
          const arrived = await until(async () => beginSeen);
          const pendingAttr = await startMfa.getAttribute("data-pending");
          const busyAttr = await startMfa.getAttribute("aria-busy");
          asyncButtonQuiet =
            arrived && pendingAttr === null && busyAttr === null;
        } finally {
          releaseBegin();
          if (beginSeen) await beginDone;
          await page.unroute(/\/api\/identity\/mfa\/begin$/);
        }
        check(
          "an async Button click does not trigger UI SDK pending or aria-busy state",
          asyncButtonQuiet,
        );
        const secret = new URL(
          await page
            .getByLabel("Authenticator setup", { exact: true })
            .inputValue(),
        ).searchParams.get("secret");
        assert.ok(secret);
        // Codes count 30-second steps and each works once: the two used here are
        // the last step's and this one's, with room to spare before the next.
        const left = 30_000 - (Date.now() % 30_000);
        if (left < 15_000) await settle(left + 200);
        const code = (offset: number) =>
          generate({
            secret,
            epoch: Math.floor(Date.now() / 30000) * 30 + offset * 30,
            algorithm: "sha1",
            digits: 6,
            period: 30,
          });
        const verify = button(page, "Verify");
        const waits = await verify.isDisabled();
        await page
          .getByLabel("I saved my recovery codes", { exact: true })
          .check();
        const first = await code(-1);
        const digits = page.getByLabel("Six-digit authenticator code", {
          exact: true,
        });
        writes.length = 0;
        // Six digits submit themselves, so three show what the button does: it
        // submits the form, and the browser finds the field invalid.
        await digits.evaluate((element) =>
          element.addEventListener("invalid", () =>
            element.setAttribute("data-refused", ""),
          ),
        );
        await digits.fill("000");
        await verify.click();
        const refused = await until(
          async () => (await digits.getAttribute("data-refused")) !== null,
        );
        const early = writes.length;
        await digits.fill(first);
        await page.waitForURL(`${origin}/app`);
        check(
          "Verify waits for the box, then submits the form; three digits are refused and six set up the authenticator",
          waits && refused && early === 0,
          { waits, refused, early },
        );

        await page.context().clearCookies();
        await page.goto(`${origin}/identity/login`);
        await ready(page, "#login-email");
        await page.locator("#login-email").fill(person.email);
        await page.locator("#login-password").fill(password);
        await page.keyboard.press("Enter");
        await page.locator("#login-mfa-code").waitFor();
        await page.locator("#login-mfa-code").fill(await code(0));
        await page.waitForURL(`${origin}/app`);
        check("the password and a code sign in", true);
      } finally {
        await page.context().close();
      }
    });

    /* ---- Select, and the forms around it ---- */
    const owner = await account();
    for (let i = 1; i <= 30; i++) {
      const n = String(i).padStart(2, "0");
      await city(owner.id, `Town ${n}`);
    }
    await step("select", async () => {
      const page = await open(owner.token);
      try {
        await page.goto(`${origin}/manage/locations`);
      const country = "#city-country";
      await ready(page, country);
      const field = page.locator(country);
      const placeholder = await field.innerText();
      writes.length = 0;

      await field.focus();
      for (const letter of ["k", "H", "5"]) await page.keyboard.press(letter);
      await settle(200);
      check(
        "typing on a closed select changes nothing and opens nothing",
        (await field.innerText()) === placeholder &&
          (await lists(page).count()) === 0,
        await field.innerText(),
      );
      await page.keyboard.press("Space");
      await lists(page).waitFor();
      check(
        "Space opens it, the focus in the search box",
        (await field.getAttribute("aria-expanded")) === "true" &&
          (await until(async () => (await focused(page)).endsWith("Search"))),
        await focused(page),
      );
      check(
        "the trigger is a combobox and the list a listbox, both named by the label",
        (await page
          .getByRole("combobox", { name: "Country or region", exact: true })
          .count()) >= 1 &&
          (await page
            .getByRole("listbox", { name: "Country or region", exact: true })
            .count()) === 1,
      );
      await page.keyboard.type("HK");
      await until(
        async () =>
          (await highlighted(page).allInnerTexts()).join() === "Hong Kong",
      );
      const found = await highlighted(page).allInnerTexts();
      await page.keyboard.press("Enter");
      await closed(page);
      check(
        "HK highlights Hong Kong, Enter chooses it, and the focus is back on the field",
        found.join() === "Hong Kong" &&
          (await field.innerText()) === "Hong Kong" &&
          (await focused(page)) === country,
        { found, focus: await focused(page) },
      );

      await ready(page, "#city-subdivision");
      await openList(page, "#city-subdivision");
      const offered = await page.getByRole("option").allInnerTexts();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await closed(page);
      const subdivision = await page.locator("#city-subdivision").innerText();
      check(
        "a retired code is not offered, and the arrows with Enter choose a subdivision",
        !offered.some((name) => name.includes("retired")) &&
          subdivision === offered[1],
        { subdivision, offered: offered.length },
      );
      await openList(page, country);
      const opened = await highlighted(page).allInnerTexts();
      const chosen = await page
        .locator(':popover-open [role="option"][aria-selected="true"]')
        .allInnerTexts();
      await page.keyboard.press("Enter");
      await closed(page);
      check(
        "the list opens on the chosen row; taking it again closes and clears nothing below",
        opened.join() === "Hong Kong" &&
          chosen.join() === "Hong Kong" &&
          (await page.locator("#city-subdivision").innerText()) === subdivision,
        { opened, chosen },
      );

      await openList(page, country);
      await page.keyboard.type("zzz");
      const empty = await until(
        async () => await page.getByText("No matches.").isVisible(),
      );
      await page.keyboard.press("Enter");
      await settle(200);
      const stayed = await lists(page).count();
      await page.keyboard.press("Escape");
      await closed(page);
      check(
        "no match: it says so, Enter keeps the list open, and Escape closes it on the same value",
        empty &&
          stayed === 1 &&
          (await field.innerText()) === "Hong Kong" &&
          (await focused(page)) === country,
        { empty, stayed },
      );

      // What the window's own blur does, in the order a browser does it: the
      // focused element stays the page's, so nothing else tells the list.
      await openList(page, country);
      await page.keyboard.type("hong");
      await until(
        async () =>
          (await highlighted(page).allInnerTexts()).join() === "Hong Kong",
      );
      await page.evaluate(`(() => {
        const at = document.activeElement;
        at.dispatchEvent(new FocusEvent("blur"));
        at.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        window.dispatchEvent(new FocusEvent("blur"));
      })()`);
      await settle(300);
      const away = {
        open: await lists(page).count(),
        search: await page
          .getByRole("combobox", { name: "Search", exact: true })
          .inputValue()
          .catch(() => "gone"),
        focus: await focused(page),
        row: (await highlighted(page).allInnerTexts()).join(),
      };
      await page.keyboard.press("Escape");
      check(
        "another window taking over leaves the list open with its search, its row and the focus, and Escape still closes it",
        away.open === 1 &&
          away.search === "hong" &&
          away.focus.endsWith("Search") &&
          away.row === "Hong Kong" &&
          (await closed(page)) &&
          (await focused(page)) === country,
        away,
      );

      // Autofill writes the hidden field a form would read, and the browser
      // sends a trusted change. Typing there does the same, once the field's
      // own focus handler is kept from passing the focus on.
      await page.evaluate(
        `window.addEventListener("focus", (event) => {
          if (event.target === document.querySelector(":has(> ${country}) > textarea")) event.stopPropagation();
        }, true)`,
      );
      await page.evaluate(`(() => {
        const field = document.querySelector(":has(> ${country}) > textarea");
        field.addEventListener("change", (event) => { window.__filled ??= event.isTrusted + " " + field.value; }, true);
        field.focus();
        field.select();
      })()`);
      await page.keyboard.type("US");
      await page.evaluate("document.activeElement.blur()");
      await settle(300);
      const filled = await page.evaluate<string>("window.__filled");
      check(
        "autofill writing the hidden field changes nothing, here or below",
        filled === "true US" &&
          (await field.innerText()) === "Hong Kong" &&
          (await page.locator("#city-subdivision").innerText()) === subdivision,
        { filled, now: await field.innerText() },
      );

      await openList(page, country);
      const fresh = await page
        .getByRole("combobox", { name: "Search", exact: true })
        .inputValue();
      await page.keyboard.press("Tab");
      await closed(page);
      check(
        "reopened, the search is empty; Tab closes the list and goes on to the next field",
        fresh === "" && (await focused(page)) === "#city-subdivision",
        { fresh, focus: await focused(page) },
      );
      check("no list ever sent a request", writes.length === 0, writes);

      // Not modal: the wheel moves the page, and the list keeps its place.
      await openList(page, country);
      const gap = async () => {
        const at = await field.boundingBox();
        const list = await page
          .locator(".ledger-settle:popover-open")
          .boundingBox();
        assert.ok(at && list);
        return Math.round((list.y - at.y - at.height) * 10) / 10;
      };
      const before = await gap();
      await page.mouse.move(900, 600);
      await page.mouse.wheel(0, 120);
      const moved = await until(
        async () => (await page.evaluate<number>("scrollY")) > 60,
      );
      const follows = await until(async () => (await gap()) === before);
      check(
        "the page scrolls while the list is open, and the list stays by its field",
        moved && follows && (await lists(page).count()) === 1,
        { moved, before, after: await gap() },
      );
      await page.evaluate("scrollTo(0, 0)");
      await button(page, "Add zipcode").click();
      const answered = await until(
        async () =>
          await page
            .getByText("Choose a country or region and enter a zipcode.")
            .isVisible(),
      );
      check(
        "a press on a button beside the list closes the list and still works",
        answered && (await closed(page)),
      );

      // The form around them, by the button and by Enter.
      const posts = () =>
        writes.filter((path) => path === "/api/manage/cities").length;
      writes.length = 0;
      await page.locator("#city-name").fill("Added by button");
      await button(page, "Add city").click();
      const one = await until(
        async () =>
          await page.getByText("Added by button added.").first().isVisible(),
      );
      const byButton = posts();
      await until(async () => !(await page.locator("#city-name").isDisabled()));
      await page.locator("#city-name").fill("Added by Enter");
      await page.keyboard.press("Enter");
      const two = await until(
        async () =>
          await page.getByText("Added by Enter added.").first().isVisible(),
      );
      check(
        "a form is submitted once by its button and once by Enter",
        one && two && byButton === 1 && posts() === 2,
        { byButton, all: posts() },
      );

      // Short non-searchable select (<= 8 options): #zip-city holds only the
      // two HK cities just added under `subdivision`. Wait for the second
      // city's `refreshCities()` before opening the zipcode form.
      await until(async () => !(await page.locator("#city-name").isDisabled()));
      await openList(page, "#zip-country");
      await until(async () => (await focused(page)).endsWith("Search"));
      await page.keyboard.type("HK");
      await until(
        async () =>
          (await highlighted(page).allInnerTexts()).join() === "Hong Kong",
      );
      await page.keyboard.press("Enter");
      await closed(page);
      await ready(page, "#zip-subdivision");
      await openList(page, "#zip-subdivision");
      await until(async () => (await focused(page)).endsWith("Search"));
      await page.keyboard.type("HCW");
      await until(
        async () =>
          (await highlighted(page).allInnerTexts()).join() === subdivision,
      );
      await page.keyboard.press("Enter");
      await closed(page);
      await ready(page, "#zip-city");
      const zipCity = page.locator("#zip-city");
      await zipCity.focus();
      await page.keyboard.press("Space");
      await lists(page).waitFor();
      const shortNoSearch =
        (await page
          .getByRole("combobox", { name: "Search", exact: true })
          .count()) === 0;
      const shortFocusByKey = await until(async () =>
        page.evaluate<boolean>(
          `document.activeElement?.getAttribute("role") === "option"`,
        ),
      );
      await page.keyboard.press("Escape");
      await closed(page);
      await openList(page, "#zip-city");
      const shortFocusByPointer = await until(async () =>
        page.evaluate<boolean>(
          `document.activeElement?.getAttribute("role") === "option"`,
        ),
      );
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await closed(page);
      const shortPicked = await zipCity.innerText();
      check(
        "a short select has no search box, focuses an option on keyboard or pointer open, and chooses with arrows + Enter",
        shortNoSearch &&
          shortFocusByKey &&
          shortFocusByPointer &&
          (shortPicked === "Added by button" ||
            shortPicked === "Added by Enter") &&
          (await focused(page)) === "#zip-city",
        {
          shortNoSearch,
          shortFocusByKey,
          shortFocusByPointer,
          shortPicked,
          focus: await focused(page),
        },
      );
      } finally {
        await page.context().close();
      }
    });

    await step("a stored retired code", async () => {
      const record = await row<{ id: string }>(
        "INSERT INTO user_asns (user_id,as_number) VALUES ($1,64510) RETURNING id",
        [owner.id],
      );
      await admin.query(
        `INSERT INTO prefixes (user_id,user_asn_id,canonical_cidr,route_active,country_code,subdivision_code)
         VALUES ($1,$2,'198.18.1.0/24',true,'HK','NKT')`,
        [owner.id, record.id],
      );
      const page = await open(owner.token, { width: 390, height: 844 });
      try {
        await page.goto(`${origin}/manage/asns/${record.id}`);
        await button(page, /^Edit/).first().click();
        const field = page.locator('[id$="-subdivision"]');
        await field.waitFor();
        await until(async () => !(await field.isDisabled()));
        // A field this narrow cannot hold the name: the name gives way.
        await field.evaluate((element) => {
          element.parentElement!.style.width = "150px";
        });
        const shape = await field.evaluate((element) => {
          const [name, mark] = element.querySelector("span")!
            .children as unknown as HTMLElement[];
          return {
            cut: name.scrollWidth > name.clientWidth,
            mark: mark.scrollWidth <= mark.clientWidth && mark.innerText,
            text: element.innerText.replace(/\s+/g, " "),
          };
        });
        await field.click();
        await lists(page).waitFor();
        const at = (await highlighted(page).allInnerTexts())
          .join()
          .replace(/\s+/g, " ");
        const box = await page
          .locator(".ledger-settle:popover-open")
          .boundingBox();
        check(
          "a stored retired code opens highlighted, marked; only its name is cut",
          /retired$/.test(at) &&
            /retired$/.test(shape.text) &&
            shape.cut &&
            /retired/.test(String(shape.mark)),
          { at, shape },
        );
        check(
          "at 390px the list is inside the screen, with no sideways scroll",
          !!box &&
            box.x >= 0 &&
            box.x + box.width <= 390 &&
            box.y >= 0 &&
            box.y + box.height <= 844 &&
            (await noSideScroll(page)),
          box,
        );
        await page.keyboard.press("Enter");
        await closed(page);
        check(
          "taking it again keeps it",
          (await field.innerText()).includes("retired"),
        );
      } finally {
        await page.context().close();
      }
    });

    // The strip itself is written by hand; what its card holds is shared.
    await step("overview", async () => {
      const page = await open(owner.token);
      try {
        await page.goto(`${origin}/app`);
        const strip = page.getByRole("group", { name: /^AS64510 address space/ });
        await strip.waitFor();
        const copy = button(page, "Copy line");
        const gone = () => until(async () => (await copy.count()) === 0);
        // Until the page answers, a key does nothing: try again.
        const byKey = await until(async () => {
          await strip.focus();
          await page.keyboard.press("Home");
          await page.keyboard.press("Enter");
          return until(() => copy.isVisible(), 500);
        }, 10_000);
        await page.keyboard.press("Escape");
        const back =
          (await gone()) &&
          (await strip.evaluate((element) => element === document.activeElement));
        const at = await strip.boundingBox();
        assert.ok(at);
        await page.mouse.click(at.x + at.width / 2, at.y + 16);
        const byPress = await until(() => copy.isVisible());
        await page.keyboard.press("Escape");
        check(
          "on Overview a block of the strip opens its card by Enter and by a press, and Escape closes it",
          byKey && back && byPress && (await gone()),
          { byKey, back, byPress },
        );
      } finally {
        await page.context().close();
      }
    });

    /* ---- The account page's form ---- */
    await step("account", async () => {
      const person = await account();
      const page = await open(person.token);
      try {
        await page.goto(`${origin}/account`);
        const toggle = page.locator('button[aria-label="Change password"]');
        const form = page.getByRole("form", { name: "Change password" });
        const current = form.getByLabel("Current password", { exact: true });
        const fresh = form.getByLabel("New password", { exact: true });
        const submit = form.getByRole("button", {
          name: "Change password",
          exact: true,
        });
        const says = (text: string) =>
          until(() => page.getByText(text, { exact: true }).isVisible());
        const show = () =>
          until(async () => {
            if ((await toggle.getAttribute("aria-expanded")) !== "true")
              await toggle.click();
            return until(
              () => current.evaluate((e) => e === document.activeElement),
              500,
            );
          }, 10_000);
        await toggle.waitFor();
        writes.length = 0;
        const shown = await show();
        await page
          .locator("label")
          .filter({ hasText: /^New password$/ })
          .click();
        const named = await fresh.evaluate((e) => e === document.activeElement);
        const next = `${password} 2`;

        await current.fill(password);
        await fresh.fill("too short");
        await page.keyboard.press("Enter");
        const short = await says(
          "Use 12–128 characters for your new password.",
        );
        const unsent = writes.length;
        let wrong = false;
        let kept = false;
        expected = true;
        try {
          await current.fill("not the password");
          await fresh.fill(next);
          await submit.click();
          wrong = await says(
            "Your current password didn't match. Nothing changed.",
          );
          kept = await until(() =>
            current.evaluate((e) => e === document.activeElement),
          );
        } finally {
          expected = false;
        }
        check(
          "on /account Change opens on its first field, a label leads to its own, and a refusal by Enter or by the button says why and keeps the form",
          shown && named && short && unsent === 0 && wrong && kept,
          { shown, named, short, unsent, wrong, kept },
        );

        await current.fill(password);
        await fresh.fill(next);
        await fresh.focus();
        await page.keyboard.press("Enter");
        const byEnter =
          (await says("Password changed.")) &&
          (await until(async () => (await form.count()) === 0));
        const again = await show();
        await current.fill(next);
        await fresh.fill(password);
        await submit.click();
        const byButton =
          (await says("Password changed.")) &&
          (await until(async () => (await form.count()) === 0)) &&
          (await until(() =>
            toggle.evaluate((e) => e === document.activeElement),
          ));
        const sent = writes.filter(
          (path) => path === "/api/identity/change-password",
        ).length;
        check(
          "the password changes by Enter and by the button, one request each, and the focus is back on Change",
          byEnter && again && byButton && sent === 3,
          { byEnter, again, byButton, sent },
        );
      } finally {
        await page.context().close();
      }
    });

    /* ---- Dialogs ---- */
    // One dialog from end to end: at rest, with its request held, after a
    // failure, after success.
    const dialog = async (
      page: Page,
      {
        label,
        opener,
        title,
        submit,
        path,
        fields = {},
        done,
        returns = true,
        focusAfter,
      }: {
        label: string;
        opener: () => Locator;
        title: string | RegExp;
        submit: string;
        path: RegExp;
        fields?: Record<string, string>;
        done: () => Promise<boolean>;
        /** The button that opened it is still there after success. */
        returns?: boolean;
        /** Optional focus assertion when `returns` is false. */
        focusAfter?: () => Promise<boolean>;
      },
    ) => {
      const box = page.getByRole("dialog", { name: title });
      // Without its name: a closing dialog may lose that before it has faded.
      const gone = () =>
        until(async () => (await page.getByRole("dialog").count()) === 0);
      const show = async () => {
        await opener().click();
        await box.waitFor();
        await settle(250);
      };
      const back = () =>
        until(async () =>
          opener().evaluate((element) => element === document.activeElement),
        );

      const mainHeightBefore = await page.evaluate<number>(
        `document.querySelector("main")?.getBoundingClientRect().height ?? 0`,
      );
      await show();
      const inBody = await box.evaluate(
        (element) => element.parentElement === document.body,
      );
      const mainHeightOpen = await page.evaluate<number>(
        `document.querySelector("main")?.getBoundingClientRect().height ?? 0`,
      );
      const entered = await focusInDialog(page);
      let kept = true;
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press(i < 4 ? "Tab" : "Shift+Tab");
        kept &&= await focusInDialog(page);
      }
      const ways: Record<string, boolean> = {};
      const leave = async (way: string, act: () => Promise<void>) => {
        if ((await box.count()) === 0) await show();
        await act();
        ways[way] = (await gone()) && (await back());
      };
      await leave("Escape", () => page.keyboard.press("Escape"));
      await leave("outside", () => page.mouse.click(5, 450));
      await leave("close button", () =>
        box.getByRole("button", { name: "Close", exact: true }).click(),
      );
      await leave("Cancel", () =>
        box.getByRole("button", { name: "Cancel", exact: true }).click(),
      );
      check(
        `${label}: mounted in body without shifting main; the focus goes in and stays in; Escape, outside, close and Cancel close it and give it back`,
        inBody &&
          Math.abs(mainHeightOpen - mainHeightBefore) < 0.5 &&
          entered &&
          kept &&
          Object.values(ways).every(Boolean),
        {
          inBody,
          mainHeightBefore,
          mainHeightOpen,
          entered,
          kept,
          ways,
        },
      );

      await show();
      for (const [id, value] of Object.entries(fields))
        await page.locator(`#${id}`).fill(value);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let requests = 0;
      let busy = false;
      let closeDisabled = false;
      let once = 0;
      let told = false;
      let values: string[] = [];
      await page.route(path, async (route) => {
        requests += 1;
        await held;
        await route
          .fulfill({
            status: 503,
            contentType: "application/json",
            body: "{}",
          })
          .catch(() => undefined);
      });
      expected = true;
      try {
        await box.getByRole("button", { name: submit, exact: true }).click();
        await until(async () => requests === 1);
        const closeButton = box.getByRole("button", {
          name: "Close",
          exact: true,
        });
        closeDisabled = await closeButton.isDisabled();
        // Chromium lets a page refuse Escape once and then closes a native
        // dialog all the same, so it is pressed often.
        for (let i = 0; i < 4; i++) await page.keyboard.press("Escape");
        await page.mouse.click(5, 450);
        await closeButton.click({ force: true });
        for (const key of ["Escape", "Enter", "Escape", "Enter", "Escape"])
          await page.keyboard.press(key);
        await settle(300);
        busy = await box.isVisible();
        once = requests;
        release();
        told = await until(
          async () =>
            !(await box
              .getByRole("button", { name: submit, exact: true })
              .isDisabled()),
        );
        values = await Promise.all(
          Object.keys(fields).map((id) => page.locator(`#${id}`).inputValue()),
        );
        await settle(250);
      } finally {
        release();
        await page.unroute(path);
        expected = false;
      }
      check(
        `${label}: nothing closes or resubmits it while its request runs, and a failure leaves it open as it was`,
        busy &&
          closeDisabled &&
          once === 1 &&
          told &&
          (await box.isVisible()) &&
          values.join() === Object.values(fields).join(),
        { busy, closeDisabled, once, told, values },
      );
      writes.length = 0;
      await box.getByRole("button", { name: submit, exact: true }).click();
      const ended = (await gone()) && (await until(done));
      const focusOk = focusAfter
        ? await focusAfter()
        : !returns || (await back());
      check(
        `${label}: success closes it`,
        ended &&
          writes.filter((sent) => path.test(sent)).length === 1 &&
          focusOk,
        { ended, writes, focus: await focused(page) },
      );
    };
    const count = async (sql: string, values: unknown[]) =>
      Number((await row<{ n: string }>(sql, values)).n);

    await step("the owner's dialogs", async () => {
      const page = await open(owner.token);
      try {
        await page.goto(`${origin}/manage/locations`);
        await ready(page, "#city-country");
        const first = button(page, /^Delete/).first();
        const name = await first.getAttribute("aria-label");
        const cities = "SELECT count(*) AS n FROM cities WHERE user_id = $1";
        const had = await count(cities, [owner.id]);
        await dialog(page, {
          label: "a city",
          opener: () => first,
          title: /^Delete city /,
          submit: "Delete city",
          path: /\/api\/manage\/cities\/[^/]+\/delete$/,
          done: async () => (await count(cities, [owner.id])) === had - 1,
        });
        check(
          "the focus went on to the next city's button",
          (await first.getAttribute("aria-label")) !== name,
          { was: name, now: await first.getAttribute("aria-label") },
        );
        await page.goto(`${origin}/manage/asns`);
        const remove = button(page, /^Delete/).first();
        await remove.waitFor();
        await settle(500);
        const prefixesLink = page
          .getByRole("link", { name: "Prefixes", exact: true })
          .first();
        const versionsLink = page
          .getByRole("link", { name: "Versions", exact: true })
          .first();
        const prefixesHref = await prefixesLink.getAttribute("href");
        const versionsHref = await versionsLink.getAttribute("href");
        const linkTypes = [
          await prefixesLink.getAttribute("type"),
          await versionsLink.getAttribute("type"),
        ];
        await prefixesLink.click();
        await page.waitForURL(`${origin}${prefixesHref}`);
        check(
          "ASN Prefixes and Versions are plain links without type='button' and navigate",
          Boolean(prefixesHref && /^\/manage\/asns\/[^/]+$/.test(prefixesHref)) &&
            Boolean(
              versionsHref &&
                versionsHref === `${prefixesHref}/versions`,
            ) &&
            linkTypes.every((type) => type === null) &&
            page.url() === `${origin}${prefixesHref}`,
          { prefixesHref, versionsHref, linkTypes, url: page.url() },
        );
        await page.goto(`${origin}/manage/asns`);
        await remove.waitFor();
        await settle(500);
        await dialog(page, {
          label: "an ASN record",
          opener: () => remove,
          title: "Delete AS64510",
          submit: "Delete record",
          path: /\/api\/manage\/asns\/[^/]+\/delete$/,
          done: async () =>
            (await count(
              "SELECT count(*) AS n FROM user_asns WHERE user_id = $1 AND deleted_at IS NULL",
              [owner.id],
            )) === 0,
          returns: false,
        });
      } finally {
        await page.context().close();
      }
    });

    await step("the administrator's dialogs", async () => {
      const operator = await account("platform_admin");
      const target = await account();
      for (const asNumber of [64511, 64512])
        await admin.query(
          "INSERT INTO user_asns (user_id,as_number) VALUES ($1,$2)",
          [target.id, asNumber],
        );
      const page = await open(operator.token);
      try {
        await page.goto(`${origin}/admin/users`);
        await page.locator("tr").filter({ hasText: target.email }).waitFor();
        await page
          .locator("tr")
          .filter({ hasText: target.email })
          .getByRole("button", { name: "Inspect" })
          .click();
        const record = page.locator("tr").filter({ hasText: "AS64511" });
        await record.waitFor();
        const status = async () =>
          (
            await row<{ status: string }>(
              "SELECT status FROM users WHERE id = $1",
              [target.id],
            )
          ).status;
        const blocked = async () =>
          count(
            "SELECT count(*) AS n FROM user_asns WHERE user_id = $1 AND moderation_block",
            [target.id],
          );
        const open1 = (name: string) => () => button(page, name);
        await dialog(page, {
          label: "block a record",
          opener: () => record.getByRole("button", { name: "Block" }),
          title: "Block AS64511",
          submit: "Block record",
          path: /\/asns\/[^/]+\/block$/,
          done: async () => (await blocked()) === 1,
          returns: false,
        });
        await dialog(page, {
          label: "delete a record",
          opener: () => record.getByRole("button", { name: "Delete" }),
          title: "Delete AS64511",
          submit: "Delete record",
          path: /\/asns\/[^/]+\/delete$/,
          done: async () =>
            (await count(
              "SELECT count(*) AS n FROM user_asns WHERE user_id = $1 AND deleted_at IS NULL",
              [target.id],
            )) === 1,
          returns: false,
        });
        await dialog(page, {
          label: "reset two-step",
          opener: open1("Reset MFA"),
          title: "Reset two-step verification",
          submit: "Reset MFA",
          path: /\/mfa-reset$/,
          fields: {
            "mfa-reset-reason": "Lost phone",
            "mfa-reset-verification": "Called back",
          },
          done: async () =>
            await page
              .getByText(/^Two-step verification was reset and audited/)
              .isVisible(),
        });
        await dialog(page, {
          label: "disable an account",
          opener: open1("Disable account"),
          title: "Disable this account",
          submit: "Disable account",
          path: /\/disable$/,
          done: async () => (await status()) === "disabled",
          returns: false,
        });
        await dialog(page, {
          label: "enable an account",
          opener: open1("Enable account"),
          title: "Enable this account",
          submit: "Enable account",
          path: /\/enable$/,
          done: async () => (await status()) === "active",
          returns: false,
        });
        await dialog(page, {
          label: "delete an account",
          opener: open1("Delete account"),
          title: "Delete this account",
          submit: "Delete account",
          path: new RegExp(`/users/${target.id}/delete$`),
          done: async () =>
            (await page
              .locator("tr")
              .filter({ hasText: target.email })
              .count()) === 0,
          returns: false,
          focusAfter: () =>
            until(async () => (await focused(page)) === "#user-search"),
        });
      } finally {
        await page.context().close();
      }
    });

    await step("the words around deleting an account", async () => {
      const operator = await account("platform_admin");
      for (const width of [1280, 390]) {
        const target = await account();
        const page = await open(operator.token, { width, height: 844 });
        try {
          await page.goto(`${origin}/admin/users`);
          await page
            .locator("tr")
            .filter({ hasText: target.email })
            .getByRole("button", { name: "Inspect" })
            .click();
          await button(page, "Delete account").click();
          const box = page.getByRole("dialog", { name: "Delete this account" });
          await box.waitFor();
          await settle(250);
          const shown = (from: Page | Locator, words: string) =>
            until(() => from.getByText(words, { exact: true }).isVisible());
          const before = [
            await shown(
              box,
              "Its public links and AS number addresses stop working at once, and every session is signed out. After 30 days the account and everything in it is erased. It cannot be restored. To only block this person, use Disable account instead.",
            ),
            await shown(
              box,
              "The deletion is recorded with your account and the time. You cannot delete your own account.",
            ),
          ];
          const at = await box.boundingBox();
          const inside =
            !!at &&
            at.x >= 0 &&
            at.x + at.width <= width + 0.5 &&
            at.y >= 0 &&
            at.y + at.height <= 844.5 &&
            (await noSideScroll(page));
          await box
            .getByRole("button", { name: "Delete account", exact: true })
            .click();
          const result =
            "Account deleted. Its public links and AS number addresses no longer work, and every session was signed out. After 30 days the account and everything in it is erased; it cannot be restored.";
          const after = await shown(page, result);
          check(
            `at ${width}px the dialog says what stops now and what is erased after 30 days, and the page says it once more when it is done`,
            before.every(Boolean) &&
              inside &&
              after &&
              (await noSideScroll(page)),
            { before, at, after },
          );
          const [search, line, list] = await Promise.all(
            [
              page.locator("#user-search"),
              page.getByText(result, { exact: true }),
              page.locator("main table").first(),
            ].map((part) => part.boundingBox()),
          );
          check(
            `at ${width}px what it says afterwards covers neither the search nor the list`,
            !!search &&
              !!line &&
              !!list &&
              search.y + search.height <= line.y &&
              line.y + line.height <= list.y,
            { search, line, list },
          );
        } finally {
          await page.context().close();
        }
      }
    });

    await step("the last entry", async () => {
      for (const kind of ["city", "zipcode"] as const) {
        const person = await account();
        for (let i = 10; i < 45; i++)
          if (kind === "city") await zipcode(person.id, `100${i}`);
          else await city(person.id, `Town ${i}`);
        if (kind === "city") await city(person.id, "Lastville");
        else await zipcode(person.id, "99999");
        const name = kind === "city" ? "Lastville" : "99999";
        const page = await open(person.token, { height: 620 });
        try {
          await page.goto(`${origin}/manage/locations`);
          await ready(page, "#city-country");
          await page.evaluate("scrollTo(0, 130)");
          await page
            .locator("tr")
            .filter({ hasText: name })
            .getByRole("button")
            .click();
          const box = page.getByRole("dialog");
          await box.waitFor();
          await settle(250);
          const before = await page.evaluate<number>("scrollY");
          await box
            .getByRole("button", { name: `Delete ${kind}`, exact: true })
            .click();
          await until(async () => (await box.count()) === 0);
          const field = kind === "city" ? "#city-name" : "#zip-code";
          const there = await until(
            async () => (await focused(page)) === field,
          );
          await settle(300);
          const after = await page.evaluate<number>("scrollY");
          check(
            `the last ${kind} deleted: the focus is on ${field} and the page has not moved`,
            there && before === 130 && after === before,
            { focus: await focused(page), before, after },
          );
        } finally {
          await page.context().close();
        }
      }
    });

    /* ---- The checkbox ---- */
    await step("the checkbox", async () => {
      const operator = await account("platform_admin");
      const page = await open(operator.token);
      try {
        await page.route(/\/api\/admin\/dictionary\/check$/, (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              code: 0,
              data: {
                check: {
                  version: "9.9.9",
                  digest: "0".repeat(64),
                  upToDate: false,
                  needsConfirmation: true,
                  countries: {
                    added: [],
                    renamed: [],
                    retired: [
                      {
                        code: "BV",
                        name: "Bouvet Island",
                        prefixes: 0,
                        routed: 0,
                        cities: 0,
                        zipcodes: 0,
                      },
                    ],
                    restored: [],
                  },
                  subdivisions: { added: [], retired: [], restored: [] },
                  affected: { records: 0, owners: 0 },
                },
              },
            }),
          }),
        );
        await page.goto(`${origin}/admin/dictionary`);
        const find = button(page, "Check for updates");
        await find.waitFor();
        await settle(500);
        await find.click();
        const tick = page.getByRole("checkbox", {
          name: "I've checked the list.",
        });
        const apply = button(page, "Apply iso-codes 9.9.9");
        await tick.waitFor();
        const look = () =>
          tick.evaluate((element) => ({
            bg: getComputedStyle(element).backgroundColor,
            svgs: element.querySelectorAll("svg").length,
          }));
        const state = async () =>
          `${(await tick.isChecked()) ? "ticked" : "empty"}, Apply ${(await apply.isDisabled()) ? "waits" : "ready"}`;
        const uncheckedLook = await look();
        const seen = [await state()];
        await tick.click();
        seen.push(await state());
        const checkedLook = await look();
        await tick.focus();
        await page.keyboard.press("Space");
        seen.push(await state());
        await page.getByText("I've checked the list.", { exact: true }).click();
        seen.push(await state());
        const note = await tick.evaluate(
          (element) =>
            document.getElementById(
              element.getAttribute("aria-describedby") ?? "",
            )?.innerText ?? "",
        );
        check(
          "the checkbox is ticked by pointer, Space and label, paints its checked mark, Apply follows it, and its note describes it",
          seen.join("; ") ===
            "empty, Apply waits; ticked, Apply ready; empty, Apply waits; ticked, Apply ready" &&
            uncheckedLook.svgs === 0 &&
            checkedLook.svgs === 1 &&
            checkedLook.bg !== uncheckedLook.bg &&
            note.startsWith("This release retires a country or region"),
          { seen, uncheckedLook, checkedLook, note },
        );
      } finally {
        await page.context().close();
      }
    });

    /* ---- The switches and the buttons pages used to draw by hand ---- */
    // Kept where the walk can read it: every text a button copies (a headless
    // browser may refuse the real clipboard), and every choice written down.
    const recorder = `(() => {
      window.__copied = [];
      window.__written = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { window.__copied.push(text); } },
      });
      for (const name of ["setItem", "removeItem"]) {
        const real = Storage.prototype[name];
        Storage.prototype[name] = function (...args) {
          if (args[0] === "ledger:theme") window.__written.push(args.join("="));
          return real.apply(this, args);
        };
      }
      const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
      Object.defineProperty(Document.prototype, "cookie", {
        ...cookie,
        set(value) {
          if (value.startsWith("ledger-strip-order=")) window.__written.push(value);
          cookie.set.call(this, value);
        },
      });
    })()`;
    const copied = (page: Page) => page.evaluate<string[]>("window.__copied");
    const written = (page: Page) =>
      page.evaluate<number>("window.__written.length");

    // Beside the sidebar, and on a phone. `at` starts each check's label.
    const onBoth = async (
      label: string,
      token: string | null,
      body: (page: Page, at: string, wide: boolean) => Promise<void>,
    ) => {
      for (const width of [1280, 390])
        await step(`${label}, ${width}px`, async () => {
          const page = await open(token, {
            width,
            height: width === 1280 ? 900 : 844,
          });
          try {
            await page.addInitScript(recorder);
            await body(page, `${width}px: ${label}`, width === 1280);
          } finally {
            await page.context().close();
          }
        });
    };

    /*
     * Holds every request to `path` and counts it, so a step can look at a
     * control while its request runs and see what a double click sent. `answer`
     * lets the one waiting go: with an answer made up here, or to the server.
     */
    type Answer = { status?: number; data?: object };
    const hold = async (page: Page, path: RegExp, method = "POST") => {
      const waiting: ((answer?: Answer) => void)[] = [];
      let count = 0;
      await page.route(path, async (route) => {
        if (route.request().method() !== method) return route.continue();
        count += 1;
        const answer = await new Promise<Answer | undefined>((resolve) =>
          waiting.push(resolve),
        );
        if (!answer) return route.continue();
        const { status = 200, data = {} } = answer;
        await route
          .fulfill({
            status,
            contentType: "application/json",
            body: JSON.stringify(status < 300 ? { code: 0, data } : {}),
          })
          .catch(() => undefined);
      });
      return {
        count: () => count,
        came: (n: number) => until(async () => count === n),
        answer: (answer?: Answer) => waiting.shift()?.(answer),
      };
    };
    const reply = (page: Page, path: RegExp, data: object) =>
      page.route(path, (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ code: 0, data }),
        }),
      );
    // Runs `body` while the console may name the failed answer it makes up.
    const failing = async (body: () => Promise<boolean>) => {
      expected = true;
      try {
        const held = await body();
        await settle(100);
        return held;
      } finally {
        expected = false;
      }
    };
    const active = (locator: Locator) =>
      until(() => locator.evaluate((e) => e === document.activeElement));
    // Presses Tab or Shift+Tab until the control has the focus.
    const tabTo = async (page: Page, control: Locator, key: string) => {
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(key);
        if (await control.evaluate((e) => e === document.activeElement))
          return true;
      }
      return false;
    };
    // DESIGN.md "Components · Button": the qualified focus ring, on what has
    // the focus. A button's stands off it; a field's is its own border and 1px
    // round that, and takes 150ms to come.
    const ringed = (page: Page, worn: string) =>
      page.evaluate<boolean>(`(() => {
        const probe = document.createElement("i");
        probe.style.color = "var(--ring)";
        document.body.append(probe);
        const accent = getComputedStyle(probe).color;
        probe.remove();
        const s = getComputedStyle(document.activeElement);
        return ${worn};
      })()`);
    const contractRing = (page: Page) =>
      ringed(
        page,
        `[s.outlineStyle, s.outlineWidth, s.outlineOffset, s.outlineColor].join() ===
          ["solid", "2px", "2px", accent].join()`,
      );
    const fieldRing = (page: Page) =>
      until(() =>
        ringed(
          page,
          `s.outlineStyle === "none" && s.borderTopWidth === "1px" &&
            s.borderTopColor === accent && s.boxShadow.includes(accent + " 0px 0px 0px 1px,")`,
        ),
      );

    // Whichever way it is drawn (an outline, a ring, a border with a ring round
    // it, the underline of a sentence's blank): 2px of solid accent at least.
    const anyRing = (page: Page) =>
      ringed(
        page,
        `s.outlineStyle === "solid"
          ? s.outlineColor === accent && parseFloat(s.outlineWidth) >= 2
          : s.outlineStyle === "none" &&
            (s.borderBottomColor === accent ? parseFloat(s.borderBottomWidth) : 0) +
              parseFloat(s.boxShadow.split(accent + " 0px 0px 0px ")[1] ?? "0") >= 2`,
      );

    /*
     * A switch as it stands: the chosen item, the one Tab stop, the item under
     * the thumb, and the one with the focus ("-" for none). They are the same
     * item whenever a key chose it.
     */
    const standing = (page: Page, name: string) =>
      page.evaluate<string>(`(() => {
        const group = document.querySelector('[role="radiogroup"][aria-label="${name}"]');
        const items = [...group.querySelectorAll('[role="radio"]')];
        const named = (item) => item ? item.getAttribute("aria-label") ?? item.innerText.trim() : "-";
        const thumb = group.querySelector('[data-slot="segmented-control-thumb"]').getBoundingClientRect();
        return [
          items.filter((item) => item.getAttribute("aria-checked") === "true"),
          items.filter((item) => item.tabIndex === 0 && !item.disabled),
          items.filter((item) => {
            const box = item.getBoundingClientRect();
            return ["x", "y", "width", "height"].every((side) => Math.abs(box[side] - thumb[side]) < 0.6);
          }),
          items.filter((item) => item === document.activeElement),
        ].map((found) => found.map(named).join("+") || "-").join(" ");
      })()`);
    const stands = async (
      page: Page,
      name: string,
      item: string,
      focus = item,
    ) =>
      until(
        async () =>
          (await standing(page, name)) === `${item} ${item} ${item} ${focus}`,
      );
    /*
     * The keys of a switch, from its last item: past the end either way, every
     * arrow, and Enter on an item the focus reached without choosing it. Ends
     * on the last item. Then the chosen item again, by pointer, Space and Enter:
     * nothing is written.
     */
    const workSwitch = async (page: Page, name: string, items: string[]) => {
      const item = (label: string) =>
        page.getByRole("radio", { name: label, exact: true });
      const [first, last] = [items[0], items[items.length - 1]];
      const steps: Record<string, boolean> = {};
      await item(last).click();
      await item(last).focus();
      steps.chosen = await stands(page, name, last);
      for (const [key, to] of [
        ["ArrowRight", first],
        ["ArrowLeft", last],
        ["ArrowDown", first],
        ["ArrowUp", last],
      ]) {
        await page.keyboard.press(key);
        steps[key] = await stands(page, name, to);
      }
      await item(first).focus();
      await page.keyboard.press("Enter");
      steps.Enter = await stands(page, name, first);
      await item(last).focus();
      await page.keyboard.press("Space");
      steps.Space = await stands(page, name, last);
      // The step before may still be fading the page.
      await settle(300);
      const before = await written(page);
      await item(last).click();
      await page.keyboard.press("Space");
      await page.keyboard.press("Enter");
      steps.again =
        (await written(page)) === before &&
        !(await page.evaluate<boolean>(
          `document.documentElement.hasAttribute("data-theme-fade")`,
        )) &&
        (await stands(page, name, last));
      return steps;
    };
    const all = (steps: Record<string, boolean>) =>
      Object.values(steps).every(Boolean);

    // The account whose Overview holds all of it: a record whose two places
    // come back, so the strip orders differ, with two versions and a draft; and
    // a blocked record.
    const holder = await account();
    const recordOf = async (asNumber: number) =>
      (
        await row<{ id: string }>(
          "INSERT INTO user_asns (user_id,as_number) VALUES ($1,$2) RETURNING id",
          [holder.id, asNumber],
        )
      ).id;
    const [serving, blockedRecord] = [
      await recordOf(64520),
      await recordOf(64521),
    ];
    const places = [
      ["HK", await city(holder.id, "Kwai Chung", "HK"), "Kwai Chung"],
      ["US", await city(holder.id, "Ashburn"), "Ashburn"],
    ];
    const lines: string[] = [];
    for (let i = 0; i < 6; i++) {
      const [country, town, name] = places[i % 2];
      const cidr = `198.18.${20 + i}.0/24`;
      await admin.query(
        `INSERT INTO prefixes (user_id,user_asn_id,canonical_cidr,route_active,country_code,city_id)
         VALUES ($1,$2,$3::cidr,true,$4,$5)`,
        [holder.id, serving, cidr, country, town],
      );
      lines.push(`${cidr},${country},,${name},\r\n`);
    }
    await admin.query(
      `INSERT INTO prefixes (user_id,user_asn_id,canonical_cidr,route_active,country_code)
       VALUES ($1,$2,'198.18.40.0/24',true,'HK')`,
      [holder.id, blockedRecord],
    );
    await admin.query(
      "UPDATE user_asns SET moderation_block = true, status = 'inactive' WHERE id = $1",
      [blockedRecord],
    );
    const versions: { id: string; version: number; current: boolean }[] = [];
    for (const version of [1, 2]) {
      const id = randomUUID();
      const text = lines.slice(0, 2 * version).join("");
      await new FileFeedStore(feedStorageRoot()).writeFeedVersion(
        id,
        Buffer.from(text, "utf8"),
      );
      await admin.query(
        `INSERT INTO feed_versions (id,user_asn_id,version,state,content_sha256,byte_size,line_count)
         VALUES ($1,$2,$3,'successful',$4,$5,$6)`,
        [
          id,
          serving,
          version,
          createHash("sha256").update(text).digest("hex"),
          Buffer.byteLength(text),
          2 * version,
        ],
      );
      await admin.query(
        `INSERT INTO feed_pointers (user_asn_id,version_id) VALUES ($1,$2)
         ON CONFLICT (user_asn_id) DO UPDATE SET version_id = EXCLUDED.version_id`,
        [serving, id],
      );
      versions.unshift({ id, version, current: false });
    }

    await onBoth("before any script", holder.token, async (page, at, wide) => {
      await page.addInitScript(`localStorage.setItem("ledger:theme", "dark")`);
      await page.route(/\/_next\/static\/.*\.js/, () => undefined);
      const orders: string[] = [];
      let themes = "";
      for (const remembered of ["location", "nonsense"]) {
        await page
          .context()
          .addCookies([
            { name: "ledger-strip-order", value: remembered, url: origin },
          ]);
        await page.goto(`${origin}/app`, { waitUntil: "commit" });
        await page
          .locator('[role="radiogroup"][aria-label="Order the strips by"]')
          .waitFor();
        await settle(400);
        orders.push(await standing(page, "Order the strips by"));
        // What draws the choice: the thumb's place and the one icon in ink, or
        // the one icon that shows.
        themes = await page.evaluate<string>(`(() => {
          const shown = (icon) => getComputedStyle(icon).opacity === "1";
          if (!${wide}) return [...document.querySelectorAll("header [data-theme-show]")].filter(shown).map((icon) => icon.dataset.themeShow).join();
          const thumb = document.querySelector("aside [data-theme-thumb]").getBoundingClientRect();
          const ink = getComputedStyle(document.body).color;
          const picks = [...document.querySelectorAll("aside [data-theme-pick]")];
          return [
            picks.filter((pick) => getComputedStyle(pick).color === ink),
            picks.filter((pick) => Math.abs(pick.getBoundingClientRect().x - thumb.x) < 0.6),
          ].map((found) => found.map((pick) => pick.dataset.themePick).join()).join(" ");
        })()`);
      }
      const bare = await page.evaluate<boolean>(`!("next" in window)`);
      check(
        `${at}, the remembered order and Theme are already drawn, and a bad cookie is Address`,
        bare &&
          orders.join("; ") ===
            "Location Location Location -; Address Address Address -" &&
          themes === (wide ? "dark dark" : "dark"),
        { bare, orders, themes },
      );
    });

    await onBoth("Theme", holder.token, async (page, at, wide) => {
      await page.goto(`${origin}/app`);
      const bar = wide ? "aside" : "header";
      const one = page.locator(bar).getByRole("button", { name: /^Theme: / });
      const applied = () =>
        page.evaluate<string>(
          `(document.documentElement.dataset.theme ?? "system") + (document.documentElement.classList.contains("dark") ? " dark" : " light")`,
        );
      const holdDown = async (key: string) => {
        for (let i = 0; i < 5; i++) await page.keyboard.down(key);
        await page.keyboard.up(key);
        // As long as the fade takes: a second step would show by then.
        await settle(300);
      };
      if (wide) {
        const pickOf = 'aside [data-theme-pick="system"]';
        const other = await open(null, {}, page);
        await other.goto(`${origin}/app`);
        await ready(other, pickOf);
        await ready(page, pickOf);
        const steps = await workSwitch(page, "Theme", [
          "Light",
          "Dark",
          "System",
        ]);
        check(
          `${at} by pointer and keys; the chosen one again does nothing`,
          all(steps),
          steps,
        );
        await holdDown("ArrowRight");
        const held = await stands(page, "Theme", "Light");
        const heldAt = await standing(page, "Theme");
        await page.getByRole("radio", { name: "Dark", exact: true }).click();
        const dark = await until(async () => (await applied()) === "dark dark");
        const told = await until(
          async () => (await standing(other, "Theme")) === "Dark Dark Dark -",
        );
        check(
          `${at} takes one step however long the arrow is held, and a click turns the page dark, here and in another tab`,
          held && dark && told,
          {
            heldAt,
            applied: await applied(),
            other: await standing(other, "Theme"),
          },
        );
        // The shortcut takes the focus along, both ways.
        const pick = page.locator('aside [data-theme-pick="dark"]');
        await pick.focus();
        await page.keyboard.press("[");
        const folded = await active(one);
        await page.keyboard.press("[");
        const back = await active(pick);
        await page.keyboard.press("[");
        check(
          `${at}: folding the sidebar with [ moves the focus to the control in its place, and back`,
          folded && back,
          { folded, back },
        );
      } else {
        await ready(page, one);
        await one.click();
        await until(async () => (await applied()) === "dark dark");
      }
      // One button: a click, a held Enter and Space, a step each.
      await covered(one);
      const names = [`${await hintOf(one)}`];
      await one.click();
      names.push(`${await hintOf(one)}`);
      await one.focus();
      await holdDown("Enter");
      names.push(`${await hintOf(one)}`);
      await page.keyboard.press("Space");
      names.push(`${await hintOf(one)}`);
      check(
        `${at}, one button: each press is one step, a held Enter too, and its name says the choice`,
        names.join(", ") ===
          "Theme: Dark, Theme: Light, Theme: System, Theme: Dark" &&
          (await button(page, "Theme: Dark").count()) === 1 &&
          (await applied()) === "dark dark",
        names,
      );
    });

    await step("the sidebar's own buttons", async () => {
      const page = await open(holder.token);
      try {
        await page.goto(`${origin}/app`);
        const fold = 'aside button[aria-label="Collapse sidebar"]';
        await ready(page, fold);
        await page.locator(fold).click();
        const expand = button(page, "Expand sidebar");
        const folded = await active(expand);
        await covered(expand);
        await page.keyboard.press("Enter");
        const opened = await active(page.locator(fold));
        await page.keyboard.press("Space");
        check(
          "the sidebar folds and opens by pointer, Enter and Space, the focus on the button that takes over",
          folded && opened && (await active(expand)),
          { folded, opened, focus: await focused(page) },
        );
      } finally {
        await page.context().close();
      }
    });

    for (const width of [1280, 390])
      await step(`sign out, ${width}px`, async () => {
        const person = await account();
        const page = await open(person.token, { width, height: 844 });
        try {
          await page.goto(`${origin}/app`);
          const out = `${width === 1280 ? "aside" : "header"} button[aria-label="Sign out"]`;
          await ready(page, out);
          const sent = await hold(page, /\/api\/identity\/logout$/);
          await page.locator(out).dblclick();
          await sent.came(1);
          await settle(200);
          const busy =
            (await page.locator(out).isDisabled()) &&
            (await page.locator(out).getAttribute("aria-busy")) === "true";
          sent.answer();
          await page.waitForURL(`${origin}/identity/login`);
          const left = await count(
            "SELECT count(*) AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL",
            [person.id],
          );
          check(
            `${width}px: a double click on Sign out signs out once, the button busy meanwhile`,
            busy && sent.count() === 1 && left === 0,
            { busy, sent: sent.count(), left },
          );
        } finally {
          await page.context().close();
        }
      });

    await onBoth("Strip order", holder.token, async (page, at) => {
      const name = "Order the strips by";
      // The places along the first record's ruler, in the order drawn.
      const ruler = (from: Page) =>
        from.evaluate<string>(
          `[...document.querySelectorAll('[role="group"][aria-labelledby] > div.mt-2 > div')]
            .filter((tick) => {
              const strip = tick.closest('[role="group"]');
              const name = document.getElementById(strip.getAttribute("aria-labelledby"));
              return name.textContent.startsWith("AS64520 ");
            })
            .map((tick) => tick.title)
            .join()`,
        );
      const other = await open(null, {}, page);
      for (const each of [page, other]) {
        await each.goto(`${origin}/app`);
        await until(() =>
          each.evaluate<boolean>(
            `Object.keys(document.querySelector('[aria-label="${name}"] [role="radio"]')).some((key) => key.startsWith("__reactProps"))`,
          ),
        );
      }
      const address = await ruler(page);
      const steps = await workSwitch(page, name, ["Address", "Location"]);
      const place = await ruler(page);
      check(
        `${at} by pointer and keys; the chosen one again does nothing`,
        all(steps) && place !== address,
        { steps, address, place },
      );
      const follows = async (chosen: string, drawn: string) =>
        until(
          async () =>
            (await standing(other, name)) ===
              `${chosen} ${chosen} ${chosen} -` &&
            (await ruler(other)) === drawn,
        );
      const there = await follows("Location", place);
      await page.getByRole("radio", { name: "Address", exact: true }).click();
      check(
        `${at} reaches another tab: its thumb and its strips change together`,
        there && (await follows("Address", address)),
        { there, now: await standing(other, name), ruler: await ruler(other) },
      );
    });

    const keeper = await account("platform_admin");
    await onBoth("Encryption", keeper.token, async (page, at) => {
      await page.goto(`${origin}/admin/settings`);
      const name = "Encryption";
      await ready(
        page,
        '[aria-label="Encryption"] [role="radio"]:last-of-type',
      );
      writes.length = 0;
      const steps = await workSwitch(page, name, ["TLS", "STARTTLS"]);
      const portField = page.getByLabel("Port", { exact: true });
      const follows = await portField.inputValue();
      // The other kind's port, which choosing a kind would change, stays when
      // the chosen one is pressed again.
      await portField.fill("465");
      await page.getByRole("radio", { name: "STARTTLS", exact: true }).click();
      check(
        `${at} by pointer and keys, Enter choosing without submitting the form; the chosen one again does nothing`,
        all(steps) &&
          follows === "587" &&
          (await portField.inputValue()) === "465" &&
          writes.length === 0 &&
          (await page.locator('main [aria-invalid="true"]').count()) === 0,
        { steps, follows, port: await portField.inputValue(), writes },
      );
      for (const [label, value] of [
        ["SMTP server", "smtp.example.test"],
        ["Username", "geofeed"],
        ["SMTP password", "not a real one"],
        ["From", "geofeed@example.test"],
        ["Port", "587"],
      ])
        await page.getByLabel(label, { exact: true }).fill(value);
      const test = await hold(page, /\/api\/admin\/settings\/email\/test$/);
      const halves = () =>
        page.evaluate<string>(
          `[...document.querySelectorAll('[aria-label="Encryption"] [role="radio"]')].map((half) => half.disabled + " " + getComputedStyle(half).opacity).join()`,
        );
      await button(page, "Send test email").click();
      await test.came(1);
      const busy = await until(
        async () => (await halves()) === "true 0.5,true 0.5",
      );
      const during = await standing(page, name);
      const after = await failing(async () => {
        test.answer({ status: 503 });
        return until(async () => (await halves()) === "false 1,false 1");
      });
      check(
        `${at} stands still while a test runs, both halves unavailable, and works again after it`,
        busy && during === "STARTTLS - STARTTLS -" && after,
        { busy, during, now: await halves() },
      );
    });

    await onBoth("the network row", holder.token, async (page, at) => {
      await page.goto(`${origin}/app`);
      const sync = button(page, "Sync AS64520 from the registry");
      await ready(page, sync);
      await covered(sync);
      const asked = await hold(page, /\/prefix-sync$/);
      const confirmed = await hold(page, /\/candidates\/c1\/confirm$/);
      const cancelled = await hold(page, /\/candidates\/c1\/cancel$/);
      const candidate = {
        id: "c1",
        affected: 6,
        recordRevision: 1,
        inputDigest: "d",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
      const found = {
        sync: { added: 0, refreshed: 0, deactivated: 0, candidate },
      };
      const says = (text: string | RegExp) =>
        until(() => page.getByText(text).first().isVisible());
      await sync.dblclick();
      await asked.came(1);
      await settle(150);
      const syncing =
        asked.count() === 1 &&
        (await sync.isDisabled()) &&
        (await sync.getAttribute("aria-busy")) === "true";
      asked.answer({ data: found });
      const confirm = button(page, "Confirm");
      await confirm.waitFor();
      await confirm.dblclick();
      await confirmed.came(1);
      await settle(150);
      const confirming =
        confirmed.count() === 1 &&
        (await confirm.isDisabled()) &&
        (await button(page, "Cancel").isDisabled()) &&
        (await sync.isDisabled());
      const refused = await failing(async () => {
        confirmed.answer({ status: 503 });
        return until(
          async () =>
            (await confirm.count()) === 0 && !(await sync.isDisabled()),
        );
      });
      await sync.focus();
      await page.keyboard.press("Enter");
      await asked.came(2);
      asked.answer({ data: found });
      await confirm.waitFor();
      await confirm.click();
      await confirmed.came(2);
      confirmed.answer({ data: { confirmed: { deactivated: 6 } } });
      const done = await says("6 prefixes deactivated.");
      await sync.click();
      await asked.came(3);
      asked.answer({ data: found });
      await button(page, "Cancel").dblclick();
      await cancelled.came(1);
      await settle(150);
      const once = cancelled.count() === 1;
      cancelled.answer({});
      check(
        `${at}: Sync, Confirm and Cancel each act once for a double click, stand down together, and a refusal frees them`,
        syncing && confirming && refused && done && once,
        { syncing, confirming, refused, done, once },
      );

      // Blocked: the button still takes the pointer, or the browser would not
      // show the title on the layer in it.
      const blocked = page.getByRole("button", {
        name: "Sync AS64521 from the registry",
        exact: true,
      });
      const target = await blocked.evaluate((element) => {
        element.scrollIntoView({ block: "center" });
        const { x, y, width, height } = element.getBoundingClientRect();
        const middle = { x: x + width / 2, y: y + height / 2 };
        const hit = document.elementFromPoint(middle.x, middle.y);
        const hinted = hit?.closest<HTMLElement>("[title]");
        return {
          ...middle,
          title: !!hinted && element.contains(hinted) && hinted.title,
        };
      });
      writes.length = 0;
      await page.mouse.click(target.x, target.y);
      await settle(150);
      check(
        `${at} of a blocked record says why it cannot sync, and a click sends nothing`,
        target.title === "Unavailable while blocked" &&
          (await blocked.isDisabled()) &&
          writes.length === 0,
        { target, writes },
      );
    });

    await onBoth("the pending card", holder.token, async (page, at) => {
      const jobs = await hold(page, /\/feed-jobs$/);
      const restores = await hold(page, /\/restore$/);
      await page.goto(`${origin}/app`);
      const publish = button(page, "Publish v3");
      await until(async () => !(await publish.isDisabled()), 10_000);
      const link = button(page, "Copy the public link");
      await covered(link);
      await link.click();
      const said = await until(
        async () => (await button(page, "Public link copied").count()) === 1,
      );
      const links = await copied(page);

      const close = button(page, "Dismiss notification");
      await publish.dblclick();
      await jobs.came(1);
      await settle(150);
      const busy =
        (await button(page, "Publishing…").isDisabled()) &&
        (await button(page, "Restore v1").isDisabled());
      const refused = await failing(async () => {
        jobs.answer({ status: 503 });
        return until(async () => !(await publish.isDisabled()));
      });
      const told = await until(() =>
        page.getByText("Publish failed.", { exact: true }).isVisible(),
      );
      await close.click();
      const closedByClick = await until(
        async () => (await close.count()) === 0,
      );
      check(
        `${at}: the link is copied; a double click publishes once; a refusal says so and frees the button; the toast closes`,
        said &&
          links.length === 1 &&
          links[0].startsWith(`${origin}/geofeed/`) &&
          busy &&
          jobs.count() === 1 &&
          refused &&
          told &&
          closedByClick,
        { said, links, busy, sent: jobs.count(), refused, told, closedByClick },
      );

      // The card's own Restore, refused and then not.
      const restore = button(page, "Restore v1");
      await restore.dblclick();
      await restores.came(1);
      await settle(150);
      const held =
        (await button(page, "Restoring…").isDisabled()) &&
        (await publish.isDisabled());
      const freed = await failing(async () => {
        restores.answer({ status: 503 });
        return until(async () => !(await restore.isDisabled()));
      });
      const saidSo = await until(() =>
        page.getByText("Restore failed.", { exact: true }).isVisible(),
      );
      await restore.focus();
      await page.keyboard.press("Enter");
      await restores.came(2);
      restores.answer({});
      const served = await until(() =>
        page
          .getByText("The public link now serves v1.", { exact: true })
          .isVisible(),
      );
      check(
        `${at}: its Restore acts once for a double click, a refusal says so and frees both buttons, and Enter restores`,
        held && restores.count() === 2 && freed && saidSo && served,
        { held, sent: restores.count(), freed, saidSo, served },
      );

      // Published this time, so the toast offers the version before it.
      await page.route(/\/feed-versions$/, (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            code: 0,
            data: {
              versions: [
                { id: randomUUID(), version: 3, current: true },
                ...versions,
              ],
            },
          }),
        }),
      );
      await publish.focus();
      await page.keyboard.press("Enter");
      await jobs.came(2);
      jobs.answer({
        status: 202,
        data: {
          job: {
            id: randomUUID(),
            state: "succeeded",
            receivedAt: new Date().toISOString(),
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            failureCode: null,
            versionId: null,
          },
        },
      });
      const undo = page.locator('div[role="status"] button').first();
      await until(async () => (await undo.innerText()) === "Restore v2");
      const offer = await undo.innerText();
      await undo.dblclick();
      await restores.came(3);
      await settle(150);
      const restoring =
        restores.count() === 3 &&
        (await button(page, "Restoring…").isDisabled());
      restores.answer({});
      const restored = await until(() =>
        page
          .getByText("The public link now serves v2.", { exact: true })
          .isVisible(),
      );
      await close.focus();
      await page.keyboard.press("Enter");
      check(
        `${at}: Publish by Enter; its toast's Restore acts once for a double click, and Enter closes the toast`,
        offer === "Restore v2" &&
          restoring &&
          restored &&
          (await until(async () => (await close.count()) === 0)),
        { offer, restoring, restored },
      );
    });

    // A blocked record never holds the pending card, so no page draws its link
    // unavailable: the component itself, on an empty page, beside one in use.
    await step("a blocked record's public link", async () => {
      const { outputFiles } = await build({
        stdin: {
          contents: `
            import { createRoot } from "react-dom/client";
            import { FeedUrlCopy } from "@/components/app/feed-url-copy";
            createRoot(document.getElementById("root")).render(<>
              <FeedUrlCopy url="blocked" disabled />
              <FeedUrlCopy url="in use" />
            </>);`,
          resolveDir: process.cwd(),
          loader: "tsx",
        },
        bundle: true,
        write: false,
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"' },
      });
      const page = await open(null);
      try {
        await page.addInitScript(recorder);
        await page.route(/\/public-links(\.js)?$/, (route) =>
          route.fulfill(
            route.request().url().endsWith(".js")
              ? {
                  status: 200,
                  contentType: "text/javascript",
                  body: outputFiles[0].text,
                }
              : {
                  status: 200,
                  contentType: "text/html",
                  body: '<!doctype html><title>Public links</title><div id="root"></div><script src="/public-links.js"></script>',
                },
          ),
        );
        await page.goto(`${origin}/public-links`);
        const blocked = button(page, "Public link unavailable while blocked");
        await blocked.waitFor();
        const at = await blocked.boundingBox();
        assert.ok(at);
        await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
        await blocked.focus();
        const focus = await active(blocked);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Space");
        await settle(200);
        await button(page, "Copy the public link").click();
        await until(async () => (await copied(page)).length > 0);
        const texts = await copied(page);
        check(
          "a blocked record's public link copies nothing by click, Enter or Space, takes the focus and says why in its title; the one in use copies",
          focus &&
            texts.join() === "in use" &&
            (await hintOf(blocked)) === "Unavailable while blocked" &&
            (await blocked.getAttribute("disabled")) === null,
          { focus, texts },
        );
      } finally {
        await page.context().close();
      }
    });

    await onBoth("the strip's card", holder.token, async (page, at) => {
      await page.goto(`${origin}/app`);
      const strip = page.getByRole("group", { name: /^AS64520 address space/ });
      const copy = page.getByRole("button", { name: /^(Copy line|Copied)$/ });
      await strip.waitFor();
      await until(async () => {
        await strip.focus();
        await page.keyboard.press("Home");
        await page.keyboard.press("Enter");
        return until(() => copy.isVisible(), 500);
      }, 10_000);
      const first = await copy.innerText();
      await copy.click();
      const done = await until(
        async () => (await copy.innerText()) === "Copied",
      );
      const again = await until(
        async () => (await copy.innerText()) === "Copy line",
      );
      await copy.focus();
      await page.keyboard.press("Enter");
      const byKey = await until(async () => (await copied(page)).length === 2);
      check(
        `${at}: Copy line copies the block's line by pointer and by Enter, and says so for a moment`,
        first === "Copy line" &&
          done &&
          again &&
          byKey &&
          (await copied(page)).every(
            (line) => line === "198.18.20.0/24,HK,,Kwai Chung,",
          ),
        { first, done, again, copied: await copied(page) },
      );
    });

    await onBoth("the sortable headers", holder.token, async (page, at) => {
      await page.goto(`${origin}/manage/asns/${serving}`);
      const placesNow = () =>
        page.evaluate<string>(
          `[...document.querySelectorAll("main table tbody tr")].map((tr) => /Kwai Chung|Ashburn/.exec(tr.innerText)?.[0]).join()`,
        );
      const order = () =>
        page.evaluate<string>(
          `[...document.querySelectorAll("main table thead th[aria-sort]")].map((th) => th.innerText.trim() + " " + th.getAttribute("aria-sort")).join()`,
        );
      const [kwai, ashburn] = ["Kwai Chung", "Ashburn"];
      const byNetwork = [kwai, ashburn, kwai, ashburn, kwai, ashburn].join();
      const grouped = [
        [kwai, kwai, kwai, ashburn, ashburn, ashburn].join(),
        [ashburn, ashburn, ashburn, kwai, kwai, kwai].join(),
      ];
      await until(async () => (await placesNow()) === byNetwork);
      const header = (label: string) =>
        page.locator("main table thead button").filter({ hasText: label });
      const seen: string[] = [];
      const sorted = async (
        press: () => Promise<void>,
        state: string,
        rows: string,
      ) => {
        await press();
        await until(
          async () => (await order()) === state && (await placesNow()) === rows,
        );
        seen.push(`${await order()}: ${await placesNow()}`);
      };
      await sorted(
        () => header("Location").click(),
        "Location ascending",
        grouped[0],
      );
      await sorted(
        async () => {
          await header("Location").focus();
          await page.keyboard.press("Enter");
        },
        "Location descending",
        grouped[1],
      );
      await sorted(
        async () => {
          await header("Network").focus();
          await page.keyboard.press("Space");
        },
        "Network ascending",
        byNetwork,
      );
      check(
        `${at} sort by pointer, Enter and Space`,
        seen.join("; ") ===
          [
            `Location ascending: ${grouped[0]}`,
            `Location descending: ${grouped[1]}`,
            `Network ascending: ${byNetwork}`,
          ].join("; "),
        seen,
      );
    });

    await onBoth("the sign-in sentence", null, async (page, at) => {
      await page.goto(`${origin}/identity/login`);
      await ready(page, "#login-email");
      const email = page.locator("#login-email");
      const secret = page.locator("#login-password");
      const known = () =>
        page.evaluate<string>(
          `[...document.querySelectorAll("form input")].map((field) => [field.id, field.name, field.type, field.getAttribute("autocomplete")].join(" ")).join(", ")`,
        );
      const fields = await known();
      const sizes = [await email.getAttribute("size")];
      await email.fill("someone.with.a.rather.long.address@example.test");
      sizes.push(await email.getAttribute("size"));
      await secret.fill(password);
      writes.length = 0;
      const show = button(page, "Show password");
      await covered(show);
      await show.click();
      const shown = await known();
      await button(page, "Hide password").focus();
      await page.keyboard.press("Enter");
      const hidden = await known();
      check(
        `${at}: a password manager still knows both fields, a blank grows with its text, and the eye shows and hides the password without submitting`,
        fields ===
          "login-email email email email, login-password password password current-password" &&
          sizes.join() === "15,26" &&
          shown ===
            "login-email email email email, login-password password text current-password" &&
          hidden === fields &&
          (await secret.inputValue()) === password &&
          writes.length === 0,
        { fields, sizes, shown, hidden, writes },
      );

      const sent = await hold(page, /\/api\/identity\/login$/);
      const arrow = page.locator('form button[type="submit"]');
      await covered(arrow);
      await arrow.dblclick();
      await sent.came(1);
      await settle(150);
      const busy =
        (await arrow.isDisabled()) &&
        (await button(page, "Signing in…").count()) === 1;
      const refused = await failing(async () => {
        sent.answer({ status: 401 });
        return until(async () => !(await arrow.isDisabled()));
      });
      const said = await until(() =>
        page.getByText("Email or password is incorrect.").isVisible(),
      );
      const turns: boolean[] = [];
      for (const [link, lead] of [
        ["Create account", "Create an account for"],
        ["Forgot password", "Send a reset link to"],
        ["Resend verification", "Send a new verification link to"],
      ]) {
        await button(page, link).click();
        const there = await until(() =>
          page.getByText(lead, { exact: true }).isVisible(),
        );
        await button(page, "Back to sign in").focus();
        await page.keyboard.press("Enter");
        turns.push(
          there &&
            (await until(() =>
              page.getByText("Sign in as", { exact: true }).isVisible(),
            )),
        );
      }
      check(
        `${at}: a double click on the arrow asks once, a refusal frees it, and the links turn to their sentence and back`,
        busy && sent.count() === 1 && refused && said && turns.every(Boolean),
        { busy, sent: sent.count(), refused, said, turns },
      );
    });

    // The three boxes that say recovery codes are saved: each way of ticking
    // one toggles it once.
    const tick = async (page: Page, words: string) => {
      const box = page.getByRole("checkbox", { name: words, exact: true });
      const seen = [await box.isChecked()];
      await box.click();
      seen.push(await box.isChecked());
      await page.getByText(words, { exact: true }).click();
      seen.push(await box.isChecked());
      await box.focus();
      await page.keyboard.press("Space");
      seen.push(await box.isChecked());
      return seen.join() === "false,true,false,true";
    };
    const issued = Array.from({ length: 10 }, (_, i) =>
      Array(4).fill(String(i).repeat(8)).join("-"),
    );
    const uri =
      "otpauth://totp/Geofeed:walk?secret=JBSWY3DPEHPK3PXP&issuer=Geofeed&algorithm=SHA1&digits=6&period=30";
    const enrolling = {
      enrollment: true,
      totp: false,
      passkey: false,
      management: false,
      recovery: false,
    };
    const begun = {
      challenge: "c",
      action: "setup",
      uri,
      recoveryCodes: issued,
    };

    await onBoth("two-step at sign-in", null, async (page, at) => {
      await reply(page, /\/api\/identity\/login$/, {
        purpose: "password_verified",
      });
      await reply(page, /\/api\/identity\/mfa\/actions$/, enrolling);
      await page.goto(`${origin}/identity/login`);
      await ready(page, "#login-email");
      await page.locator("#login-email").fill("walk@example.test");
      await page.locator("#login-password").fill(password);
      await page.keyboard.press("Enter");
      const started = await hold(page, /\/api\/identity\/mfa\/begin$/);
      const other = button(page, "Set up an authenticator app instead");
      await other.dblclick();
      await started.came(1);
      await settle(150);
      const busy = await other.isDisabled();
      started.answer({ data: begun });
      const digits = page.locator("#login-mfa-code");
      await digits.waitFor();

      // Backwards from the blank, by keyboard: the box, Copy, Copy setup link.
      const copyCodes = button(page, "Copy");
      const copyLink = button(page, "Copy setup link");
      await digits.focus();
      const rings = [
        (await tabTo(page, copyCodes, "Shift+Tab")) &&
          (await contractRing(page)),
        (await tabTo(page, copyLink, "Shift+Tab")) &&
          (await contractRing(page)),
      ];
      await page.keyboard.press("Enter");
      const linkSaid = await until(
        async () => (await button(page, "Copied").count()) === 1,
      );
      await copyCodes.click();
      const codesSaid =
        (await until(async () => (await copyLink.count()) === 1)) &&
        (await button(page, "Copied").count()) === 1;
      const texts = await copied(page);
      check(
        `${at}: the other way starts once; Copy setup link and Copy copy theirs, say so, and wear the contract's focus ring`,
        busy &&
          started.count() === 1 &&
          rings.every(Boolean) &&
          linkSaid &&
          codesSaid &&
          texts.join() === [uri, issued.join("\n")].join(),
        {
          busy,
          started: started.count(),
          rings,
          linkSaid,
          codesSaid,
          texts: texts.length,
        },
      );

      const verified = await hold(page, /\/api\/identity\/mfa\/setup$/);
      const arrow = page.locator('form button[type="submit"]');
      await digits.fill("123456");
      const stays = await until(() =>
        page
          .getByText("Save your recovery codes before continuing.")
          .isVisible(),
      );
      const shut = verified.count();
      const ticked = await tick(page, "I saved these codes");
      await arrow.dblclick();
      await verified.came(1);
      await settle(150);
      const verifying =
        (await arrow.isDisabled()) &&
        (await button(page, "Back").isDisabled()) &&
        verified.count() === 1;
      verified.answer({ data: { purpose: "full", recoveryCodes: issued } });

      // The codes once more, with the page's one full-width button.
      const go = button(page, "Continue");
      await go.waitFor();
      const waits = await go.isDisabled();
      const tickedAgain = await tick(page, "I saved these codes");
      const box = page.getByRole("checkbox", { name: "I saved these codes" });
      // It still reads Copied from the step before.
      const copyAgain = button(page, /^Cop(y|ied)$/);
      const forward =
        (await tabTo(page, go, "Tab")) && (await contractRing(page));
      await box.focus();
      const back =
        (await tabTo(page, copyAgain, "Shift+Tab")) &&
        (await contractRing(page));
      await page.keyboard.press("Space");
      const third = await until(async () => (await copied(page)).length === 3);
      await page.context().addCookies([
        {
          name: "geofeed_pg_session",
          value: holder.token,
          url: origin,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ]);
      await go.dblclick();
      await page.waitForURL(`${origin}/app`);
      check(
        `${at}: each box toggles once by pointer, words and Space; the step after it stays shut until then and acts once; Copy and Continue wear the ring`,
        stays &&
          shut === 0 &&
          ticked &&
          verifying &&
          waits &&
          tickedAgain &&
          forward &&
          back &&
          third,
        {
          stays,
          shut,
          ticked,
          verifying,
          waits,
          tickedAgain,
          forward,
          back,
          third,
        },
      );
    });

    await onBoth("/identity/mfa", null, async (page, at) => {
      await reply(page, /\/api\/identity\/mfa\/actions$/, enrolling);
      await reply(page, /\/api\/identity\/mfa\/begin$/, begun);
      await page.goto(`${origin}/identity/mfa`);
      await button(page, "Set up an authenticator app").click();
      const link = page.getByLabel("Authenticator setup", { exact: true });
      await link.waitFor();
      // The code field has the focus by itself; the link's text box then takes
      // it by keyboard and by pointer, and wears the same ring. By keyboard, so
      // do the page's two real links, in the buttons'.
      const code = page.locator("#evidence");
      const anchor = (name: string) =>
        page.getByRole("link", { name, exact: true });
      const opens = anchor("Open this setup link in your authenticator");
      const leaves = anchor("Session status / sign out");
      const rings = [
        (await active(code)) && (await fieldRing(page)),
        (await tabTo(page, link, "Shift+Tab")) && (await fieldRing(page)),
        (await tabTo(page, opens, "Shift+Tab")) && (await contractRing(page)),
        (await tabTo(page, leaves, "Tab")) && (await contractRing(page)),
      ];
      await code.focus();
      await link.click();
      rings.push((await active(link)) && (await fieldRing(page)));
      await page.keyboard.type("x");
      const text = await link.evaluate((element) => {
        const field = element as HTMLTextAreaElement;
        field.select();
        return [
          field.tagName,
          field.readOnly,
          field.selectionEnd === field.value.length,
        ].join();
      });
      const verify = button(page, "Verify");
      const waits = await verify.isDisabled();
      const ticked = await tick(page, "I saved my recovery codes");
      check(
        `${at}: the setup link can be selected and not changed, in the focus ring of the code field, and the page's links wear the buttons'; the box toggles once by pointer, words and Space, and Verify waits for it`,
        rings.every(Boolean) &&
          text === "TEXTAREA,true,true" &&
          (await link.inputValue()) === uri &&
          waits &&
          ticked &&
          !(await verify.isDisabled()) &&
          (await noSideScroll(page)),
        { rings, text, waits, ticked },
      );
    });

    /* ---- Every page, from its first stop to its last, by Tab ---- */
    // Each page file, the address and account that open it, and a link or button
    // it must stop on: a page that came up empty, or failed, has none.
    type Visit = [
      file: string,
      path: string,
      token: string | null,
      role: "link" | "button",
      name: string,
      width?: number,
    ];
    await step("every page by Tab", async () => {
      const record = `/manage/asns/${serving}`;
      // No records yet, and a passkey: every row of /account has its button.
      const newcomer = await account();
      const factor = await row<{ id: string }>(
        "INSERT INTO mfa_accounts (user_id,enabled) VALUES ($1,true) RETURNING id",
        [newcomer.id],
      );
      await admin.query(
        `INSERT INTO passkey_credentials (id,user_id,account_id,public_key,counter,backup_eligible,backed_up)
         VALUES ($1,$2,$3,'walk',0,true,false)`,
        [randomUUID(), newcomer.id, factor.id],
      );
      // prettier-ignore
      const visits: Visit[] = [
        ["(en)/(app)/app/page.tsx", "/app", holder.token, "link", "One draft is waiting."],
        ["(en)/(app)/app/page.tsx", "/app", holder.token, "button", "Sign out", 390],
        ["(en)/(app)/app/page.tsx", "/app", newcomer.token, "link", "Add your first ASN"],
        ["(en)/(app)/manage/asns/page.tsx", "/manage/asns", holder.token, "link", "One draft is waiting."],
        ["(en)/(app)/manage/asns/[asnId]/page.tsx", record, holder.token, "link", "A draft is waiting."],
        ["(en)/(app)/manage/asns/[asnId]/versions/page.tsx", `${record}/versions`, holder.token, "link", "A draft is waiting."],
        ["(en)/(app)/manage/locations/page.tsx", "/manage/locations", owner.token, "button", "Add city"],
        ["(en)/(app)/account/page.tsx", "/account", newcomer.token, "button", "Delete account"],
        ["(en)/(app)/admin/users/page.tsx", "/admin/users", keeper.token, "button", "Search"],
        ["(en)/(app)/admin/dictionary/page.tsx", "/admin/dictionary", keeper.token, "button", "Check for updates"],
        ["(en)/(app)/admin/settings/page.tsx", "/admin/settings", keeper.token, "button", "Save…"],
        ["(en)/page.tsx", "/", null, "button", "Forgot password"],
        ["(en)/identity/login/page.tsx", "/identity/login", null, "button", "Forgot password"],
        ["(en)/identity/register/page.tsx", "/identity/register", null, "button", "Back to sign in"],
        ["(en)/identity/request-reset/page.tsx", "/identity/request-reset", null, "button", "Back to sign in"],
        ["(en)/identity/resend-verification/page.tsx", "/identity/resend-verification", null, "button", "Back to sign in"],
        ["(en)/identity/reset-password/page.tsx", "/identity/reset-password", null, "button", "Back to sign in"],
        ["(en)/identity/verify-email/page.tsx", "/identity/verify-email", null, "button", "Back to sign in"],
        ["(en)/identity/(shell)/mfa/page.tsx", "/identity/mfa", null, "button", "Set up an authenticator app"],
        ["(en)/identity/(shell)/status/page.tsx", "/identity/status", holder.token, "link", "Sign in"],
        ["(en)/(app)/not-found.tsx", unknownRecord, owner.token, "link", "Back to home"],
        ["(en)/not-found.tsx", closedGuide, null, "link", "Back to home"],
        ["(zh)/not-found.tsx", "/zh", null, "link", "Back to home"],
        ["(ms)/not-found.tsx", "/ms/privacy", null, "link", "Back to home"],
        ["global-not-found.tsx", "/no-such-page", null, "link", "Back to home"],
      ];
      // And these once the public pages are open.
      // prettier-ignore
      const whenOpen: Visit[] = [
        ["(en)/page.tsx", "/", null, "link", "Create account"],
        ["(en)/page.tsx", "/", null, "link", "Sign in", 390],
        ["(en)/page.tsx", "/", null, "button", "Singapore"],
        ["(zh)/zh/page.tsx", "/zh", null, "link", "注册账号"],
        ["(zh)/zh/page.tsx", "/zh", null, "link", "登录", 390],
        ["(zh)/zh/page.tsx", "/zh", null, "button", "新加坡", 390],
        ["(en)/guides/[slug]/page.tsx", "/guides/ip-wrong-country", null, "link", "All guides"],
        ["(en)/guides/[slug]/page.tsx", "/guides/register-geofeed", null, "link", "Create account", 390],
        ["(zh)/zh/guides/[slug]/page.tsx", "/zh/guides/what-is-a-geofeed", null, "link", "全部文章"],
        ["(zh)/zh/guides/[slug]/page.tsx", "/zh/guides/geofeed-format", null, "link", "注册账号", 390],
        ["(en)/privacy/page.tsx", "/privacy", null, "link", "Bahasa Melayu"],
        ["(en)/terms/page.tsx", "/terms", null, "link", "Terms of use", 390],
        ["(zh)/zh/privacy/page.tsx", "/zh/privacy", null, "link", "Bahasa Melayu", 390],
        ["(zh)/zh/terms/page.tsx", "/zh/terms", null, "link", "首页"],
        ["(ms)/ms/privacy/page.tsx", "/ms/privacy", null, "link", "中文"],
        ["(ms)/ms/privacy/page.tsx", "/ms/privacy", null, "link", "English", 390],
        ["(en)/identity/register/page.tsx", "/identity/register", null, "link", "Terms of use (opens in a new tab)"],
        ["(en)/identity/register/page.tsx", "/identity/register", null, "link", "Privacy notice (opens in a new tab)", 390],
      ];
      const listed = [...visits, ...whenOpen].map(([file]) => file);
      const unlisted = readdirSync("src/app", { encoding: "utf8", recursive: true })
        .filter((file) => /(^|\/)(page|(global-)?(not-found|error))\.tsx$/.test(file))
        .filter((file) => !listed.includes(file));
      check("every page file is on the Tab list", unlisted.length === 0, unlisted);

      let stops = 0;
      const wrong: string[] = [];
      const walk = async ([, path, token, role, name, width = 1280]: Visit) => {
        const at = width === 1280 ? path : `${path} at ${width}px`;
        const page = await open(token, { width });
        try {
          await reply(page, /\/api\/identity\/mfa\/actions$/, enrolling);
          await page.goto(origin + path);
          await page.getByRole(role, { name, exact: true }).first().waitFor();
          await settle(800);
          // A page may give a field the focus itself, half way down: start above
          // everything instead. Past the last stop Tab goes to nothing, back to
          // the top or, in Firefox, nowhere: never to a stop it has not made.
          await page.evaluate(`(() => {
            const start = document.createElement("button");
            document.body.prepend(start);
            start.focus();
            window.stops = new Set([null, document.body, start]);
          })()`);
          const names: string[] = [];
          while (names.length < 200) {
            await page.keyboard.press("Tab");
            const moved = await page.evaluate<boolean>(`(() => {
              const before = window.stops.size;
              return window.stops.add(document.activeElement).size > before;
            })()`);
            if (!moved) break;
            // What a link says to a screen reader alone is on a line of its own.
            const stop = (await focused(page)).replace(/\s+/g, " ");
            names.push(stop);
            if (!(await until(() => anyRing(page), 1000)))
              wrong.push(`${at}: ${stop}`);
          }
          stops += names.length;
          if (!names.includes(`${role === "link" ? "a" : role} ${name}`))
            wrong.push(`${at}: Tab never stops on "${name}"`);
        } catch (error) {
          wrong.push(`${at}: ${String(error).split("\n")[0]}`);
        } finally {
          await page.context().close();
        }
      };
      const walkAll = async (queue: Visit[]) => {
        await Promise.all(
          Array.from({ length: 5 }, async () => {
            for (let visit; (visit = queue.shift()); ) await walk(visit);
          }),
        );
      };
      await walkAll([...visits]);
      await admin.query(
        "INSERT INTO public_pages_settings (key, enabled) VALUES ('global', true)",
      );
      try {
        await walkAll([...whenOpen]);
      } finally {
        await admin.query("DELETE FROM public_pages_settings");
      }
      check(
        "Tab through every page: each stop wears the app's focus ring, never the browser's own box",
        wrong.length === 0,
        { pages: listed.length, stops, wrong },
      );
    });

    /* ---- Before the scripts, and on a phone ---- */
    await step("scripts held back", async () => {
      const page = await open(owner.token);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      try {
        await page.route(/\/_next\/static\/.*\.js/, async (route) => {
          await held;
          await route.continue();
        });
        await page.goto(`${origin}/manage/locations`, { waitUntil: "commit" });
        await page.locator("#city-name").waitFor();
        await settle(600);
        const look = `JSON.stringify(
          [...document.querySelectorAll("main button, main input, main label")].map((e) => {
            const b = e.getBoundingClientRect(), s = getComputedStyle(e);
            return [e.id || e.innerText, b.x, b.y, b.width, b.height, s.color,
              s.backgroundColor, s.borderTopColor, s.borderRadius, s.fontSize, s.opacity];
          }))`;
        const early = await page.evaluate<string>(look);
        const strays = await page.evaluate<number>(
          `document.querySelectorAll('[role="listbox"], [role="dialog"], main textarea:not([aria-hidden="true"])').length`,
        );
        const inert = await page.evaluate<boolean>(
          `!Object.keys(document.querySelector("#city-country")).some((k) => k.startsWith("__react"))`,
        );
        release();
        await ready(page, "#city-country");
        await settle(400);
        const late = await page.evaluate<string>(look);
        check(
          "with the scripts held back every control is drawn where and as it stays",
          inert && strays === 0 && early.length > 1000 && early === late,
          { inert, strays, controls: (JSON.parse(early) as unknown[]).length },
        );
      } finally {
        release();
        await page.context().close();
      }
    });

    await step("390px", async () => {
      const page = await open(owner.token, { width: 390, height: 844 });
      try {
        await page.goto(`${origin}/manage/locations`);
        await ready(page, "#city-country");
        const rest = await noSideScroll(page);
        await openList(page, "#city-country");
        await settle(250);
        const list = await page
          .locator(".ledger-settle:popover-open")
          .boundingBox();
        const withList = await noSideScroll(page);
        await page.getByRole("option", { name: "Afghanistan" }).click();
        const picked = await until(
          async () =>
            (await page.locator("#city-country").innerText()) === "Afghanistan",
        );
        await button(page, /^Delete/)
          .first()
          .click();
        const box = page.getByRole("dialog");
        await box.waitFor();
        await settle(300);
        const at = await box.boundingBox();
        const inside = (b: Box | null) =>
          !!b &&
          b.x >= 0 &&
          b.x + b.width <= 390.5 &&
          b.y >= 0 &&
          b.y + b.height <= 844.5;
        check(
          "at 390px a list and a dialog are inside the screen, and nothing scrolls sideways",
          rest &&
            withList &&
            picked &&
            inside(list) &&
            inside(at) &&
            (await noSideScroll(page)),
          { list, at, picked },
        );
      } finally {
        await page.context().close();
      }
    });

    check("no page or console errors", errors.length === 0, errors);
  } finally {
    await Promise.allSettled([browser?.close(), next?.close()]);
    if (server) {
      try {
        server.closeAllConnections();
        await new Promise((resolve) => server?.close(resolve));
      } catch {
        // ignore close errors during teardown
      }
    }
    if (adminCleanup && schema) {
      try {
        await adminCleanup.query(
          `DROP SCHEMA IF EXISTS ${quoteSchema(schema)} CASCADE`,
        );
      } catch {
        // ignore drop errors during teardown
      }
    }
    try {
      adminCleanup?.release();
    } catch {
      // ignore release errors
    }
    await setup.end().catch(() => undefined);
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
