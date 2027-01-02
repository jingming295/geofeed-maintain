// Run after `npm run build && npm run build:worker` (with `.next/static` copied
// into `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a
// geofeed_test_* database whose role may create databases, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/admin-settings.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// DESIGN.md · Settings page (ticket 9), on the production server behind HTTPS,
// with the built mail worker and two real gateways on the loopback, one on TLS
// and one on STARTTLS. The settings are one row for the whole site, so the walk
// makes a database of its own and drops it. Each face of the card is read as
// text and compared with the design contract's words.
// Never set up: the form open without a motion, the nav row, no word of it on
// any other page, and a queued email waiting. What is wrong: each problem under
// its own field, from the top, in ink and never red, the value selected, nothing
// sent. A test: every end it can have, sent for real or really refused, the
// email itself, the wait, the 11th in 15 minutes, an answer lost, and one that
// takes longer than 35 seconds. The first save: what it shows, a wrong sign-in
// password, and the waiting email that then goes out. At rest and Edit: no pixel
// of the text moves, the rows below slide and never jump, 200ms and 160ms. A
// change: old and new values, a new server's password, Back with everything
// kept. Answers that say no: limits, a lost answer, a fault, another admin's
// save, an ended session, an admin no more. A password the keys no longer open;
// settings that cannot be read; who gets in. Every face at 1280, 640, 390 and
// 320px, light and dark; the keyboard alone; reduced motion. No page or console
// error, and the SMTP password in nothing the server sent or logged.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresEmailSettings } from "../../src/infra/db/email-settings";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { utcMinute } from "../../src/modules/shared/utc-time";
import {
  startGateway,
  testCertificate,
  type GatewayScript,
} from "../mail/gateway";
import { catalogRows } from "../postgres/catalog-fixture";

const database = new URL(process.env.PG_TEST_DATABASE_URL ?? "");
assert.match(database.pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34597;
const origin = `https://localhost:${port}`;
const settingsPath = "/api/admin/settings/email";
const signInPassword = "Settings walk sign-in password";
// Told apart from everything else the site says, and looked for at the end.
const smtpPassword = "smtp-walk-Jt4!never-shown";
const nextSmtpPassword = "smtp-walk-Qp8?never-shown";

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
/** What was seen, word for word what was wanted; both are printed if not. */
const same = (label: string, seen: unknown, wanted: unknown) => {
  const ok = JSON.stringify(seen) === JSON.stringify(wanted);
  check(label, ok, ok ? "" : { seen, wanted });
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
/** An email's text, its quoted-printable undone. */
const textOf = (content: string) =>
  content
    .slice(content.indexOf("\n\n"))
    .replace(/=\n/g, "")
    .replaceAll("=3D", "=")
    .trim();
// Polls `probe` until it holds or `ms` run out; never throws.
const until = async (probe: () => Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await settle(40);
  }
};

// The minimal surface of Playwright (1.64) this walk uses; the module is
// loaded at run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Locator = {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  allInnerTexts(): Promise<string[]>;
};
type Route = {
  abort(): Promise<void>;
  continue(): Promise<void>;
  fetch(): Promise<unknown>;
  fulfill(answer: { json: unknown }): Promise<void>;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  addInitScript(script: string): Promise<void>;
  newPage(): Promise<Page>;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Clip = { x: number; y: number; width: number; height: number };
type Page = {
  goto(url: string): Promise<{ status(): number } | null>;
  reload(): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  locator(selector: string): Locator;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  mouse: { move(x: number, y: number): Promise<void> };
  // Page code goes in as a string: a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string): Promise<T>;
  route(
    url: string | RegExp,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  unroute(url: string | RegExp): Promise<void>;
  screenshot(options: { clip: Clip }): Promise<Buffer>;
  addStyleTag(options: { content: string }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  waitForURL(url: string, options?: { timeout?: number }): Promise<void>;
  on(event: string, handler: (value: never) => void): void;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  close(): Promise<void>;
};

/** One face of the card and the page around it, as read. */
type Face = {
  title: string;
  note: string;
  /** The rows by name: an input as `[value]`, the chosen half as `(TLS)`. */
  rows: Record<string, string>;
  foot: string;
  /** The line under the card. */
  below: string;
  busy: string | null;
  /** What has the focus, `*` when its text is selected. */
  focus: string;
  /** The inputs marked as wrong. */
  invalid: string[];
};

/*
 * The card as a person gets it: the words on screen and in a screen reader,
 * hidden copies and folding panels left out. An empty input reads as `[]` or
 * `[? placeholder]`, a typed password as one dot per character, a button as
 * `<Save…>` (`<-Save…->` while it cannot be pressed), the tick and the spinner
 * as `✓` and `◌`.
 */
const faceProbe = `(() => {
  const tidy = (text) => text.replace(/\\s+/g, " ").trim();
  const read = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (node.inert || !node.checkVisibility({ visibilityProperty: true })) return "";
    if (node.matches("svg.lucide-check")) return " ✓ ";
    if (node.matches("svg.animate-spin")) return " ◌ ";
    if (node.getAttribute("aria-hidden") === "true") return "";
    if (node.matches("input")) {
      const value = node.type === "password" ? "•".repeat(node.value.length) : node.value;
      return " [" + (value || (node.placeholder && "? " + node.placeholder)) + "] ";
    }
    const inside = [...node.childNodes].map(read).join("");
    if (node.matches('[role="radio"]'))
      return node.getAttribute("aria-checked") === "true" ? " (" + tidy(inside) + ") " : " " + inside + " ";
    if (node.matches("button")) return node.disabled ? " <-" + tidy(inside) + "-> " : " <" + tidy(inside) + "> ";
    return getComputedStyle(node).display.startsWith("inline") ? inside : " " + inside + " ";
  };
  const text = (node) => (node ? tidy(read(node)) : "");
  const form = document.querySelector("main form");
  const at = document.activeElement;
  const name = !at || at === document.body ? "nothing" : at.dataset.at ?? tidy([...at.childNodes].map(read).join(""));
  const selected = at?.matches?.("input") && at.value && at.selectionStart === 0 && at.selectionEnd === at.value.length;
  return {
    title: text(document.querySelector("main h1")),
    note: text(document.querySelector("main h1 ~ p") ?? document.querySelector("main header p")),
    rows: Object.fromEntries([...(form?.querySelectorAll("dl > div") ?? [])].map((row) => [text(row.querySelector("dt")), text(row.querySelector("dd"))])),
    foot: text(form?.querySelector("dl").nextElementSibling),
    below: text(form?.nextElementSibling),
    busy: form?.getAttribute("aria-busy") ?? null,
    focus: name + (selected ? "*" : ""),
    invalid: [...(form?.querySelectorAll('[aria-invalid="true"]') ?? [])].map((input) => input.dataset.at),
  };
})()`;

// Nothing on the card is growing, folding or sliding any more. The spinner and
// the colours of a button under the pointer do not count.
const restProbe = `!document.getAnimations().some((animation) =>
  animation.playState === "running" &&
  ["grid-template-rows", "opacity", "transform"].includes(animation.transitionProperty))`;

// Every panel that grew or folded, from before the page's own scripts on.
const motionTrace = `(() => {
  window.__motions = [];
  document.addEventListener("transitionrun", (event) => {
    if (event.propertyName === "grid-template-rows" && event.target.closest("form"))
      window.__motions.push(event.target.hasAttribute("data-closing") ? "folds" : "grows");
  }, true);
})();`;

// Where the card's lines stand: the top of each row, and the card's end.
const cardLines = `() => {
  const top = (each) => each.getBoundingClientRect().y;
  const form = document.querySelector("main form");
  return [...[...form.querySelectorAll("dl > div")].map(top), form.getBoundingClientRect().bottom];
}`;

// The navigation on screen, the row of the page that is open marked.
const navProbe = `[...document.querySelectorAll('nav[aria-label="Main"] a')]
  .filter((link) => link.checkVisibility())
  .map((link) => link.textContent.trim() + (link.getAttribute("aria-current") === "page" ? " (here)" : ""))`;

const sidewaysProbe =
  "document.documentElement.scrollWidth > document.documentElement.clientWidth";

// The measures a width decides: the card and the gap below it, the column of
// names, one input, the sign-in password's name, and whether anything scrolls
// sideways.
const measureProbe = `(() => {
  const box = (selector) => document.querySelector(selector)?.getBoundingClientRect();
  const row = document.querySelector("main form dl > div");
  const [name, value] = ["dt", "dd"].map((tag) => row.querySelector(tag).getBoundingClientRect());
  const input = box('main form [data-at="host"]');
  const signIn = document.querySelector('main form [data-at="currentPassword"]');
  const words = document.createRange();
  if (signIn) words.selectNodeContents(document.querySelector('label[for="' + CSS.escape(signIn.id) + '"]'));
  const [label, field] = signIn ? [words.getBoundingClientRect(), signIn.getBoundingClientRect()] : [];
  return {
    card: box("main form").width,
    gap: document.querySelector("main form").nextElementSibling.getBoundingClientRect().height,
    names: value.y >= name.bottom ? "above" : name.width,
    input: input?.width ?? null,
    lowest: Math.min(...[...document.querySelectorAll("main form dl > div")].map((each) => each.getBoundingClientRect().height)),
    signIn: !signIn ? null
      : label.bottom <= field.y + 1 ? "above"
      : label.right <= field.x && Math.abs(label.y + label.height / 2 - field.y - field.height / 2) <= 1 ? "level"
      : "off",
    sideways: ${sidewaysProbe},
  };
})()`;
type Measures = {
  card: number;
  gap: number;
  names: number | "above";
  input: number | null;
  lowest: number;
  signIn: "above" | "level" | "off" | null;
  sideways: boolean;
};

// Where a changed row's new value stands against its old one.
const turnedProbe = (row: number) => `(() => {
  const cell = document.querySelectorAll("main form dl > div")[${row}].querySelector("dd");
  const old = cell.querySelector(".line-through");
  const next = [...cell.querySelectorAll("span")].find((each) =>
    old.compareDocumentPosition(each) & Node.DOCUMENT_POSITION_FOLLOWING && getComputedStyle(each).display === "inline-block");
  const lines = document.createRange();
  lines.selectNodeContents(next);
  const [a, b, column] = [old, next, cell].map((each) => each.getBoundingClientRect());
  return {
    place: b.y < a.bottom - 2 ? "beside" : Math.abs(b.x - column.x) < 1 ? "below, at the left edge" : "below, indented",
    lines: new Set([...lines.getClientRects()].map((each) => Math.round(each.y))).size,
    inside: b.right <= column.right + 0.5,
  };
})()`;

// The page's own colours by name, so that a check reads like the contract.
const inkNames = `((token) => ({
  [token("--foreground")]: "ink",
  [token("--muted-foreground")]: "ink-secondary",
  [token("--primary")]: "accent",
  [token("--success")]: "success",
  [token("--destructive")]: "red",
}))((name) => {
  const probe = document.createElement("span");
  probe.style.color = "var(" + name + ")";
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
})`;

// The border of one wrong input, and the sentence under it.
const wrongProbe = (at: string) => `(() => {
  const names = ${inkNames};
  const input = document.querySelector('main form [data-at="${at}"]');
  const said = document.getElementById(input.getAttribute("aria-describedby"));
  const words = document.createTreeWalker(said, NodeFilter.SHOW_TEXT).nextNode();
  return [getComputedStyle(input).borderTopColor, getComputedStyle(words.parentElement).color]
    .map((color) => names[color] ?? color);
})()`;

// The line under Test: its tick, what happened, and what to do about it.
const resultProbe = `(() => {
  const names = ${inkNames};
  const line = document.querySelector('main form [role="status"] p');
  const said = line.querySelector("span.text-foreground");
  return [line.querySelector("svg"), said, said.parentElement]
    .map((part) => part && (names[getComputedStyle(part).color] ?? getComputedStyle(part).color));
})()`;

async function main() {
  const root = createPostgresPool(readPostgresConfig(process.env, "test"));
  const owned = `geofeed_test_settings_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.pathname = `/${owned}`;
  const dir = mkdtempSync(join(tmpdir(), "admin-settings-"));
  const certificate = await testCertificate();
  const gateway = await startGateway("tls", certificate);
  const upgrading = await startGateway("starttls", certificate);
  // Everything the site and its worker print.
  const printed: string[] = [];
  const errors: string[] = [];
  const sent: string[] = [];
  let pool: ReturnType<typeof createPostgresPool> | undefined;
  let server: ReturnType<typeof spawn> | undefined;
  let front: ReturnType<typeof httpsServer> | undefined;
  let browser: Browser | undefined;
  try {
    await root.query(`CREATE DATABASE "${owned}"`);
    const db = createPostgresPool(
      readPostgresConfig({ PG_TEST_DATABASE_URL: url.toString() }, "test"),
    );
    pool = db;
    const migrating = await db.connect();
    try {
      await migrateConnection(migrating);
    } finally {
      migrating.release();
    }

    const key = randomBytes(32);
    const secret = key.toString("base64");
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "production",
      // How the site and its worker come to trust a test gateway.
      NODE_EXTRA_CA_CERTS: certificate.file,
      PG_DATABASE_URL: url.toString(),
      IDENTITY_ORIGIN: origin,
      IDENTITY_PASSKEY_RP_ID: "localhost",
      IDENTITY_MFA_KEY_ID: "browser",
      IDENTITY_MFA_KEYS: JSON.stringify({ browser: secret }),
      IDENTITY_MAIL_KEY_ID: "browser",
      IDENTITY_MAIL_KEYS: JSON.stringify({ browser: secret }),
      SESSION_SECRET: randomBytes(48).toString("base64"),
      DATA_DIR: join(dir, "data"),
      FEED_STORAGE_DIR: join(dir, "feeds"),
      PORT: String(port + 1),
      HOSTNAME: "127.0.0.1",
    } as unknown as NodeJS.ProcessEnv;
    mkdirSync(join(dir, "feeds"));
    const app = spawn(process.execPath, [".next/standalone/server.js"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server = app;
    for (const stream of [app.stdout, app.stderr])
      stream.on("data", (text) => printed.push(String(text)));
    // A save needs the exact Origin, which is https: this stands where a
    // reverse proxy would.
    front = httpsServer(
      { key: certificate.key, cert: certificate.cert },
      (request, response) => {
        const through = httpRequest(
          {
            host: "127.0.0.1",
            port: port + 1,
            path: request.url,
            method: request.method,
            headers: { ...request.headers, "x-forwarded-proto": "https" },
          },
          (answer) => {
            response.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(response);
          },
        );
        through.on("error", () => response.writeHead(502).end());
        request.pipe(through);
      },
    );
    const listening = front;
    await new Promise<void>((resolve) =>
      listening.listen(port, "127.0.0.1", resolve),
    );
    assert.ok(
      await until(
        async () => (await fetch(`http://127.0.0.1:${port + 1}/api/health`)).ok,
        30_000,
      ),
      "the server never came up",
    );

    const store = new PostgresIdentityStore(db);
    const mail = {
      keys: { active: "browser", keys: { browser: key } },
      origin,
    };
    const settings = new PostgresEmailSettings(
      db,
      store,
      new PostgresCredentials(db, store, mail),
      mail,
    );
    const { full } = catalogRows(db, store);
    const signInHash = await hashPlainPassword(signInPassword);
    const account = async (email: string, role = "platform_admin") => {
      const { id } = (
        await db.query<{ id: string }>(
          `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
           VALUES ($1,$2,'argon2id',$3,'active',clock_timestamp(),'email') RETURNING id`,
          [email, signInHash, role],
        )
      ).rows[0];
      return { id, email, token: await full(id) };
    };
    const ada = await account("ada@example.test");
    const bo = await account("bo@example.test");
    const reader = await account("reader@example.test", "user");

    /** Saved settings, by Bo, without walking there. */
    const saved = async (over: Record<string, unknown> = {}) => {
      await settings.save(
        bo.token,
        {
          host: "localhost",
          port: gateway.port,
          mode: "tls",
          username: "mailer",
          password: smtpPassword,
          from: "noreply@example.test",
          ...over,
          currentPassword: signInPassword,
        },
        "walk",
      );
      await db.query("DELETE FROM identity_rate_counters");
    };
    /** No settings, no limits used, and gateways that take everything. */
    const fresh = async () => {
      await db.query("DELETE FROM email_settings");
      await db.query("DELETE FROM identity_rate_counters");
      for (const each of [gateway, upgrading]) each.script = {};
    };
    const changedNote = async () => {
      const { rows } = await db.query<{ at: Date }>(
        "SELECT changed_at AS at FROM email_settings",
      );
      return `Changed ${utcMinute(rows[0].at)} UTC by`;
    };
    /** One run of the built mail worker, which must end well. */
    const work = () =>
      new Promise<Record<string, unknown>>((resolve, reject) =>
        execFile(
          process.execPath,
          [".next/standalone/worker/mail-worker.mjs"],
          { env, timeout: 60_000 },
          (error, stdout, stderr) => {
            printed.push(stdout, stderr);
            if (error || stderr) reject(error ?? new Error(stderr));
            else resolve(JSON.parse(stdout) as Record<string, unknown>);
          },
        ),
      );
    const freePort = async () => {
      const probe = createServer();
      await new Promise<void>((resolve) =>
        probe.listen(0, "127.0.0.1", resolve),
      );
      const address = probe.address() as { port: number };
      await new Promise((resolve) => probe.close(resolve));
      return address.port;
    };

    const { chromium } = createRequire(import.meta.url)(
      process.env.PLAYWRIGHT_MODULE ?? "playwright",
    );
    browser = (await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ["--no-sandbox"],
    })) as Browser;
    const launched = browser;

    const open = async (
      token: string | null,
      { width = 1280, dark = false, still = false } = {},
    ) => {
      const context = await launched.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width, height: 1000 },
        colorScheme: dark ? "dark" : "light",
        ...(still ? { reducedMotion: "reduce" } : {}),
      });
      context.setDefaultTimeout(10_000);
      await context.addInitScript(motionTrace);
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
      page.on("pageerror", (error: Error) =>
        errors.push(`page: ${error.message.slice(0, 300)}`),
      );
      page.on(
        "console",
        (message: {
          type(): string;
          text(): string;
          location(): { url: string };
        }) => {
          if (message.type() !== "error") return;
          const from = message.location().url;
          // The browser names every refused request, and this walk asks for
          // plenty; a page that does not exist is one for a person without it.
          if (
            /Failed to load resource/.test(message.text()) &&
            (from.includes(settingsPath) || from.endsWith("/admin/settings"))
          )
            return;
          errors.push(`console: ${message.text().slice(0, 300)} (${from})`);
        },
      );
      page.on(
        "response",
        (response: { url(): string; text(): Promise<string> }) => {
          if (/\/_next\/static\//.test(response.url())) return;
          void response.text().then(
            (text) => sent.push(text),
            () => {},
          );
        },
      );
      await page.goto(`${origin}/admin/settings`);
      if ((await page.locator("main form").count()) > 0) await hydrated(page);
      return page;
    };
    // The card answers from the moment React has taken the form over.
    const hydrated = async (page: Page) =>
      assert.ok(
        await until(
          () =>
            page.evaluate<boolean>(
              `Object.keys(document.querySelector("main form")).some((key) => key.startsWith("__reactProps"))`,
            ),
          10_000,
        ),
        "the card never became usable",
      );
    const face = (page: Page) => page.evaluate<Face>(faceProbe);
    const rested = (page: Page) =>
      until(() => page.evaluate<boolean>(restProbe));
    /** The card once nothing is under way and nothing moves. */
    const still = async (page: Page) => {
      await until(async () => (await face(page)).busy === "false", 40_000);
      await rested(page);
      return face(page);
    };
    const part = (page: Page, at: string) =>
      page.locator(`main form :not([inert] *)[data-at="${at}"]`);
    const button = (page: Page, name: string) =>
      page.getByRole("button", { name, exact: true });
    const fill = async (page: Page, values: Record<string, string>) => {
      for (const [at, value] of Object.entries(values))
        await part(page, at).fill(value);
    };
    const choose = (page: Page, mode: "TLS" | "STARTTLS") =>
      page.getByRole("radio", { name: mode, exact: true }).click();
    const toTls = {
      host: "localhost",
      port: String(gateway.port),
      username: "mailer",
      password: smtpPassword,
      from: "noreply@example.test",
    };
    const dots = (text: string) => "•".repeat(text.length);

    const missing = {
      title: "This site can't send email yet.",
      note: "Sign-up and password reset emails wait until you set it up.",
    };
    const ready = {
      title: "Site settings.",
      note: "They apply to everyone who uses this site.",
    };
    const headline = ({ title, note }: Face) => ({ title, note });
    const tlsNote = "Encrypted from the start, usually port 465.";
    const starttlsNote = "Encrypted right after connecting, usually port 587.";
    const formNote = "Uses what is filled in above. Nothing is saved.";
    const openForm = {
      "SMTP server": "[? smtp.example.com]",
      Encryption: `(TLS) STARTTLS Port [465] ${tlsNote}`,
      Username: "[]",
      "SMTP password": "[]",
      From: "[? noreply@example.com]",
      Test: `[ada@example.test] <Send test email> ${formNote}`,
    };

    // A test whose answer never comes, on a page of its own from the start: the
    // page waits 35 seconds and not longer.
    const patient = await open(bo.token);
    await fill(patient, toTls);
    await patient.route(`**${settingsPath}/test`, () => {});
    const pressed = Date.now();
    await button(patient, "Send test email").click();

    await step("never set up", async () => {
      await fetch(`http://127.0.0.1:${port + 1}/api/identity/request-reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ email: reader.email }),
      });
      const queue = async () =>
        (
          await db.query<{ state: string; attempts: number }>(
            "SELECT state, attempts FROM mail_outbox",
          )
        ).rows;
      same(
        "a password reset is taken without any email settings",
        await queue(),
        [{ state: "queued", attempts: 0 }],
      );
      same("the worker waits, uses no try and ends well", await work(), {
        processed: 0,
        sent: 0,
        waiting: "not_set_up",
        states: [{ state: "queued", count: 1 }],
      });

      const page = await open(ada.token);
      const first = await face(page);
      same("never set up: the page says so", headline(first), missing);
      same("the form is open: TLS, 465, the rest empty", first.rows, openForm);
      same(
        "its foot: what a save will ask for, and no Cancel",
        [first.foot, first.below, first.focus],
        ["Saving asks for your sign-in password. <Save…>", "", "nothing"],
      );
      same(
        "it was open at first paint: no panel grew",
        await page.evaluate("window.__motions"),
        [],
      );
      same(
        "the tab",
        await page.title(),
        "Settings · Administration · Geofeed Maintain",
      );
      same(
        "each input: its name, kind and autofill",
        await page.evaluate(`[...document.querySelectorAll('main form input:not([aria-hidden="true"])')].map((input) =>
          [input.getAttribute("aria-label") ?? input.labels[0].textContent, input.type, input.autocomplete].join(", "))`),
        [
          "SMTP server, text, off",
          "Port, text, off",
          "Username, text, off",
          "SMTP password, password, new-password",
          "From, text, off",
          "Send a test to, text, off",
        ],
      );
      same(
        "the two halves are one group named Encryption, the chosen one the Tab stop",
        await page.evaluate(`(() => {
          const group = document.querySelector('main form [role="radiogroup"]');
          return [group.getAttribute("aria-label"), ...[...group.querySelectorAll('[role="radio"]')].map((radio) => radio.getAttribute("aria-checked") + " " + radio.tabIndex)];
        })()`),
        ["Encryption", "true 0", "false -1"],
      );
      same(
        "each input is described by the line under it",
        await page.evaluate(`[...document.querySelectorAll('main form input:not([aria-hidden="true"])')].map((input) => {
          const line = document.getElementById(input.getAttribute("aria-describedby"));
          return !!line && input.closest("dd").contains(line);
        })`),
        [true, true, true, true, true, true],
      );
      const rows = [
        "Overview",
        "My ASNs",
        "Locations",
        "Administration",
        "Dictionary",
        "Settings",
      ];
      same(
        "the nav row stands after Dictionary and says nothing but its name",
        [
          await page.locator("aside nav a").allInnerTexts(),
          await page.locator('aside nav a[aria-current="page"]').innerText(),
        ],
        [rows, "Settings"],
      );
      const elsewhere: string[] = [];
      for (const path of [
        "/app",
        "/manage/asns",
        "/manage/locations",
        "/admin/users",
        "/admin/dictionary",
        "/account",
      ]) {
        await page.goto(`${origin}${path}`);
        const words = await page.locator("main").innerText();
        const nav = await page.locator("aside nav a").allInnerTexts();
        if (
          /send email|SMTP|Settings/i.test(words) ||
          nav.join() !== rows.join()
        )
          elsewhere.push(path);
      }
      same("no other page mentions it", elsewhere, []);
      await page.context().close();
    });

    await step("what is wrong", async () => {
      const page = await open(ada.token);
      const posts: string[] = [];
      page.on("request", (request: { method(): string; url(): string }) => {
        if (request.method() === "POST") posts.push(request.url());
      });
      const hostWords = "Enter the SMTP server, like smtp.example.com.";
      const portWords = "Enter a port from 1 to 65535.";
      const fromWords =
        "Enter the full address emails come from, like noreply@example.com.";
      // From the top, each one found by Enter in an input of the form.
      for (const [values, at, row, words] of [
        [{}, "host", "SMTP server", `[? smtp.example.com] ${hostWords}`],
        [
          { host: "smtp.example.com:465" },
          "host",
          "SMTP server",
          `[smtp.example.com:465] ${hostWords}`,
        ],
        [
          { host: "smtp.example.com", port: "" },
          "port",
          "Encryption",
          `(TLS) STARTTLS Port [] ${portWords}`,
        ],
        [
          { port: "70000" },
          "port",
          "Encryption",
          `(TLS) STARTTLS Port [70000] ${portWords}`,
        ],
        [
          { port: "587" },
          "port",
          "Encryption",
          "(TLS) STARTTLS Port [587] TLS doesn't use port 587. Use 465, or switch to STARTTLS.",
        ],
        [{ port: "465" }, "username", "Username", "[] Enter the username."],
        [
          { username: "mailer" },
          "password",
          "SMTP password",
          "[] Enter the SMTP password.",
        ],
        [
          { password: "as typed" },
          "from",
          "From",
          `[? noreply@example.com] ${fromWords}`,
        ],
        [
          { from: "Site <noreply@example.com>" },
          "from",
          "From",
          `[Site <noreply@example.com>] ${fromWords}`,
        ],
      ] as [Record<string, string>, string, string, string][]) {
        await fill(page, values);
        await part(page, "username").click();
        await page.keyboard.press("Enter");
        const seen = await face(page);
        const typed = /^\[(?!\?|\])|Port \[(?!\])/.test(words);
        same(
          `${words.slice(words.indexOf("]") + 2)} (${JSON.stringify(values)})`,
          [seen.rows[row], seen.invalid, seen.focus, seen.foot, seen.busy],
          [
            words,
            [at],
            typed ? `${at}*` : at,
            "Saving asks for your sign-in password. <Save…>",
            "false",
          ],
        );
      }
      await settle(200);
      const focused = await page.evaluate(wrongProbe("from"));
      await page.keyboard.press("Tab");
      await settle(200);
      same(
        "a wrong input keeps the blue focus, then an ink border; its sentence is ink",
        [focused, await page.evaluate(wrongProbe("from"))],
        [
          ["accent", "ink"],
          ["ink", "ink"],
        ],
      );
      await part(page, "from").fill("noreply@example.com");
      const mended = await face(page);
      same(
        "one change puts it right",
        [mended.rows.From, mended.invalid],
        ["[noreply@example.com]", []],
      );
      await part(page, "to").fill("nobody");
      await part(page, "to").click();
      await page.keyboard.press("Enter");
      const lost = await face(page);
      same(
        "Enter in the recipient tests, and a recipient is needed",
        [lost.rows.Test, lost.invalid, lost.focus],
        [
          "[nobody] <Send test email> Enter the full address to send the test to.",
          ["to"],
          "to*",
        ],
      );

      // The port follows the encryption while it is a usual one.
      const ports: string[] = [];
      for (const [mode, typed] of [
        ["STARTTLS", null],
        ["TLS", null],
        ["STARTTLS", ""],
        ["TLS", "2525"],
        ["STARTTLS", null],
        ["STARTTLS", "465"],
      ] as const) {
        if (typed !== null) await part(page, "port").fill(typed);
        await choose(page, mode);
        ports.push((await face(page)).rows.Encryption);
      }
      same(
        "465, 587 and an empty port follow the encryption; 2525 stays; taking the chosen one again changes nothing",
        ports,
        [
          `TLS (STARTTLS) Port [587] ${starttlsNote}`,
          `(TLS) STARTTLS Port [465] ${tlsNote}`,
          `TLS (STARTTLS) Port [587] ${starttlsNote}`,
          `(TLS) STARTTLS Port [2525] ${tlsNote}`,
          `TLS (STARTTLS) Port [2525] ${starttlsNote}`,
          `TLS (STARTTLS) Port [465] ${starttlsNote}`,
        ],
      );
      await button(page, "Save…").click();
      same(
        "STARTTLS does not go with 465",
        (await face(page)).rows.Encryption,
        "TLS (STARTTLS) Port [465] STARTTLS doesn't use port 465. Use 587, or switch to TLS.",
      );
      same("none of it left the browser", posts, []);
      await page.context().close();
    });

    await step("a test", async () => {
      await fresh();
      const page = await open(ada.token);
      const test = async () => {
        await button(page, "Send test email").click();
        const seen = await still(page);
        return [seen.rows.Test, seen.focus];
      };
      const line = (words: string) => [
        `[ada@example.test] <Send test email> ${words}`,
        "test",
      ];
      await fill(page, toTls);

      // The wait, held so that it can be looked at.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**${settingsPath}/test`, async (route) => {
        await held;
        await route.continue();
      });
      await button(page, "Send test email").click();
      await until(async () => (await face(page)).busy === "true");
      const waiting = await face(page);
      same(
        "while a test runs, everything stands still and says so",
        [waiting.rows.Test, waiting.foot, waiting.busy],
        [
          "[ada@example.test] <-◌ Sending…-> Contacting localhost. This can take up to 30 seconds.",
          "Saving asks for your sign-in password. <-Save…->",
          "true",
        ],
      );
      same(
        "no input, half or button of the card can be used meanwhile",
        await page.evaluate(
          `[...document.querySelectorAll("main form :is(input, button)")].filter((each) => !each.disabled).length`,
        ),
        0,
      );
      release();
      const accepted =
        "✓ localhost accepted it. Check that it arrived at ada@example.test.";
      const done = await still(page);
      same("accepted, over TLS", [done.rows.Test, done.focus], line(accepted));
      await page.unroute(`**${settingsPath}/test`);
      same(
        "a green tick, what happened in ink, what to do in ink-secondary",
        await page.evaluate(resultProbe),
        ["success", "ink", "ink-secondary"],
      );
      const [email] = gateway.messages.splice(0);
      const [head] = email.content.split("\n\n");
      check(
        "the email itself: from the form's address to the recipient, who sent it and why, in three lines",
        email.from === "noreply@example.test" &&
          email.to === "ada@example.test" &&
          /^Subject: Test email from Geofeed Maintain$/m.test(head) &&
          /^Content-Type: text\/plain/m.test(head) &&
          new RegExp(
            `^This is a test email\\.\\nAn administrator of ${origin} sent it to check that the site can send email\\. You don't need to do anything\\.\\nSent \\d{1,2} [A-Z][a-z]{2,3} \\d{4} \\d\\d:\\d\\d UTC\\.$`,
          ).test(textOf(email.content)),
        email,
      );
      same("the login it used", gateway.logins.splice(0), [
        { user: "mailer", password: smtpPassword },
      ]);

      // Only the recipient changed: the line goes, the verdict stays.
      await part(page, "to").fill("bo@example.test");
      same(
        "another recipient: the line is a note again",
        (await face(page)).rows.Test,
        `[bo@example.test] <Send test email> ${formNote}`,
      );
      await part(page, "to").fill("ada@example.test");

      const nothing = "Nothing was sent.";
      for (const [name, script, words] of [
        [
          "login",
          { reply: { auth: "535 no" } },
          `localhost refused the username or password. ${nothing} Check both and try again.`,
        ],
        [
          "sender",
          { reply: { mail: "553 no" } },
          `localhost refused noreply@example.test as the sender. ${nothing} Check the From address.`,
        ],
        [
          "recipient",
          { reply: { rcpt: "550 no" } },
          `localhost refused ada@example.test as the recipient. ${nothing} Try another address.`,
        ],
        [
          "not accepted",
          { reply: { end: "554 no" } },
          `localhost didn't accept the email. ${nothing} Your email provider can say why.`,
        ],
        [
          "lost after the content",
          { drop: "end" },
          "Couldn't tell whether the test was sent. Check ada@example.test, or try again.",
        ],
      ] as [string, GatewayScript, string][]) {
        gateway.script = script;
        same(`${name}, over TLS`, await test(), line(words));
      }
      gateway.script = {};
      const silent = await freePort();
      await part(page, "port").fill(String(silent));
      same(
        "nobody there",
        await test(),
        line(
          `Couldn't reach localhost on port ${silent}. ${nothing} Check the server and port.`,
        ),
      );
      await part(page, "port").fill(String(upgrading.port));
      const unencrypted = `Couldn't set up an encrypted connection to localhost. ${nothing} Check the server, encryption and port.`;
      same("TLS where STARTTLS is spoken", await test(), line(unencrypted));
      await choose(page, "STARTTLS");
      upgrading.script = { withholds: ["STARTTLS"] };
      same("a gateway without encryption", await test(), line(unencrypted));
      upgrading.script = { reply: { auth: "535 no" } };
      same(
        "login, over STARTTLS",
        await test(),
        line(
          `localhost refused the username or password. ${nothing} Check both and try again.`,
        ),
      );

      // That was the tenth: one accepted, five refusals, four more.
      const contacted = upgrading.connections;
      same(
        "the eleventh in 15 minutes never reaches the gateway",
        [await test(), upgrading.connections],
        [line("Too many test emails. Try again in 15 minutes."), contacted],
      );
      await db.query("DELETE FROM identity_rate_counters");
      upgrading.script = {};
      same("accepted, over STARTTLS", await test(), line(accepted));
      same(
        "one email, encrypted before the login",
        [
          upgrading.messages.splice(0).map(({ from, to }) => `${from} ${to}`),
          upgrading.inTheClear.filter(
            (each) => !/^(EHLO|STARTTLS|QUIT)/.test(each),
          ),
        ],
        [["noreply@example.test ada@example.test"], []],
      );

      await page.route(`**${settingsPath}/test`, async (route) => {
        await route.fetch();
        await route.abort();
      });
      same(
        "an answer lost on its way",
        await test(),
        line(
          "Couldn't tell whether the test was sent. Check ada@example.test, or try again.",
        ),
      );
      await page.unroute(`**${settingsPath}/test`);
      await db.query(
        "ALTER TABLE identity_rate_counters RENAME TO out_of_reach",
      );
      const fault = await test().finally(() =>
        db.query("ALTER TABLE out_of_reach RENAME TO identity_rate_counters"),
      );
      same(
        "the site's own fault",
        fault,
        line(`Couldn't send the test. ${nothing} Try again.`),
      );
      same(
        "and none of it saved anything",
        (await db.query("SELECT 1 FROM email_settings")).rowCount,
        0,
      );
      await page.context().close();
    });

    await step("the first save", async () => {
      await fresh();
      upgrading.messages.length = 0;
      const page = await open(ada.token);
      // The lines a screen reader hears: under Test, under the card, and under
      // the Public pages card below.
      await page.evaluate(
        `void (window.__announced = [...document.querySelectorAll('main [role="status"]')])`,
      );
      await fill(page, { ...toTls, host: " LocalHost " });
      await button(page, "Save…").click();
      const untested = await still(page);
      same(
        "before a first save: what it would be, without old values",
        untested.rows,
        {
          "SMTP server": "localhost",
          Encryption: `TLS, port ${gateway.port}`,
          Username: "mailer",
          "SMTP password": "The one you typed",
          From: "noreply@example.test",
          Test: "Not tested with these settings.",
        },
      );
      const through =
        "Sign-up and password reset emails will go out through localhost.";
      same(
        "its foot asks for the sign-in password and nothing else",
        [headline(untested), untested.foot, untested.focus],
        [
          missing,
          `Your sign-in password [] <Save settings> <Back> ${through}`,
          "currentPassword",
        ],
      );
      same(
        "the SMTP password's input is gone; the one left is the sign-in password's",
        await page.evaluate(
          `[...document.querySelectorAll('main form input:not([aria-hidden="true"])')].map((input) => [input.dataset.at, input.type, input.autocomplete].join(", "))`,
        ),
        ["currentPassword, password, current-password"],
      );

      await button(page, "Back").click();
      const back = await still(page);
      same(
        "Back: everything is still there, the SMTP password too",
        [back.rows["SMTP server"], back.rows["SMTP password"], back.focus],
        ["[ LocalHost ]", `[${dots(smtpPassword)}]`, "host"],
      );
      gateway.script = { reply: { auth: "535 no" } };
      await button(page, "Send test email").click();
      await still(page);
      await button(page, "Save…").click();
      same(
        "a failed test is mentioned, and stops nobody",
        (await still(page)).rows.Test,
        "The last test with these settings failed.",
      );
      await button(page, "Back").click();
      await rested(page);
      gateway.script = {};
      await button(page, "Send test email").click();
      await still(page);
      await part(page, "to").fill("someone@example.test");
      await button(page, "Save…").click();
      same(
        "a test that went through is too, whoever it was for",
        (await still(page)).rows.Test,
        "✓ A test with these settings was accepted.",
      );

      await page.keyboard.press("Enter");
      const unfilled = await still(page);
      same(
        "no sign-in password",
        [unfilled.foot, unfilled.invalid, unfilled.focus],
        [
          "Your sign-in password [] <Save settings> <Back> Enter your sign-in password.",
          ["currentPassword"],
          "currentPassword",
        ],
      );
      const wrong = "not the password at all";
      await part(page, "currentPassword").fill(wrong);
      await page.keyboard.press("Enter");
      const refused = await still(page);
      same(
        "a wrong one: nothing changed, and it is selected",
        [refused.foot, refused.invalid, refused.focus],
        [
          `Your sign-in password [${dots(wrong)}] <Save settings> <Back> Your sign-in password didn't match. Nothing changed.`,
          ["currentPassword"],
          "currentPassword*",
        ],
      );
      same(
        "nothing is saved yet",
        (await db.query("SELECT 1 FROM email_settings")).rowCount,
        0,
      );

      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let asked = 0;
      await page.route(`**${settingsPath}`, async (route) => {
        asked += 1;
        await held;
        await route.continue();
      });
      await page.keyboard.type(signInPassword);
      await page.keyboard.press("Enter");
      await until(async () => (await face(page)).busy === "true");
      await page.evaluate(
        `document.querySelector("main form").requestSubmit()`,
      );
      same(
        "while it saves, the card stands still",
        (await face(page)).foot,
        `Your sign-in password [${dots(signInPassword)}] <-◌ Saving…-> <-Back-> ${through}`,
      );
      release();
      const after = await still(page);
      await page.unroute(`**${settingsPath}`);
      same("pressed twice, it was sent once", asked, 1);
      const rows = {
        "SMTP server": "localhost",
        Encryption: `TLS, port ${gateway.port}`,
        Username: "mailer",
        "SMTP password": "Set",
        From: "noreply@example.test",
        Test: "[someone@example.test] <Send test email> Uses the settings above.",
      };
      const note = `${await changedNote()} ada@example.test. <Edit>`;
      same("saved: the card at rest, with the new values", after.rows, rows);
      same(
        "the page's sentence turned, the line under the card, the focus on Edit",
        [headline(after), after.foot, after.below, after.focus],
        [
          ready,
          note,
          "✓ Saved. New emails go out through localhost. Any that were waiting follow within a minute.",
          "edit",
        ],
      );

      same(
        "the lines that are announced were there all along",
        await page.evaluate(
          "window.__announced.map((each) => each.isConnected)",
        ),
        [true, true, true],
      );

      gateway.messages.length = 0;
      same("the email that was waiting goes out now", await work(), {
        processed: 1,
        sent: 1,
        states: [{ state: "succeeded", count: 1 }],
      });
      const [reset] = gateway.messages.splice(0);
      check(
        "it is the password reset, from the saved address",
        reset.from === "noreply@example.test" &&
          reset.to === reader.email &&
          textOf(reset.content).includes(
            `${origin}/identity/login?mode=reset-password`,
          ),
        { from: reset.from, to: reset.to },
      );

      await part(page, "to").fill("ada@example.test");
      await button(page, "Send test email").click();
      const tested = await still(page);
      same(
        "at rest a test goes through what is saved, the password it never showed included",
        [tested.rows.Test, tested.focus, gateway.logins.at(-1)],
        [
          "[ada@example.test] <Send test email> ✓ localhost accepted it. Check that it arrived at ada@example.test.",
          "test",
          { user: "mailer", password: smtpPassword },
        ],
      );
      await page.reload();
      await hydrated(page);
      const reloaded = await face(page);
      same(
        "a reload shows the same, without the line",
        [headline(reloaded), reloaded.rows, reloaded.foot, reloaded.below],
        [
          ready,
          {
            ...rows,
            Test: "[ada@example.test] <Send test email> Uses the settings above.",
          },
          note,
          "",
        ],
      );
      const source = await page.content();
      check(
        "and neither password is anywhere in the page",
        source.includes("noreply@example.test") &&
          ![smtpPassword, signInPassword].some((each) => source.includes(each)),
      );
      await page.context().close();
    });

    await step("at rest, and Edit", async () => {
      await fresh();
      await saved();
      const page = await open(ada.token);
      const form = {
        "SMTP server": "[localhost]",
        Encryption: `(TLS) STARTTLS Port [${gateway.port}] ${tlsNote}`,
        Username: "[mailer]",
        "SMTP password": "[? Leave blank to keep the saved one]",
        From: "[noreply@example.test]",
        Test: `[ada@example.test] <Send test email> ${formNote}`,
      };
      same(
        "Edit is named for what it edits",
        await page.evaluate(
          `document.querySelector('main form [data-at="edit"]').getAttribute("aria-label")`,
        ),
        "Edit email settings",
      );
      await part(page, "edit").click();
      const editing = await still(page);
      same(
        "Edit: the same rows as inputs, the focus on the first",
        [editing.rows, editing.foot, editing.focus],
        [
          form,
          "The old settings stay in use until you save. <Save…> <Cancel>",
          "host",
        ],
      );
      await page.keyboard.press("Enter");
      const unchanged = await still(page);
      same(
        "nothing changed: it says so under the card and stays",
        [unchanged.below, unchanged.focus, unchanged.foot],
        ["You haven't changed anything.", "review", editing.foot],
      );
      await part(page, "username").fill("someone-else");
      same("a change takes that line away", (await face(page)).below, "");
      await button(page, "Cancel").click();
      const cancelled = await still(page);
      same(
        "Cancel: back as it was, the focus on Edit",
        [cancelled.rows.Username, cancelled.focus],
        ["mailer", "edit"],
      );
      await part(page, "edit").click();
      same(
        "and what was typed is gone",
        (await still(page)).rows.Username,
        "[mailer]",
      );
      await button(page, "Cancel").click();
      await rested(page);

      // The text of a row, read and as an input, pixel by pixel: what an input
      // adds around it is taken off first.
      await page.addStyleTag({
        content:
          "main form input { border-color: transparent !important; box-shadow: none !important; caret-color: transparent !important; transition: none !important }",
      });
      const spots = `[...document.querySelectorAll("main form dl > div")].map((row) => {
        const { x, y, width, height } = row.getBoundingClientRect();
        return { x: x + 2, y: y + 2, width: Math.min(width - 4, 600), height: Math.min(height, 52) - 4 };
      })`;
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.mouse.move(0, 0);
        await settle(150);
        const shots = async () => {
          await page.evaluate("document.activeElement.blur()");
          const all = await page.evaluate<Clip[]>(spots);
          const rows: string[] = [];
          for (const at of [0, 2, 4])
            rows.push(
              (await page.screenshot({ clip: all[at] })).toString("base64"),
            );
          return rows;
        };
        const before = await shots();
        await part(page, "edit").click();
        await rested(page);
        await page.mouse.move(0, 0);
        const inputs = await shots();
        same(
          `${width}px: server, username and From stay on the same pixels`,
          inputs.map((shot, i) => shot === before[i]),
          [true, true, true],
        );
        await button(page, "Cancel").click();
        await rested(page);
      }

      // Each press, with every motion held at one instant after another. At the
      // first the rows still stand where they stood, so whatever moves then
      // slides; at the last they stand where they come to rest; and on the way
      // no row goes past its new place. The card's end may, by a few pixels:
      // before a save the rows fold in 160ms while the foot grows in 200ms.
      let farthest = 0;
      const press = async (name: string) => {
        const { path, motions } = await page.evaluate<{
          path: number[][];
          motions: string[];
        }>(`(async () => {
          const stand = ${cardLines};
          const path = [stand()];
          [...document.querySelectorAll("main form button")]
            .find((each) => each.textContent === ${JSON.stringify(name)} && !each.closest("[inert]")).click();
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          const motions = document.getAnimations().filter((each) => each.transitionProperty === "grid-template-rows");
          const lasts = (each) => each.effect.getTiming().duration;
          for (const each of motions) each.pause();
          for (let at = 0; at <= 200; at += 10) {
            for (const each of motions) each.currentTime = Math.min(at, lasts(each));
            path.push(stand());
          }
          const kinds = motions.map((each) =>
            (each.effect.target.hasAttribute("data-closing") ? "folds " : "grows ") + lasts(each));
          for (const each of motions) { each.currentTime = 0; each.play(); }
          return { path, motions: [...new Set(kinds)].sort() };
        })()`);
        await rested(page);
        path.push(await page.evaluate<number[]>(`(${cardLines})()`));
        const shift = (from: number[], to: number[]) =>
          from.slice(0, 6).map((top, i) => Math.round(to[i] - top));
        const passes = path[0].map((_, i) => {
          const line = path.slice(1).map((lines) => lines[i]);
          const ends = [line[0], line[line.length - 1]];
          const [low, high] = [Math.min(...ends), Math.max(...ends)];
          return Math.round(
            Math.max(...line.map((at) => Math.max(low - at, at - high))),
          );
        });
        farthest = Math.max(farthest, passes[6]);
        return {
          jumps: shift(path[0], path[1]),
          lands: shift(path[path.length - 2], path[path.length - 1]),
          passes: passes.slice(0, 6),
          motions,
        };
      };
      for (const width of [1280, 800, 390, 320]) {
        await page.setViewportSize({ width, height: 1400 });
        await settle(150);
        farthest = 0;
        const seen: Record<string, unknown> = {};
        seen.Edit = await press("Edit");
        seen.Cancel = await press("Cancel");
        await press("Edit");
        await part(page, "username").fill("mailer2");
        seen["Save…"] = await press("Save…");
        seen.Back = await press("Back");
        await press("Cancel");
        const none = [0, 0, 0, 0, 0, 0];
        const straight = { jumps: none, lands: none, passes: none };
        same(
          `${width}px: the rows slide straight to their new places and never jump, 200ms out and 160ms back`,
          seen,
          {
            Edit: { ...straight, motions: ["grows 200"] },
            Cancel: { ...straight, motions: ["folds 160"] },
            "Save…": { ...straight, motions: ["folds 160", "grows 200"] },
            Back: { ...straight, motions: ["folds 160", "grows 200"] },
          },
        );
        check(
          `${width}px: and the card's end does not bounce`,
          farthest <= 12,
          `${farthest}px past its place at most`,
        );
      }
      await page.context().close();
    });

    await step("a change", async () => {
      await fresh();
      await saved();
      const page = await open(ada.token);
      await part(page, "edit").click();
      await part(page, "host").fill("127.0.0.1");
      same(
        "another server: its password belongs there",
        (await face(page)).rows["SMTP password"],
        "[? The new server's password]",
      );
      const belongs =
        "Enter the password for 127.0.0.1. The saved one is only ever sent to localhost.";
      for (const name of ["Save…", "Send test email"]) {
        await button(page, name).click();
        const stopped = await still(page);
        same(
          `${name} without it`,
          [stopped.rows["SMTP password"], stopped.focus, gateway.connections],
          [
            `[? The new server's password] ${belongs}`,
            "password",
            gateway.connections,
          ],
        );
      }
      await choose(page, "STARTTLS");
      await fill(page, {
        port: String(upgrading.port),
        password: nextSmtpPassword,
      });
      await button(page, "Save…").click();
      const review = await still(page);
      same(
        "before a save: from the old value to the new one, the rest quiet",
        review.rows,
        {
          "SMTP server": "from localhost to 127.0.0.1",
          Encryption: `from TLS, port ${gateway.port} to STARTTLS, port ${upgrading.port}`,
          Username: "mailer",
          "SMTP password": "Replaced with the one you typed",
          From: "noreply@example.test",
          Test: "Not tested with these settings.",
        },
      );
      same(
        "the old value is struck out, the arrow only drawn, and what stays is ink-secondary",
        await page.evaluate(`(() => {
          const [server, , username] = document.querySelectorAll("main form dl > div dd");
          const old = server.querySelector(".line-through");
          const muted = getComputedStyle(document.querySelector("main form dt")).color;
          return [old.textContent, old.nextElementSibling.textContent.trim(), old.nextElementSibling.getAttribute("aria-hidden"), getComputedStyle(username.querySelector("span")).color === muted];
        })()`),
        ["localhost", "→", "true", true],
      );
      await part(page, "currentPassword").fill(signInPassword);
      await button(page, "Save settings").click();
      const after = await still(page);
      same(
        "saved, and nobody was waiting",
        [
          after.rows["SMTP server"],
          after.rows.Encryption,
          after.rows["SMTP password"],
          after.below,
          after.focus,
        ],
        [
          "127.0.0.1",
          `STARTTLS, port ${upgrading.port}`,
          "Set",
          "✓ Saved. New emails go out through 127.0.0.1.",
          "edit",
        ],
      );
      await button(page, "Send test email").click();
      await still(page);
      same(
        "the new password went to the new server alone",
        [
          upgrading.logins.at(-1),
          gateway.logins.some((each) => each.password === nextSmtpPassword),
        ],
        [{ user: "mailer", password: nextSmtpPassword }, false],
      );
      await part(page, "edit").click();
      same("Edit takes the line away", (await still(page)).below, "");

      // Only the username: the password's input may stay blank.
      await part(page, "username").fill("mailer@example.test");
      await button(page, "Save…").click();
      same(
        "a blank password stays as it is",
        (await still(page)).rows["SMTP password"],
        "Set",
      );
      await part(page, "currentPassword").fill(signInPassword);
      await page.keyboard.press("Enter");
      await still(page);
      await button(page, "Send test email").click();
      await still(page);
      same("and is the one that is used", upgrading.logins.at(-1), {
        user: "mailer@example.test",
        password: nextSmtpPassword,
      });
      same(
        "each save is on record, by what it changed and never with a value",
        (
          await db.query(
            "SELECT metadata->>'changed' AS changed FROM identity_audit_events WHERE action = 'save_email_settings' AND actor_user_id = $1 ORDER BY created_at DESC LIMIT 2",
            [ada.id],
          )
        ).rows.map((row) => row.changed),
        ["username", "server, encryption, port, SMTP password"],
      );
      await page.context().close();
    });

    await step("answers that say no", async () => {
      await fresh();
      await saved();
      const page = await open(ada.token);
      const toReview = async (username: string) => {
        await part(page, "edit").click();
        await part(page, "username").fill(username);
        await button(page, "Save…").click();
        await still(page);
      };
      const submit = async (password: string) => {
        await part(page, "currentPassword").fill(password);
        await page.keyboard.press("Enter");
        const seen = await still(page);
        return [seen.foot.replace(/^.*<Back> /, ""), seen.invalid, seen.focus];
      };
      await toReview("second");
      for (let tries = 0; tries < 5; tries++) await submit("wrong again");
      same(
        "the sixth try in 15 minutes: no fault of this password",
        await submit(signInPassword),
        ["Too many attempts. Try again in 15 minutes.", [], "currentPassword*"],
      );
      await db.query(
        "ALTER TABLE identity_rate_counters RENAME TO out_of_reach",
      );
      const fault = await submit(signInPassword).finally(() =>
        db.query("ALTER TABLE out_of_reach RENAME TO identity_rate_counters"),
      );
      same("the site's own fault", fault, [
        "Couldn't save the settings. Nothing changed.",
        [],
        "currentPassword*",
      ]);
      same(
        "none of them saved anything",
        (await db.query("SELECT username FROM email_settings")).rows,
        [{ username: "mailer" }],
      );
      await db.query("DELETE FROM identity_rate_counters");
      await page.route(`**${settingsPath}`, async (route) => {
        await route.fetch();
        await route.abort();
      });
      same("an answer lost on its way", await submit(signInPassword), [
        "Couldn't tell whether the settings were saved. Reload to check.",
        [],
        "currentPassword*",
      ]);
      await page.unroute(`**${settingsPath}`);
      await page.reload();
      await hydrated(page);
      same(
        "and the reload shows that they were",
        (await face(page)).rows.Username,
        "second",
      );

      // Somebody else saves while this page is open.
      await saved({ host: "127.0.0.1", username: "third" });
      await button(page, "Send test email").click();
      await still(page);
      await until(
        async () => (await face(page)).rows["SMTP server"] === "127.0.0.1",
      );
      const behind = await still(page);
      same(
        "at rest, a refused test brings in what is saved now",
        [
          behind.rows["SMTP server"],
          behind.rows.Username,
          behind.rows.Test,
          behind.focus,
        ],
        [
          "127.0.0.1",
          "third",
          "[ada@example.test] <Send test email> Couldn't send the test. Nothing was sent. Try again.",
          "test",
        ],
      );
      await toReview("fourth");
      await saved({ host: "localhost", username: "fifth" });
      await part(page, "currentPassword").fill(signInPassword);
      await page.keyboard.press("Enter");
      const returned = await still(page);
      same(
        "a save the server sends back: the form again, with the reason in its place",
        [
          returned.rows["SMTP server"],
          returned.rows.Username,
          returned.rows["SMTP password"],
          returned.focus,
          returned.foot,
        ],
        [
          "[127.0.0.1]",
          "[fourth]",
          "[? The new server's password] Enter the password for 127.0.0.1. The saved one is only ever sent to localhost.",
          "password",
          "The old settings stay in use until you save. <Save…> <Cancel>",
        ],
      );
      same(
        "and the other admin's settings stand",
        (await db.query("SELECT host, username FROM email_settings")).rows,
        [{ host: "localhost", username: "fifth" }],
      );
      await page.context().close();

      // A session that ended, and an admin who is one no more.
      const cy = await account("cy@example.test");
      const ended = await open(cy.token);
      await store.revokeCurrentSession(cy.token);
      await button(ended, "Send test email").click();
      await ended.waitForURL(`${origin}/identity/login`, { timeout: 10_000 });
      check("an ended session goes to sign-in", true);
      await ended.context().close();
      const di = await account("di@example.test");
      const demoted = await open(di.token);
      await db.query("UPDATE users SET role = 'user' WHERE id = $1", [di.id]);
      await button(demoted, "Send test email").click();
      const gone = await until(
        async () =>
          (await demoted.locator("main form").count()) === 0 &&
          /404|not found/i.test(
            await demoted.evaluate<string>("document.body.innerText"),
          ),
        10_000,
      );
      check("an admin no more finds no page", gone);
      await demoted.context().close();
    });

    await step("a password nobody can open", async () => {
      await fresh();
      await saved();
      await db.query("UPDATE email_settings SET password_key_id = 'retired'");
      const worked = await work();
      same(
        "the worker waits for it",
        [worked.waiting, worked.processed],
        ["password_unreadable", 0],
      );
      const page = await open(ada.token);
      const first = await face(page);
      same(
        "as never set up, with the other fields filled in",
        [headline(first), first.rows, first.foot, first.focus],
        [
          missing,
          {
            "SMTP server": "[localhost]",
            Encryption: `(TLS) STARTTLS Port [${gateway.port}] ${tlsNote}`,
            Username: "[mailer]",
            "SMTP password": "[]",
            From: "[noreply@example.test]",
            Test: `[ada@example.test] <Send test email> ${formNote}`,
          },
          "Saving asks for your sign-in password. <Save…>",
          "nothing",
        ],
      );
      await button(page, "Save…").click();
      same(
        "there is nothing to keep",
        (await still(page)).rows["SMTP password"],
        "[] Enter the SMTP password.",
      );
      await fill(page, { username: "mailer2", password: nextSmtpPassword });
      await button(page, "Save…").click();
      const review = await still(page);
      same(
        "the old values are still listed",
        [
          review.rows["SMTP server"],
          review.rows.Username,
          review.rows["SMTP password"],
        ],
        [
          "localhost",
          "from mailer to mailer2",
          "Replaced with the one you typed",
        ],
      );
      await part(page, "currentPassword").fill(signInPassword);
      await page.keyboard.press("Enter");
      const after = await still(page);
      same(
        "and saving it reads like a first save",
        [headline(after), after.below],
        [
          ready,
          "✓ Saved. New emails go out through localhost. Any that were waiting follow within a minute.",
        ],
      );
      await page.context().close();
    });

    await step("settings out of reach, and who gets in", async () => {
      await db.query("ALTER TABLE email_settings RENAME TO out_of_reach");
      try {
        const page = await open(ada.token);
        same(
          "unreadable is never called not set up: the sentence, one line, no card",
          [
            headline(await face(page)),
            // The second is the Public pages section's, which has nothing to say.
            await page.locator('main [role="status"]').allInnerTexts(),
            await page.locator("main form").count(),
          ],
          [ready, ["Couldn't load the settings. Reload to try again.", ""], 0],
        );
        await page.context().close();
      } finally {
        await db.query("ALTER TABLE out_of_reach RENAME TO email_settings");
      }
      const context = await launched.newContext({ ignoreHTTPSErrors: true });
      await context.addCookies([
        { name: "geofeed_pg_session", value: reader.token, url: origin },
      ]);
      const other = await context.newPage();
      const answer = await other.goto(`${origin}/admin/settings`);
      const status = answer?.status();
      await other.goto(`${origin}/app`);
      same(
        "another account: no such page, and no row for it",
        [status, await other.locator("aside nav a").allInnerTexts()],
        [404, ["Overview", "My ASNs", "Locations"]],
      );
      await context.close();
      const visitor = await open(null);
      same("signed out: sign-in", visitor.url(), `${origin}/identity/login`);
      await visitor.context().close();
    });

    await step("widths and themes", async () => {
      await fresh();
      const host = "smtp.eu-central-1.mail-relay.example.com";
      const from = "geofeed-notifications@mail-relay.eu-central-1.example.com";
      const shorter = "mail-relay.example.com";
      for (const [width, dark] of [
        [1280, false],
        [1280, true],
        [640, false],
        [640, true],
        [390, false],
        [390, true],
        [320, false],
        [320, true],
      ] as const) {
        await fresh();
        const page = await open(ada.token, { width, dark });
        const name = `${width}px ${dark ? "dark" : "light"}`;
        const measured: Record<string, Measures> = {};
        const measure = async (state: string) => {
          await rested(page);
          measured[state] = await page.evaluate<Measures>(measureProbe);
        };
        const again = async () => {
          await page.reload();
          await hydrated(page);
        };
        /** Holds one route's answers back, so that the wait can be measured. */
        const hold = async (url: string, answer: (route: Route) => unknown) => {
          let release = () => {};
          const held = new Promise<void>((resolve) => (release = resolve));
          await page.route(url, async (route) => {
            await held;
            await answer(route);
          });
          return release;
        };
        await measure("never set up");
        await saved();
        await db.query("ALTER TABLE email_settings RENAME TO out_of_reach");
        let unread: unknown;
        try {
          await page.reload();
          unread = [
            headline(await face(page)),
            await page.locator("main form").count(),
            await page.evaluate(sidewaysProbe),
          ];
        } finally {
          await db.query("ALTER TABLE out_of_reach RENAME TO email_settings");
        }
        same(
          `${name}: settings that cannot be read: no card, no sideways scroll`,
          unread,
          [ready, 0, false],
        );
        await db.query("UPDATE email_settings SET password_key_id = 'retired'");
        await again();
        await measure("a password nobody can open");
        await saved();
        await again();
        await measure("at rest");
        const colors: unknown[] = [];
        const waits: unknown[] = [];
        await part(page, "edit").click();
        await measure("being changed");
        await part(page, "host").fill("no server");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Tab");
        await settle(200);
        colors.push(await page.evaluate(wrongProbe("host")));
        await measure("a wrong value");
        await fill(page, { host, from, password: nextSmtpPassword });
        // A name nobody answers to: the gateway's part is played here.
        const tell = await hold(`**${settingsPath}/test`, (route) =>
          route.fulfill({
            json: { code: 0, message: "", data: { result: "encryption" } },
          }),
        );
        await button(page, "Send test email").click();
        await measure("a test under way");
        waits.push((await face(page)).busy);
        tell();
        await still(page);
        colors.push(await page.evaluate(resultProbe));
        await measure("a failed test");
        await button(page, "Save…").click();
        await measure("before a save");
        const turned = [];
        for (const row of [0, 4])
          turned.push(
            await page.evaluate<Record<"place" | "lines" | "inside", unknown>>(
              turnedProbe(row),
            ),
          );
        await part(page, "currentPassword").fill("not the password");
        await page.keyboard.press("Enter");
        await still(page);
        await page.keyboard.press("Tab");
        await settle(200);
        colors.push(await page.evaluate(wrongProbe("currentPassword")));
        await measure("a refused save");
        let whole: Record<string, unknown> | null = null;
        if (width <= 390) {
          await button(page, "Back").click();
          await fill(page, { host: shorter });
          await button(page, "Save…").click();
          await rested(page);
          whole = await page.evaluate<Record<string, unknown>>(turnedProbe(0));
          await button(page, "Back").click();
          await fill(page, { host });
          await button(page, "Save…").click();
        }
        const save = await hold(`**${settingsPath}`, (route) =>
          route.continue(),
        );
        await part(page, "currentPassword").fill(signInPassword);
        await page.keyboard.press("Enter");
        await measure("a save under way");
        waits.push((await face(page)).busy);
        save();
        const after = await still(page);
        await measure("saved");

        const column = width >= 640 ? 144 : width >= 360 ? 104 : "above";
        const all = Object.entries(measured);
        check(
          `${name}: in every state the names ${column === "above" ? "above the values" : `in a ${column}px column`}, rows of 52px or more, no sideways scroll`,
          all.length === 11 &&
            waits.join() === "true,true" &&
            after.below === `✓ Saved. New emails go out through ${host}.` &&
            all.every(
              ([, each]) =>
                each.names === column && each.lowest >= 52 && !each.sideways,
            ),
          measured,
        );
        check(
          `${name}: the sign-in password's name ${width >= 640 ? "left of its input and level with it" : "above its input"}`,
          ["before a save", "a refused save"].every(
            (state) =>
              measured[state].signIn === (width >= 640 ? "level" : "above"),
          ),
          measured["before a save"].signIn ?? "none",
        );
        if (width === 1280)
          same(
            `${name}: a 760px card, 23rem inputs, and 48px below it whether a line stands there or not`,
            [
              measured["being changed"].card,
              measured["being changed"].input,
              [...new Set(all.map(([, each]) => each.gap))],
            ],
            [760, 368, [48]],
          );
        if (whole) {
          check(
            `${name}: a new value that does not fit starts a line of its own, at the left edge, and only a longer one than that breaks`,
            turned.every(
              (each) =>
                each.place === "below, at the left edge" &&
                Number(each.lines) > 1 &&
                each.inside,
            ) &&
              whole.place === "below, at the left edge" &&
              whole.lines === 1,
            [...turned, whole],
          );
          same(
            `${name}: the phone's navigation has Settings after Dictionary`,
            await page.evaluate(navProbe),
            [
              "Overview",
              "My ASNs",
              "Locations",
              "Administration",
              "Dictionary",
              "Settings (here)",
            ],
          );
        }
        same(
          `${name}: what went wrong is ink, never red`,
          [
            colors,
            await page.evaluate(
              `document.documentElement.classList.contains("dark")`,
            ),
          ],
          [
            [
              ["ink", "ink"],
              [null, "ink", "ink-secondary"],
              ["ink", "ink"],
            ],
            dark,
          ],
        );
        await page.context().close();
      }
    });

    await step("the keyboard alone", async () => {
      await fresh();
      upgrading.logins.length = 0;
      const page = await open(ada.token, { width: 390, dark: true });
      const { press, type } = {
        press: (key: string) => page.keyboard.press(key),
        type: (text: string) => page.keyboard.type(text),
      };
      const at = async () => (await face(page)).focus;
      for (let i = 0; i < 20 && (await at()) !== "host"; i++)
        await press("Tab");
      const stops = [await at()];
      await type("localhost");
      for (const typed of [
        null,
        upgrading.port,
        "mailer",
        nextSmtpPassword,
        "noreply@example.test",
        null,
      ]) {
        await press("Tab");
        if (stops.length === 1) {
          // The switch: an arrow chooses, and the port follows.
          stops.push(await at());
          await press("ArrowRight");
        } else if (typed !== null) await type(String(typed));
        stops.push(await at());
      }
      same(
        "Tab goes through the form in the order of its rows, and an arrow turns the switch",
        [stops, (await face(page)).rows.Encryption],
        [
          [
            "host",
            "TLS",
            "STARTTLS",
            "port",
            "username",
            "password",
            "from",
            "to*",
          ],
          `TLS (STARTTLS) Port [${upgrading.port}] ${starttlsNote}`,
        ],
      );
      await press("Enter");
      const tested = await still(page);
      same(
        "Enter in the recipient sends the test",
        [tested.rows.Test, tested.focus],
        [
          "[ada@example.test] <Send test email> ✓ localhost accepted it. Check that it arrived at ada@example.test.",
          "test",
        ],
      );
      await press("Tab");
      const reached = [await at()];
      await press("Enter");
      reached.push((await still(page)).focus);
      await type("wrong");
      await press("Enter");
      reached.push((await still(page)).focus);
      await type(signInPassword);
      await press("Enter");
      const after = await still(page);
      reached.push(after.focus);
      same(
        "on to Save…, the sign-in password, again after a wrong one, and Edit",
        [reached, after.title, upgrading.logins.length],
        [
          ["review", "currentPassword", "currentPassword*", "edit"],
          ready.title,
          1,
        ],
      );
      await press("Enter");
      const again = [(await still(page)).focus];
      await press("Shift+Tab");
      again.push(await at());
      for (let i = 0; i < 12 && (await at()) !== "Cancel"; i++)
        await press("Tab");
      await press("Space");
      again.push((await still(page)).focus);
      same(
        "Edit opens on the server, what stands before the card is not in it, and Cancel leads back",
        [again[0], again[1] !== "nothing", again[2]],
        ["host", true, "edit"],
      );

      // The page also refreshes itself, after a save for one. Edit is pressed
      // here in the drawing that brings new settings, before its effects ran.
      await saved({ username: "refreshed" });
      await page.evaluate(`new Promise((resolve) => {
        const form = document.querySelector("main form");
        new MutationObserver((changes, watch) => {
          if (!form.textContent.includes("refreshed")) return;
          watch.disconnect();
          form.querySelector('[data-at="edit"]').click();
          resolve();
        }).observe(form, { subtree: true, childList: true, characterData: true });
        window.next.router.refresh();
      })`);
      const refreshed = await still(page);
      same(
        "and pressed just as a refresh brings new settings, it opens on the server with them",
        [refreshed.focus, refreshed.rows.Username],
        ["host", "[refreshed]"],
      );
      await page.context().close();
    });

    await step("reduced motion", async () => {
      await fresh();
      await saved();
      const page = await open(ada.token, { still: true });
      await part(page, "edit").click();
      await part(page, "username").fill("mailer2");
      await button(page, "Save…").click();
      await button(page, "Back").click();
      await button(page, "Cancel").click();
      const seen = await still(page);
      same(
        "everything is there at once, and nothing moved",
        [
          seen.rows.Username,
          seen.focus,
          await page.evaluate("window.__motions"),
        ],
        ["mailer", "edit", []],
      );
      await page.context().close();
    });

    await step("no answer for 35 seconds", async () => {
      const given = await until(
        async () => (await face(patient)).busy === "false",
        45_000,
      );
      const waited = Date.now() - pressed;
      const seen = await face(patient);
      check(
        "a test whose answer never comes ends after 35 seconds, not knowing",
        given &&
          waited >= 34_000 &&
          seen.rows.Test ===
            "[bo@example.test] <Send test email> Couldn't tell whether the test was sent. Check bo@example.test, or try again." &&
          seen.focus === "test",
        [seen.rows.Test, seen.focus],
      );
      await patient.context().close();
    });

    const told = [...printed, ...sent];
    check(
      "no SMTP password in anything the site sent or printed",
      told.length > 50 &&
        ![smtpPassword, nextSmtpPassword].some((each) =>
          told.some((text) => text.includes(each)),
        ),
      `${told.length} texts`,
    );
    same(
      "the site logged its two faults by their class, and no other",
      [
        ...new Set(
          printed.join("").match(/^.*(failed|error|Error).*$/gm) ?? [],
        ),
      ],
      ["[email settings] request failed (42P01)"],
    );
    check("no page or console errors", errors.length === 0, errors);
  } finally {
    await browser?.close();
    server?.kill();
    front?.closeAllConnections();
    front?.close();
    await gateway.close();
    await upgrading.close();
    await certificate.remove();
    await pool?.end();
    await dropDatabase(root, owned);
    await root.end();
    rmSync(dir, { recursive: true, force: true });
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
