// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/theme-switch.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// DESIGN.md · Theme (ticket 6), on the production server. First paint: with
// the page's JavaScript cut off (the CSS still loads), a browser that chose
// Dark on a light device, restarted, opens /app and the sign-in page dark, the
// theme applied before the body was parsed, the row showing Moon and "Dark";
// Light on a dark device the other way round; another browser starts on
// System; and at 390px the header's icon shows the choice too. Pages React
// draws whole in the browser: an unknown record opened directly, whose document
// comes without the head script, is dark as chosen, stays so and switches after
// "Back to home"; a page an extension changed first stays dark. The device:
// followed live when never chosen, on a shell page and a sign-in tab; ignored
// under Light and Dark; followed again after Dark → System, after a reload too.
// Tabs: a choice, a removal and clear() in one tab reach a shell page and a
// sign-in page without a reload. Storage refused: System, the tab still
// switches, a reload is System again, no page or console error. A pick changes
// every colour at once and starts no transition. AC 2–5: the row's place, size
// and icon column, its height and the gap above it kept when the sidebar
// scrolls, the menu above it (beside the icon when collapsed, below the button
// at 390px, inside the viewport), the accent check, the wash while open,
// nothing in the phone header lost, no sideways scroll. AC 10: Enter, Space and
// ↓ open on the checked item; ↑ ↓ wrap, Home and End; Enter, Space or a click
// chooses and the same item only closes; Esc and Tab close; focus back on the
// trigger with the accent ring; `[` in the menu does nothing; an outside click
// closes and lands; the wheel scrolls under an open menu. AC 9: `color-scheme`
// follows the page. The database's public schema must be migrated; the rows the
// walk needs are added with a fresh account.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34591;
const origin = `http://localhost:${port}`;
const login = `${origin}/identity/login`;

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
const near = (a: number, b: number, tolerance = 0.5) =>
  Math.abs(a - b) <= tolerance;

// The minimal surface of Playwright (1.64) this walk uses; the module is
// loaded at run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Box = { x: number; y: number; width: number; height: number };
type Locator = {
  first(): Locator;
  click(): Promise<void>;
  focus(): Promise<void>;
  boundingBox(): Promise<Box | null>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  getAttribute(name: string): Promise<string | null>;
};
type Route = { abort(): Promise<void> };
type Session = {
  send<T>(method: string, params?: object): Promise<T>;
  detach(): Promise<void>;
};
type StorageState = object;
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  addInitScript(script: string): Promise<void>;
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<Session>;
  route(url: RegExp, handler: (route: Route) => unknown): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  storageState(): Promise<StorageState>;
  close(): Promise<void>;
};
type Page = {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  url(): string;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  locator(selector: string): Locator;
  keyboard: { press(key: string): Promise<void> };
  mouse: {
    move(x: number, y: number): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  // A string is evaluated as it stands: page code that needs named helpers
  // goes in as a string, because a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string | (() => T)): Promise<T>;
  emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  waitForURL(url: string, options?: { timeout?: number }): Promise<void>;
  on(event: string, handler: (value: never) => void): void;
};
type Browser = {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme?: "light" | "dark";
    storageState?: StorageState;
  }): Promise<Context>;
  close(): Promise<void>;
};

type Choice = "Light" | "Dark" | "System";
type State = {
  dark: boolean;
  theme: string | null;
  scheme: string;
  background: string;
  stored: string | null;
  boot: { body: boolean; dark: boolean; theme: string | null } | null;
  control: {
    name: string | null;
    title: string | null;
    expanded: string | null;
    icons: string[];
    values: string[];
  } | null;
};

/*
 * What a page shows of the theme, read in the page: the applied state on
 * <html>, the stored key, what the head script had set the first time it
 * wrote <html> (`bootTrace`), and the visible control's name and the icon and
 * value its CSS shows. As a string, for the reason on `Page.evaluate`.
 */
const stateProbe = `(() => {
  const html = document.documentElement;
  const shown = (el) => getComputedStyle(el).display !== "none";
  const trigger = [...document.querySelectorAll('button[aria-haspopup="menu"]')]
    .find((button) => button.getClientRects().length > 0);
  let stored;
  try {
    stored = localStorage.getItem("ledger:theme");
  } catch {
    stored = "refused";
  }
  return {
    dark: html.classList.contains("dark"),
    theme: html.getAttribute("data-theme"),
    scheme: getComputedStyle(html).colorScheme,
    background: getComputedStyle(document.body).backgroundColor,
    stored,
    boot: window.__themeBoot ?? null,
    control: trigger
      ? {
          name: trigger.getAttribute("aria-label"),
          title: trigger.getAttribute("title"),
          expanded: trigger.getAttribute("aria-expanded"),
          icons: [...trigger.querySelectorAll("svg[data-theme-show]")]
            .filter(shown)
            .map((svg) => svg.getAttribute("data-theme-show") + " " +
              [...svg.classList].filter((name) => /^lucide-(sun|moon|monitor)$/.test(name)).join(" ")),
          values: [...trigger.querySelectorAll("span[data-theme-show]")]
            .filter(shown)
            .map((span) => span.textContent),
        }
      : null,
  };
})()`;

/*
 * Installed before the page's own scripts: the first time anything writes
 * `class` or `data-theme` on <html> (only the head script does), whether the
 * body had been parsed yet. The head script runs while the parser is still in
 * <head>, and the observer hears it at the microtask checkpoint right after,
 * so a theme applied before the first paint reads `body: false`.
 */
const bootTrace = `(() => {
  window.__themeBoot = null;
  const observer = new MutationObserver(() => {
    const html = document.documentElement;
    window.__themeBoot = {
      body: document.body !== null,
      dark: html.classList.contains("dark"),
      theme: html.getAttribute("data-theme"),
    };
    observer.disconnect();
  });
  observer.observe(document, {
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "data-theme"],
  });
})();`;

// Every write of the key, counted (the same pick must write nothing).
const writeCounter = `(() => {
  window.__themeWrites = 0;
  for (const name of ["setItem", "removeItem"]) {
    const native = Storage.prototype[name];
    Storage.prototype[name] = function (key, ...rest) {
      if (key === "ledger:theme") window.__themeWrites += 1;
      return native.call(this, key, ...rest);
    };
  }
})();`;

// What an extension may do: an element of its own in the page's markup before
// React takes it over. React then throws the markup away and draws it again.
const intruder = `(() => {
  new MutationObserver((_, observer) => {
    const row = document.querySelector("aside nav a");
    if (!row) return;
    observer.disconnect();
    row.prepend(document.createElement("i"));
  }).observe(document, { childList: true, subtree: true });
})();`;

// AC 11: the browser refuses site storage.
const refusedStorage = `(() => {
  for (const name of ["getItem", "setItem", "removeItem", "clear", "key"]) {
    Storage.prototype[name] = function () {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
  }
})();`;

/*
 * Colours that change with the theme on elements that carry a colour
 * transition (the nav icons, the collapse button, the account chip, the Theme
 * row) and the page itself, at 1280px.
 */
const colorsProbe = `(() => {
  const read = (selector, property) => {
    const el = document.querySelector(selector);
    return el ? getComputedStyle(el)[property] : null;
  };
  return {
    page: read("body", "backgroundColor"),
    navIcon: read("aside nav a:not([aria-current]) svg", "color"),
    collapse: read('aside button[aria-label="Collapse sidebar"]', "color"),
    chip: read('aside a[href="/account"] > span', "backgroundColor"),
    row: read('aside button[aria-haspopup="menu"]', "color"),
  };
})()`;

// The sidebar's geometry around the Theme row.
const rowProbe = `(() => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const shown = (el) => getComputedStyle(el).display !== "none";
  const row = document.querySelector('aside button[aria-haspopup="menu"]');
  const nav = document.querySelector("aside nav a");
  const icon = [...row.querySelectorAll("svg[data-theme-show]")].find(shown);
  const value = [...row.querySelectorAll("span[data-theme-show]")].find(shown);
  const label = row.querySelector(":scope > span");
  const aside = document.querySelector("aside");
  return {
    aside: box(aside),
    scrolls: aside.scrollHeight > aside.clientHeight,
    feeds: box(aside.querySelector("ul")),
    row: box(row),
    icon: box(icon),
    nav: box(nav),
    navIcon: box(nav.querySelector("svg")),
    footerTop: box(row.nextElementSibling).y,
    footerBottom: box(row.nextElementSibling).bottom,
    footerBorder: getComputedStyle(row.nextElementSibling).borderTopWidth,
    inNav: row.closest("nav") !== null,
    paddingLeft: getComputedStyle(row).paddingLeft,
    background: getComputedStyle(row).backgroundColor,
    label: label.textContent,
    labelOpacity: getComputedStyle(label).opacity,
    value: value ? value.textContent : null,
    valueColor: value ? getComputedStyle(value).color : null,
    valueOpacity: getComputedStyle(value.parentElement).opacity,
    muted: getComputedStyle(document.querySelector("aside nav a:not([aria-current]) svg")).color,
    pill: document.querySelector("aside nav > span[aria-hidden]")?.style.transform ?? null,
  };
})()`;

// The open menu: its box, and each item's label, icon, check and wash.
const menuProbe = `(() => {
  const menu = document.querySelector('[role="menu"][aria-label="Theme"]');
  if (!menu) return null;
  const r = menu.getBoundingClientRect();
  return {
    box: { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom },
    viewport: { width: innerWidth, height: innerHeight },
    items: [...menu.querySelectorAll('[role="menuitemradio"]')].map((item) => {
      const icons = [...item.querySelectorAll("svg")];
      return {
        label: item.textContent.trim(),
        icon: [...icons[0].classList].find((name) => /^lucide-(sun|moon|monitor)$/.test(name)) ?? null,
        checked: item.getAttribute("aria-checked"),
        check: icons[1] ? getComputedStyle(icons[1]).color : null,
        height: item.getBoundingClientRect().height,
        background: getComputedStyle(item).backgroundColor,
        focused: document.activeElement === item,
      };
    }),
  };
})()`;
type MenuShown = {
  box: Box & { right: number; bottom: number };
  viewport: { width: number; height: number };
  items: {
    label: string;
    icon: string | null;
    checked: string | null;
    check: string | null;
    height: number;
    background: string;
    focused: boolean;
  }[];
};

// Where focus is: the element's role and name.
const focusProbe = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return { role: "body", name: "" };
  const style = getComputedStyle(el);
  return {
    role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
    name: el.getAttribute("aria-label") ?? el.textContent.trim(),
    outline: style.outlineStyle + " " + style.outlineWidth + " " + style.outlineColor,
  };
})()`;
type Focus = { role: string; name: string; outline?: string };

// A CSS hex colour as the rgb() a computed style reports.
const rgb = (hex: string) => {
  const value = hex.trim().replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};

async function main() {
  const pool = new Pool({ connectionString: database });
  const admin = await pool.connect();
  const rows = catalogRows(admin, new PostgresIdentityStore(pool));
  // One account with one record, so the sidebar has a feed row between the
  // nav and the Theme row, as it has in use.
  const owner = await rows.user();
  const record = await rows.record(
    owner,
    4_200_000_000 + Math.floor(Math.random() * 90_000_000),
  );
  await rows.prefix(owner, record.id, "10.91.0.0/24");
  await rows.prefix(owner, record.id, "10.91.1.0/24");
  const token = await rows.full(owner);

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

    // A browser: signed in (or restarted from `storageState`), its device
    // light or dark, optionally with page code that runs before the page's
    // own and with the page's JavaScript cut off.
    const context = async (
      width: number,
      options: {
        colorScheme?: "light" | "dark";
        storageState?: StorageState;
        initScripts?: string[];
        noScript?: boolean;
      } = {},
    ) => {
      const made = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
        colorScheme: options.colorScheme ?? "light",
        ...(options.storageState ? { storageState: options.storageState } : {}),
      });
      made.setDefaultTimeout(8000);
      for (const script of options.initScripts ?? [])
        await made.addInitScript(script);
      if (options.noScript)
        await made.route(/\/_next\/static\/.+\.js(\?.*)?$/, (route) =>
          route.abort(),
        );
      if (!options.storageState)
        await made.addCookies([
          { name: "geofeed_pg_session", value: token, url: origin },
        ]);
      return made;
    };
    // The shell is React's once the hydration's passive effects have run: the
    // sidebar then listens to its preference on `window`, and the Theme
    // control, in the same commit, to `html[data-theme]`.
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
          if (listeners.some((item) => item.type === "ledger:sidebar")) return;
          assert.ok(tries < 400, "the shell never hydrated");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } finally {
        await session.detach();
      }
    };
    // A page's errors are the walk's (and its own, for AC 11), except the
    // failed loads of a page whose JavaScript the walk cut off, the 404 a page
    // that does not exist (`missing`) is answered with, and React's report that
    // it drew a page again (`redrawn`), which stays the page's own.
    const open = async (
      made: Context,
      {
        url = `${origin}/app`,
        shell = url.startsWith(`${origin}/app`) ||
          url.startsWith(`${origin}/manage`),
        own,
        noScript = false,
        missing = false,
        redrawn = false,
      }: {
        url?: string;
        shell?: boolean;
        own?: string[];
        noScript?: boolean;
        missing?: boolean;
        redrawn?: boolean;
      } = {},
    ) => {
      const page = await made.newPage();
      page.on("pageerror", (error: Error) => {
        if (!(redrawn && /React error #418/.test(String(error))))
          errors.push(String(error));
        own?.push(String(error));
      });
      page.on(
        "console",
        (message: {
          type(): string;
          text(): string;
          location(): { url: string };
        }) => {
          if (message.type() !== "error") return;
          if (
            (noScript || (missing && message.location().url === url)) &&
            /Failed to load resource/.test(message.text())
          )
            return;
          const text = `${message.text()} (${message.location().url || page.url()})`;
          errors.push(text);
          own?.push(text);
        },
      );
      await page.goto(url);
      if (shell && !noScript) await hydrated(page);
      return page;
    };
    const state = (page: Page) => page.evaluate<State>(stateProbe);
    const trigger = (page: Page) =>
      page.getByRole("button", { name: /^Theme: / });
    const menuOf = (page: Page) => page.getByRole("menu", { name: "Theme" });
    const menu = (page: Page) => page.evaluate<MenuShown | null>(menuProbe);
    const focus = (page: Page) => page.evaluate<Focus>(focusProbe);
    // The menu has opened and Radix has placed it: inside the viewport.
    const placed = (page: Page) =>
      until(async () => {
        const shown = await menu(page);
        return (
          shown !== null &&
          shown.box.y >= 0 &&
          shown.box.bottom <= shown.viewport.height &&
          shown.box.width > 0
        );
      });
    const closed = (page: Page) =>
      until(async () => (await menu(page)) === null);
    // A choice through the control: open, click the item, closed.
    const pick = async (page: Page, label: Choice) => {
      await trigger(page).click();
      await page
        .getByRole("menuitemradio", { name: label, exact: true })
        .click();
      await menuOf(page).waitFor({ state: "detached" });
    };
    // What a page with `choice` applied shows, the device `device`.
    const shows = (shown: State, choice: Choice, device: "light" | "dark") => {
      const dark =
        choice === "Dark" || (choice === "System" && device === "dark");
      return (
        shown.dark === dark &&
        shown.theme === (choice === "System" ? null : choice.toLowerCase()) &&
        shown.scheme === (dark ? "dark" : "light")
      );
    };
    const glyph: Record<Choice, string> = {
      Light: "light lucide-sun",
      Dark: "dark lucide-moon",
      System: "system lucide-monitor",
    };
    // The control shows `choice`: one icon, one value, its name.
    const control = (shown: State, choice: Choice, row = true) =>
      shown.control !== null &&
      shown.control.name === `Theme: ${choice}` &&
      JSON.stringify(shown.control.icons) === JSON.stringify([glyph[choice]]) &&
      JSON.stringify(shown.control.values) ===
        JSON.stringify(row ? [choice] : []);
    // Device colours from a page, for the computed backgrounds below.
    const paper = { light: "rgb(245, 244, 240)", dark: "rgb(26, 25, 23)" };

    // AC 6 and AC 1: the first paint, from the head script and the CSS alone.
    await step("first paint", async () => {
      // Each restart opens the shell at 1280px and 390px and the sign-in page
      // with the page's JavaScript cut off.
      const restart = async (
        remembered: StorageState | null,
        device: "light" | "dark",
        choice: Choice,
        label: string,
      ) => {
        for (const [url, width] of [
          [`${origin}/app`, 1280],
          [`${origin}/app`, 390],
          [login, 1280],
        ] as const) {
          const made = await context(width, {
            colorScheme: device,
            noScript: true,
            initScripts: [bootTrace],
            ...(remembered ? { storageState: remembered } : {}),
          });
          try {
            const page = await open(made, { url, noScript: true });
            const shown = await state(page);
            const dark =
              choice === "Dark" || (choice === "System" && device === "dark");
            const onShell = url !== login;
            check(
              `first paint, ${label}: ${url.replace(origin, "")} at ${width}px is ${dark ? "dark" : "light"}${onShell ? `, the control showing ${choice}` : ""}`,
              shows(shown, choice, device) &&
                shown.background === paper[dark ? "dark" : "light"] &&
                // Nothing to write on a light device that never chose.
                (shown.boot === null
                  ? !dark && choice === "System"
                  : !shown.boot.body &&
                    shown.boot.dark === dark &&
                    shown.boot.theme === shown.theme) &&
                (!onShell ||
                  (shown.control !== null &&
                    JSON.stringify(shown.control.icons) ===
                      JSON.stringify([glyph[choice]]) &&
                    JSON.stringify(shown.control.values) ===
                      JSON.stringify(width < 768 ? [] : [choice]))),
              shown,
            );
          } finally {
            await made.close();
          }
        }
      };

      // Dark, chosen on a light device, then the browser restarted.
      const live = await context(1280, { colorScheme: "light" });
      await pick(await open(live), "Dark");
      const choseDark = await live.storageState();
      await live.close();
      await restart(
        choseDark,
        "light",
        "Dark",
        "Dark chosen on a light device",
      );

      // Light, chosen on a dark device.
      const other = await context(1280, { colorScheme: "dark" });
      await pick(await open(other), "Light");
      const choseLight = await other.storageState();
      await other.close();
      await restart(
        choseLight,
        "dark",
        "Light",
        "Light chosen on a dark device",
      );

      // Another browser never chose: System, on either device.
      await restart(null, "dark", "System", "another browser, dark device");
      await restart(null, "light", "System", "another browser, light device");
    });

    // Pages React draws whole in the browser, <html> included. One that ends in
    // notFound() before anything was sent comes as Next's empty document, with
    // no head script.
    await step("drawn in the browser", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        await pick(await open(made), "Dark");
        const page = await open(made, {
          url: `${origin}/manage/asns/00000000-0000-4000-8000-000000000000`,
          missing: true,
        });
        await page.evaluate("window.__same = true");
        const holds = (choice: Choice) =>
          until(async () => {
            const shown = await state(page);
            return shows(shown, choice, "light") && control(shown, choice);
          });
        const opened = await holds("Dark");
        check(
          "Dark chosen, an unknown record opened directly: dark, the control says Dark",
          opened && (await state(page)).background === paper.dark,
          await state(page),
        );
        const back = page.getByRole("link", { name: "Back to home" });
        await back.click();
        await page.waitForURL(`${origin}/app`);
        await back.waitFor({ state: "detached" });
        const home = await holds("Dark");
        check(
          "Back to home, with no reload: still dark, the control still says Dark",
          home && (await page.evaluate<boolean>("window.__same === true")),
          await state(page),
        );
        await pick(page, "Light");
        const light = await holds("Light");
        check(
          "Light picked there applies and is stored",
          light && (await state(page)).stored === "light",
          await state(page),
        );

        // One whose markup an extension changed before React took it over.
        await pick(page, "Dark");
        await made.addInitScript(intruder);
        const own: string[] = [];
        const changed = await open(made, { own, redrawn: true });
        const kept = await until(async () => {
          const shown = await state(changed);
          return shows(shown, "Dark", "light") && control(shown, "Dark");
        });
        check(
          "an extension changed the page, so React drew it again: still dark, the control says Dark",
          kept &&
            own.some((error) => error.includes("#418")) &&
            (await changed.evaluate<boolean>(
              "document.querySelector('aside nav a > i') === null",
            )),
          { shown: await state(changed), own },
        );
      } finally {
        await made.close();
      }
    });

    // AC 1, 6 and 7: the device, on a shell page and a sign-in tab.
    await step("device follow", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        const shell = await open(made);
        const signIn = await open(made, { url: login });
        const pages = [shell, signIn];
        for (const page of pages) await page.evaluate("window.__same = true");
        const device = async (scheme: "light" | "dark") => {
          for (const page of pages)
            await page.emulateMedia({ colorScheme: scheme });
        };
        const both = (choice: Choice, scheme: "light" | "dark") =>
          until(async () => {
            for (const page of pages)
              if (!shows(await state(page), choice, scheme)) return false;
            return true;
          });

        const start = await state(shell);
        check(
          "never chosen: light on a light device, the row Monitor and System, nothing stored",
          shows(start, "System", "light") &&
            control(start, "System") &&
            start.stored === null &&
            start.control?.title === null,
          start,
        );
        await device("dark");
        const followed = await both("System", "dark");
        await device("light");
        check(
          "never chosen: the shell and the sign-in tab follow the device live, both ways",
          followed && (await both("System", "light")),
          [await state(shell), await state(signIn)],
        );

        await pick(shell, "Light");
        const light = await both("Light", "light");
        await device("dark");
        await settle(400);
        const kept = [await state(shell), await state(signIn)];
        check(
          "Light: the device turning dark changes neither page (AC 7)",
          light &&
            kept.every((shown) => shows(shown, "Light", "dark")) &&
            control(kept[0], "Light"),
          kept,
        );
        await pick(shell, "System");
        check(
          "back to System: both pages turn dark with the device at once",
          await both("System", "dark"),
          [await state(shell), await state(signIn)],
        );

        await pick(shell, "Dark");
        await device("light");
        await settle(400);
        const stayed = [await state(shell), await state(signIn)];
        check(
          "Dark: the device turning light changes neither page",
          stayed.every((shown) => shows(shown, "Dark", "light")) &&
            control(stayed[0], "Dark") &&
            stayed[0].stored === "dark",
          stayed,
        );

        // Dark → System, then a reload: the device again (AC 6).
        await pick(shell, "System");
        const back = await both("System", "light");
        await shell.reload();
        await hydrated(shell);
        const reloaded = await state(shell);
        await device("dark");
        check(
          "Dark → System and a reload: System, light with the device, and live again",
          back &&
            shows(reloaded, "System", "light") &&
            control(reloaded, "System") &&
            reloaded.stored === null &&
            (await both("System", "dark")),
          reloaded,
        );
        check(
          "the sign-in tab was never reloaded",
          (await signIn.evaluate<boolean>("window.__same === true")) === true,
        );
      } finally {
        await made.close();
      }
    });

    // AC 8 and the I/O matrix's other tab: a shell page and a sign-in page.
    await step("other tabs", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        // Locations, not My ASNs: My ASNs probes each record's public file,
        // and the never-published record's 404 would read as a page error.
        const chooser = await open(made);
        const shell = await open(made, { url: `${origin}/manage/locations` });
        const signIn = await open(made, { url: login });
        const follow = (choice: Choice) =>
          until(async () => {
            const [one, two] = [await state(shell), await state(signIn)];
            return (
              shows(one, choice, "light") &&
              control(one, choice) &&
              shows(two, choice, "light")
            );
          });

        await pick(chooser, "Dark");
        check(
          "Dark in one tab: the other shell page and the sign-in page turn dark, the row says Dark",
          await follow("Dark"),
          [await state(shell), await state(signIn)],
        );
        await pick(chooser, "System");
        check(
          "System in one tab: both follow the device again",
          await follow("System"),
          [await state(shell), await state(signIn)],
        );
        await signIn.evaluate("localStorage.setItem('ledger:theme', 'light')");
        const wrote = await until(async () => {
          const one = await state(chooser);
          return shows(one, "Light", "light") && control(one, "Light");
        });
        await signIn.evaluate("localStorage.removeItem('ledger:theme')");
        const removed = await until(async () =>
          control(await state(chooser), "System"),
        );
        await signIn.evaluate("localStorage.setItem('ledger:theme', 'dark')");
        const again = await until(async () =>
          shows(await state(chooser), "Dark", "light"),
        );
        await signIn.evaluate("localStorage.clear()");
        const cleared = await until(async () => {
          const [one, two] = [await state(chooser), await state(shell)];
          return (
            shows(one, "System", "light") &&
            control(one, "System") &&
            shows(two, "System", "light")
          );
        });
        check(
          "the sign-in tab writing, removing, writing and clear()-ing the key: the shell tabs follow each time",
          wrote && removed && again && cleared,
          { wrote, removed, again, cleared },
        );
      } finally {
        await made.close();
      }
    });

    // AC 11: storage refused, on a dark device.
    await step("storage refused", async () => {
      const own: string[] = [];
      const made = await context(1280, {
        colorScheme: "dark",
        initScripts: [refusedStorage],
      });
      try {
        const page = await open(made, { own });
        const opened = await state(page);
        await pick(page, "Light");
        const switched = await until(async () => {
          const shown = await state(page);
          return shows(shown, "Light", "dark") && control(shown, "Light");
        });
        const after = await state(page);
        await page.reload();
        await hydrated(page);
        const reloaded = await state(page);
        check(
          "storage refused: opens on System (dark), Light switches the tab, a reload is System again",
          shows(opened, "System", "dark") &&
            control(opened, "System") &&
            opened.stored === "refused" &&
            switched &&
            shows(reloaded, "System", "dark") &&
            control(reloaded, "System"),
          { opened, after, reloaded },
        );
        check(
          "storage refused: no page or console error",
          own.length === 0,
          own,
        );
      } finally {
        await made.close();
      }
    });

    // AC 3: one pick changes every colour at once.
    await step("no transition", async () => {
      const made = await context(1280, {
        colorScheme: "light",
        initScripts: [writeCounter],
      });
      try {
        const page = await open(made);
        const before = await page.evaluate<Record<string, string>>(colorsProbe);
        await page.evaluate("window.__same = true");
        await trigger(page).click();
        await placed(page);
        // The click and the read in one task: a transition would still show
        // the old colour here.
        const at = await page.evaluate<Record<string, string>>(`(() => {
          const item = [...document.querySelectorAll('[role="menuitemradio"]')]
            .find((el) => el.textContent.trim() === "Dark");
          item.click();
          return ${colorsProbe};
        })()`);
        await settle(400);
        const later = await page.evaluate<Record<string, string>>(colorsProbe);
        const changed = Object.keys(before).every(
          (key) => before[key] !== later[key],
        );
        check(
          "a pick: every themed colour already has its final value in the same task",
          changed && JSON.stringify(at) === JSON.stringify(later),
          { before, at, later },
        );
        await closed(page);
        // Radix gives focus back to the trigger in a timeout after unmounting.
        await until(async () => (await focus(page)).role === "button");
        const shown = await state(page);
        const where = await focus(page);
        check(
          "the page turned dark without a reload, the menu closed, focus on the row, Moon and Dark",
          shows(shown, "Dark", "light") &&
            control(shown, "Dark") &&
            (await page.evaluate<boolean>("window.__same === true")) &&
            where.name === "Theme: Dark",
          { shown, where },
        );
        // The same pick again only closes the menu.
        const writes = await page.evaluate<number>("window.__themeWrites");
        await trigger(page).click();
        await placed(page);
        const reopened = await menu(page);
        await page
          .getByRole("menuitemradio", { name: "Dark", exact: true })
          .click();
        const shut = await closed(page);
        check(
          "reopened on Dark, checked; Dark again closes the menu and writes nothing",
          reopened !== null &&
            reopened.items.map((item) => item.checked).join() ===
              "false,true,false" &&
            shut &&
            (await page.evaluate<number>("window.__themeWrites")) === writes &&
            writes === 1 &&
            control(await state(page), "Dark"),
          { reopened, writes },
        );
        // The reads above ran while transitions were still turned off. With no
        // menu to close (its row fades its wash out), a switch must not start
        // one afterwards either.
        await settle(400);
        const ran = await page.evaluate<string[]>(`(async () => {
          const ran = [];
          document.addEventListener(
            "transitionrun",
            (event) => ran.push(event.target.tagName + " " + event.propertyName),
            true,
          );
          window.dispatchEvent(new CustomEvent("ledger:theme", { detail: "light" }));
          await new Promise((done) => setTimeout(done, 400));
          return ran;
        })()`);
        check(
          "a switch starts no transition, then or later",
          ran.length === 0 && shows(await state(page), "Light", "light"),
          ran,
        );
      } finally {
        await made.close();
      }
    });

    // AC 2 and 4 at 1280px: the row, its menu, and the collapsed sidebar.
    await step("row and menu, 1280px", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        const page = await open(made);
        // The tokens as computed colours: the built CSS writes them minified
        // (hover-wash is #0000000a there), so they are resolved in the page.
        const root = await page.evaluate<Record<string, string>>(`(() => {
          const resolve = (token) => {
            const probe = document.createElement("div");
            probe.style.color = "var(" + token + ")";
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          };
          return {
            primary: resolve("--primary"),
            muted: resolve("--muted-foreground"),
            wash: resolve("--hover-wash"),
          };
        })()`);
        type Row = {
          aside: Box & { bottom: number };
          scrolls: boolean;
          feeds: Box & { bottom: number };
          row: Box & { right: number; bottom: number };
          icon: Box;
          nav: Box;
          navIcon: Box;
          footerTop: number;
          footerBottom: number;
          footerBorder: string;
          inNav: boolean;
          paddingLeft: string;
          background: string;
          label: string;
          labelOpacity: string;
          value: string | null;
          valueColor: string | null;
          valueOpacity: string;
          muted: string;
          pill: string | null;
        };
        const rowOf = () => page.evaluate<Row>(rowProbe);
        const expanded = await rowOf();
        check(
          "the Theme row: right above the footer's divider (8px), the footer at the sidebar's foot, as tall, wide and padded as a nav row, the icon in the nav icons' column",
          !expanded.inNav &&
            !expanded.scrolls &&
            near(expanded.aside.bottom - expanded.footerBottom, 20) &&
            near(expanded.footerTop - expanded.row.bottom, 8) &&
            expanded.footerBorder === "1px" &&
            near(expanded.row.height, 32) &&
            near(expanded.row.height, expanded.nav.height) &&
            near(expanded.row.x, expanded.nav.x) &&
            near(expanded.row.width, expanded.nav.width) &&
            expanded.paddingLeft === "10px" &&
            near(expanded.icon.x, expanded.navIcon.x) &&
            near(expanded.icon.width, 16) &&
            expanded.label === "Theme" &&
            expanded.value === "System" &&
            expanded.valueColor === root.muted &&
            expanded.valueColor === expanded.muted,
          expanded,
        );

        // A window too short for the sidebar, as a long feed list makes it.
        await page.setViewportSize({ width: 1280, height: 320 });
        await settle(200);
        const short = await rowOf();
        check(
          "a sidebar taller than the window scrolls, the Theme row still 32px, 16px below the last feed and 8px above the divider",
          short.scrolls &&
            near(short.row.height, 32) &&
            near(short.row.y - short.feeds.bottom, 16) &&
            near(short.footerTop - short.row.bottom, 8),
          short,
        );
        await page.setViewportSize({ width: 1280, height: 900 });
        await settle(200);

        await trigger(page).click();
        await placed(page);
        await page.mouse.move(700, 300);
        await settle(200);
        const shown = (await menu(page))!;
        const whileOpen = await rowOf();
        check(
          "its menu opens above it, as wide as it: Light, Dark, System with their icons, the accent check on System",
          near(shown.box.bottom, whileOpen.row.y - 4, 1) &&
            near(shown.box.x, whileOpen.row.x) &&
            near(shown.box.width, whileOpen.row.width) &&
            shown.items.map((item) => `${item.label} ${item.icon}`).join() ===
              "Light lucide-sun,Dark lucide-moon,System lucide-monitor" &&
            shown.items.every((item) => near(item.height, 32)) &&
            shown.items.map((item) => item.checked).join() ===
              "false,false,true" &&
            shown.items[2].check === root.primary &&
            shown.items[0].check === null &&
            shown.items[1].check === null,
          shown,
        );
        check(
          "while the menu is open the row keeps hover-wash (the pointer away), the checked item focused and washed, aria-expanded true",
          whileOpen.background === root.wash &&
            shown.items[2].focused &&
            shown.items[2].background === root.wash &&
            shown.items[0].background === "rgba(0, 0, 0, 0)" &&
            (await trigger(page).getAttribute("aria-expanded")) === "true",
          { row: whileOpen.background, items: shown.items, wash: root.wash },
        );
        await page.keyboard.press("Escape");
        await closed(page);
        await settle(200);
        const shut = await rowOf();
        check(
          "closed: no wash, aria-expanded false, the pill still on Overview, no title while expanded",
          shut.background === "rgba(0, 0, 0, 0)" &&
            (await trigger(page).getAttribute("aria-expanded")) === "false" &&
            shut.pill === "translateY(0px)" &&
            (await trigger(page).getAttribute("title")) === null,
          shut,
        );

        // Collapsed (AC 4).
        await page.getByRole("button", { name: "Collapse sidebar" }).click();
        await until(async () => near((await rowOf()).aside.width, 60));
        await settle(400);
        const narrow = await rowOf();
        check(
          "collapsed: only the icon shows, at the expanded icon's x; title and name Theme: System",
          near(narrow.icon.x, expanded.icon.x) &&
            near(narrow.row.x, expanded.row.x) &&
            near(narrow.row.width, narrow.nav.width) &&
            near(narrow.row.width, 35) &&
            narrow.labelOpacity === "0" &&
            narrow.valueOpacity === "0" &&
            (await trigger(page).getAttribute("title")) === "Theme: System" &&
            (await trigger(page).getAttribute("aria-label")) ===
              "Theme: System",
          narrow,
        );
        await trigger(page).click();
        await placed(page);
        const beside = (await menu(page))!;
        check(
          "collapsed: the menu opens right of the icon, bottoms aligned, the same three items",
          near(beside.box.x, narrow.row.right + 4, 1) &&
            near(beside.box.bottom, narrow.row.bottom, 1) &&
            beside.items.map((item) => item.label).join() ===
              "Light,Dark,System" &&
            beside.items[2].checked === "true",
          { beside, row: narrow.row },
        );
        await page
          .getByRole("menuitemradio", { name: "Dark", exact: true })
          .click();
        await closed(page);
        const narrowDark = await state(page);
        check(
          "collapsed: Dark from the menu; the title and the name now say Theme: Dark, the icon Moon",
          shows(narrowDark, "Dark", "light") &&
            narrowDark.control?.title === "Theme: Dark" &&
            JSON.stringify(narrowDark.control?.icons) ===
              JSON.stringify([glyph.Dark]),
          narrowDark,
        );
        await page.getByRole("button", { name: "Expand sidebar" }).click();
        await until(async () => near((await rowOf()).aside.width, 216));
      } finally {
        await made.close();
      }
    });

    // AC 5: the phone header.
    await step("390px", async () => {
      const made = await context(390, { colorScheme: "light" });
      try {
        const page = await open(made);
        const header = () =>
          page.evaluate<{
            header: Box;
            theme: Box | null;
            avatar: Box | null;
            signOut: Box | null;
            label: string | null;
            scroll: number;
            width: number;
          }>(`(() => {
            const box = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            };
            const header = document.querySelector("header");
            return {
              header: box(header),
              theme: box(header.querySelector('button[aria-haspopup="menu"]')),
              avatar: box(header.querySelector('a[href="/account"]')),
              signOut: box(header.querySelector('button[aria-label="Sign out"]')),
              label: header.querySelector("span.truncate")?.textContent ?? null,
              scroll: document.documentElement.scrollWidth,
              width: innerWidth,
            };
          })()`);
        const bar = await header();
        const middle = (box: Box | null) => (box ? box.y + box.height / 2 : -1);
        const shown = await state(page);
        check(
          "390px: the theme button left of the avatar, named Theme: System, the header one line with the page label, avatar and Sign out",
          bar.theme !== null &&
            bar.avatar !== null &&
            bar.signOut !== null &&
            bar.theme.x + bar.theme.width <= bar.avatar.x &&
            near(middle(bar.theme), middle(bar.avatar), 1) &&
            near(middle(bar.signOut), middle(bar.avatar), 1) &&
            bar.header.height < 60 &&
            bar.label === "Overview" &&
            bar.scroll <= bar.width &&
            control(shown, "System", false) &&
            shown.control?.title === "Theme: System",
          { bar, shown },
        );
        await trigger(page).click();
        await placed(page);
        const below = (await menu(page))!;
        check(
          "390px: the menu opens below the button, 160px wide, inside the viewport, nothing scrolls sideways",
          bar.theme !== null &&
            below.box.y >= bar.theme.y + bar.theme.height &&
            near(below.box.width, 160) &&
            below.box.x >= 0 &&
            below.box.right <= below.viewport.width &&
            near(below.box.right, bar.theme.x + bar.theme.width, 1) &&
            (await header()).scroll <= bar.width,
          { below, theme: bar.theme },
        );
        await page
          .getByRole("menuitemradio", { name: "Dark", exact: true })
          .click();
        await closed(page);
        const dark = await state(page);
        check(
          "390px: Dark from the header; the button now named Theme: Dark with the Moon",
          shows(dark, "Dark", "light") && control(dark, "Dark", false),
          dark,
        );
      } finally {
        await made.close();
      }
    });

    // AC 10: keys, focus, `[`, an outside click, the wheel.
    await step("keyboard", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        const page = await open(made);
        const asideWidth = () =>
          page.evaluate<number>(
            "document.querySelector('aside').getBoundingClientRect().width",
          );
        const at = async () => (await focus(page)).name;
        // Radix gives focus back to the trigger in a timeout after the menu
        // has unmounted, so the walk waits for it to arrive.
        const back = async () => {
          await closed(page);
          await until(async () => (await focus(page)).role === "button");
          return focus(page);
        };
        const opensOn = async (key: string) => {
          await trigger(page).focus();
          await page.keyboard.press(key);
          return (await placed(page)) && (await at());
        };

        const enter = await opensOn("Enter");
        const walk: string[] = [];
        for (const key of [
          "ArrowDown",
          "ArrowDown",
          "ArrowUp",
          "ArrowUp",
          "Home",
          "End",
        ]) {
          await page.keyboard.press(key);
          walk.push(await at());
        }
        await page.keyboard.press("Escape");
        const escaped = await back();
        const unchanged = await state(page);
        check(
          "Enter opens on System; ↓ wraps to Light, ↓ Dark, ↑ Light, ↑ wraps to System, Home Light, End System; Esc closes with no change, focus on the row with the accent ring",
          enter === "System" &&
            walk.join() === "Light,Dark,Light,System,Light,System" &&
            escaped.name === "Theme: System" &&
            escaped.outline === `solid 2px ${rgb("#0a64d6")}` &&
            shows(unchanged, "System", "light"),
          { enter, walk, escaped },
        );

        const space = await opensOn("Space");
        await page.keyboard.press("Tab");
        const tabbed = (await back()).name;
        const down = await opensOn("ArrowDown");
        check(
          "Space and ↓ open on the checked item too; Tab closes, focus back on the row",
          space === "System" && tabbed === "Theme: System" && down === "System",
          { space, tabbed, down },
        );

        // `[` in the open menu: the sidebar stays as it is.
        const width = await asideWidth();
        await page.keyboard.press("[");
        await settle(400);
        check(
          "[ inside the menu does nothing: the sidebar keeps its width and nothing is stored",
          (await asideWidth()) === width &&
            width === 216 &&
            (await menu(page)) !== null &&
            (await page.evaluate<string | null>(
              "localStorage.getItem('ledger:sidebar')",
            )) === null,
          { width },
        );

        // ↑ to Dark, Enter chooses it.
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Enter");
        const chose = (await back()).name;
        const dark = await state(page);
        await opensOn("Enter");
        const checked = await at();
        await page.keyboard.press("Space");
        const same = (await back()).name;
        check(
          "↑ then Enter chooses Dark, focus back on the row; it reopens on Dark; Space on Dark only closes",
          chose === "Theme: Dark" &&
            shows(dark, "Dark", "light") &&
            checked === "Dark" &&
            same === "Theme: Dark" &&
            shows(await state(page), "Dark", "light"),
          { chose, checked, same },
        );

        // `[` outside the menu still toggles the sidebar.
        await page.evaluate("document.activeElement.blur()");
        await page.keyboard.press("[");
        const folded = await until(async () => near(await asideWidth(), 60));
        await page.keyboard.press("[");
        const unfolded = await until(async () => near(await asideWidth(), 216));
        check(
          "[ outside the menu still folds and unfolds the sidebar",
          folded && unfolded,
        );

        // The wheel under an open menu scrolls the page.
        await page.setViewportSize({ width: 1280, height: 360 });
        await settle(200);
        await opensOn("Enter");
        const tall = await page.evaluate<boolean>(
          "document.documentElement.scrollHeight > innerHeight + 100",
        );
        await page.mouse.move(800, 200);
        await page.mouse.wheel(0, 300);
        const scrolled = await until(
          async () => (await page.evaluate<number>("scrollY")) > 0,
        );
        check(
          "the wheel scrolls the page while the menu is open, and the menu stays",
          tall && scrolled && (await menu(page)) !== null,
          { tall, scrolled },
        );
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.evaluate("scrollTo(0, 0)");
        await settle(200);

        // An outside click closes the menu and still lands.
        await trigger(page).click();
        await placed(page);
        await page.getByRole("link", { name: "Locations" }).first().click();
        let landed = true;
        await page
          .waitForURL(`${origin}/manage/locations`, { timeout: 8000 })
          .catch(() => {
            landed = false;
          });
        check(
          "a click on Locations with the menu open closes it and opens Locations, the theme unchanged",
          landed &&
            (await closed(page)) &&
            shows(await state(page), "Dark", "light"),
          page.url(),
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
