// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/theme-switch.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// DESIGN.md · Theme (ticket 6; buttons and a fade since 2026-12-16), on the
// production server. First paint: with the page's JavaScript cut off (the CSS
// still loads), a browser that chose Dark on a light device, restarted, opens
// /app and the sign-in page dark, the theme applied before the body was parsed,
// the thumb under Dark; Light on a dark device the other way round; another
// browser starts on System; and at 390px the header's icon shows the choice
// too. Pages React draws whole in the browser: an unknown record opened
// directly, whose document comes without the head script, is dark as chosen,
// stays so and switches after "Back to home"; a page an extension changed first
// stays dark. The device: followed live when never chosen, on a shell page and a
// sign-in tab; ignored under Light and Dark; followed again after Dark → System,
// after a reload too. Tabs: a choice, a removal and clear() in one tab reach a
// shell page and a sign-in page without a reload, and one in the background is
// right before it is drawn again. Storage refused: System, the
// tab still switches, a reload is System again, no page or console error. The
// fade: 240ms, every colour on the page in step, nothing else easing, the thumb
// sliding; a click in the middle of it lands and sets off from the colours on
// screen; a page can turn during it; reduced motion has none; the same choice
// writes nothing and starts nothing. The row: its place, size and columns, the
// three buttons and the thumb, its height and the gap above it kept when the
// sidebar scrolls; collapsed, one button in the icon column that goes to the
// next choice, the device's opposite first. 390px: the same button in the
// header, nothing lost, no sideways scroll, six quick clicks all counted. Keys:
// the arrows choose and wrap, one step however long they are held; Enter and
// Space on the one button, one step too; `[` takes the focus along. `color-scheme`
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
// Use the HTTP listener directly. The localhost origin redirects to HTTPS.
const origin = `http://127.0.0.1:${port}`;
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
  and(other: Locator): Locator;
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
  bringToFront(): Promise<void>;
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  url(): string;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  locator(selector: string): Locator;
  keyboard: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  mouse: {
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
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
    reducedMotion?: "reduce";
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
  control: { says: string; draws: string } | null;
};

/*
 * In the page: what an element is called, and the hint the pointer finds over
 * its middle. The one Theme button keeps both inside: its name as a text, and
 * its `title` on a layer that fills it (`IconButton`).
 */
const naming = `
  const nameOf = (el) =>
    el.getAttribute("aria-label") ??
    document.getElementById(el.getAttribute("aria-labelledby"))?.textContent ??
    el.textContent.trim();
  const isTheme = (el) => nameOf(el).startsWith("Theme: ");
  const hintOf = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    const hinted = hit?.closest("[title]");
    return hinted && el.contains(hinted) ? hinted.title : null;
  };`;

/*
 * What a page shows of the theme, read in the page: the applied state on
 * <html>, the stored key, what the head script had set the first time it
 * wrote <html> (`bootTrace`), and the visible control: the choice it says
 * (React's: the checked button, the one button's name) and the one it draws
 * (the CSS's: the thumb and the ink, the one icon that shows). As a string, for
 * the reason on `Page.evaluate`.
 */
const stateProbe = `(() => {${naming}
  const html = document.documentElement;
  const inUse = (el) => el.getClientRects().length > 0 && !el.closest("[inert]");
  const find = (selector, test = () => true) =>
    [...document.querySelectorAll(selector)].find((el) => inUse(el) && test(el));
  const middle = (el) => {
    const r = el.getBoundingClientRect();
    return r.x + r.width / 2;
  };
  const group = find('[role="radiogroup"][aria-label="Theme"]');
  const button = find("button", isTheme);
  let control = null;
  if (group) {
    const thumb = middle(group.querySelector("[data-theme-thumb]"));
    const ink = getComputedStyle(document.body).color;
    const names = (test) => [...group.querySelectorAll('[role="radio"]')]
      .filter(test).map((radio) => radio.getAttribute("aria-label")).join();
    const chosen = (radio) => Math.abs(middle(radio) - thumb) < 0.5;
    const inked = (radio) => getComputedStyle(radio).color === ink;
    // The pointer gives any button the ink.
    const odd = names((radio) => inked(radio) !== chosen(radio) && !radio.matches(":hover"));
    control = {
      says: names((radio) => radio.getAttribute("aria-checked") === "true"),
      draws: names(chosen) + (odd && " under the thumb, the wrong ink on " + odd),
    };
  } else if (button) {
    const label = { "lucide-sun": "Light", "lucide-moon": "Dark", "lucide-monitor": "System" };
    control = {
      says: nameOf(button).replace("Theme: ", ""),
      draws: [...button.querySelectorAll("svg")]
        .filter((svg) => getComputedStyle(svg).opacity !== "0")
        .map((svg) => label[[...svg.classList].find((name) => name in label)]).join(),
    };
  }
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
    control,
  };
})()`;

/*
 * The nav icons' place on every frame of the next 800ms: the sidebar folds and
 * unfolds around them, and they never leave their column.
 */
const columnTrace = `new Promise((done) => {
  const icon = document.querySelector("aside nav a svg");
  const seen = new Set();
  const start = performance.now();
  const look = () => {
    seen.add(Math.round(icon.getBoundingClientRect().x));
    if (performance.now() - start < 800) requestAnimationFrame(look);
    else done([...seen]);
  };
  look();
})`;

// Nothing on the page is moving or fading any more.
const restProbe = `!document.documentElement.hasAttribute("data-theme-fade") &&
  !document.getAnimations().some((animation) => animation.playState === "running")`;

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

// A tab in the background. Playwright has every page believe it is in front,
// though the browser draws only the one that is, so this one is told.
const background = `Object.defineProperty(document, "visibilityState", {
  get: () => "hidden",
})`;

// AC 11: the browser refuses site storage.
const refusedStorage = `(() => {
  for (const name of ["getItem", "setItem", "removeItem", "clear", "key"]) {
    Storage.prototype[name] = function () {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
  }
})();`;

/*
 * Colours that change with the theme, at 1280px. The nav rows, the collapse
 * button and the account chip carry a colour transition of their own; the page
 * and the Theme caption have none. `ink` pairs with `nav`, `caption` with
 * `icon`: the same token, so the same colour at every moment of a fade.
 */
const colorsProbe = `(() => {
  const read = (selector, property) => {
    const el = document.querySelector(selector);
    return el ? getComputedStyle(el)[property] : null;
  };
  return {
    paper: read("body", "backgroundColor"),
    ink: read("body", "color"),
    nav: read("aside nav a[aria-current]", "color"),
    caption: read('aside div:has(> [role="radiogroup"]) > span', "color"),
    icon: read("aside nav a:not([aria-current]) svg", "color"),
    collapse: read('aside button[aria-label="Collapse sidebar"]', "color"),
    chip: read('aside a[href="/account"] > span', "backgroundColor"),
  };
})()`;
type Colors = Record<
  "paper" | "ink" | "nav" | "caption" | "icon" | "collapse" | "chip",
  string
>;

// The sidebar's geometry around the Theme row, which holds both controls.
const rowProbe = `(() => {${naming}
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const aside = document.querySelector("aside");
  const group = aside.querySelector('[role="radiogroup"]');
  const button = [...aside.querySelectorAll("button")].find(isTheme);
  const [wide, narrow] = [group.parentElement, button.parentElement];
  const row = wide.parentElement;
  const nav = aside.querySelector("nav a");
  const style = (el) => getComputedStyle(el);
  return {
    aside: box(aside),
    scrolls: aside.scrollHeight > aside.clientHeight,
    feeds: box(aside.querySelector("ul")),
    row: box(row),
    nav: box(nav),
    navIcon: box(nav.querySelector("svg")),
    footerTop: box(row.nextElementSibling).y,
    footerBottom: box(row.nextElementSibling).bottom,
    footerBorder: style(row.nextElementSibling).borderTopWidth,
    inNav: row.closest("nav") !== null,
    pill: aside.querySelector("nav > span[aria-hidden]")?.style.transform ?? null,
    caption: wide.querySelector("span").textContent,
    captionX: (() => {
      const range = document.createRange();
      range.selectNodeContents(wide.querySelector("span"));
      return range.getBoundingClientRect().x;
    })(),
    wide: { inert: wide.inert, opacity: style(wide).opacity },
    track: box(group),
    thumb: box(group.querySelector("[data-theme-thumb]")),
    radios: [...group.querySelectorAll('[role="radio"]')].map((radio) => ({
      name: radio.getAttribute("aria-label"),
      title: radio.title,
      stop: radio.tabIndex,
      icon: box(radio.querySelector("svg")),
      box: box(radio),
    })),
    narrow: { inert: narrow.inert, opacity: style(narrow).opacity },
    button: {
      box: box(button),
      name: nameOf(button),
      title: hintOf(button),
      icon: box([...button.querySelectorAll("svg")].find((svg) => style(svg).opacity === "1")),
    },
  };
})()`;
type Edges = Box & { right: number; bottom: number };
type Row = Record<
  "aside" | "row" | "nav" | "navIcon" | "track" | "thumb",
  Edges
> & {
  scrolls: boolean;
  feeds: Edges;
  footerTop: number;
  footerBottom: number;
  footerBorder: string;
  inNav: boolean;
  pill: string | null;
  caption: string;
  captionX: number;
  wide: { inert: boolean; opacity: string };
  narrow: { inert: boolean; opacity: string };
  radios: {
    name: string;
    title: string;
    stop: number;
    icon: Edges;
    box: Edges;
  }[];
  button: {
    box: Edges;
    name: string;
    title: string | null;
    icon: Edges | null;
  };
};

// Where focus is: the element's role and name.
const focusProbe = `(() => {${naming}
  const el = document.activeElement;
  if (!el || el === document.body) return { role: "body", name: "" };
  const style = getComputedStyle(el);
  return {
    role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
    name: nameOf(el),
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
        still?: boolean;
        storageState?: StorageState;
        initScripts?: string[];
        noScript?: boolean;
      } = {},
    ) => {
      const made = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
        colorScheme: options.colorScheme ?? "light",
        ...(options.still ? { reducedMotion: "reduce" } : {}),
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
    // that does not exist (`missing`) is answered with, React's report that it
    // drew a page again (`redrawn`), which stays the page's own, and the icon
    // file the browser asks for by itself in the moment such a page has no head.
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
          const about = message.location().url;
          if (
            (noScript ||
              (missing && about === url) ||
              (redrawn && about === `${origin}/favicon.ico`)) &&
            /Failed to load resource/.test(message.text())
          )
            return;
          const text = `${message.text()} (${about || page.url()})`;
          errors.push(text);
          own?.push(text);
        },
      );
      await page.goto(url);
      if (shell && !noScript) await hydrated(page);
      return page;
    };
    const state = (page: Page) => page.evaluate<State>(stateProbe);
    const focus = (page: Page) => page.evaluate<Focus>(focusProbe);
    const colors = (page: Page) => page.evaluate<Colors>(colorsProbe);
    const rested = (page: Page) =>
      until(() => page.evaluate<boolean>(restProbe));
    // The open sidebar's three buttons, and the one button of the collapsed
    // sidebar and of the phone header. The sidebar holds both, the one out of
    // use inert; the header is there at every width, drawn on a phone only.
    const radio = (page: Page, label: Choice) =>
      page.locator(`aside [role="radio"][aria-label="${label}"]`);
    const button = (page: Page) =>
      page
        .getByRole("button", { name: /^Theme: / })
        .and(page.locator(":visible:not([inert] *)"));
    // A choice through the three buttons, the fade run to its end.
    const pick = async (page: Page, label: Choice) => {
      await radio(page, label).click();
      await rested(page);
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
    // The control shows `choice`, to a screen reader and to the eye.
    const control = (shown: State, choice: Choice) =>
      shown.control?.says === choice && shown.control.draws === choice;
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
                // Drawn by the CSS: React has not run, so it still says System.
                (!onShell || shown.control?.draws === choice),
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
          "never chosen: light on a light device, the control on System, nothing stored",
          shows(start, "System", "light") &&
            control(start, "System") &&
            start.stored === null,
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
        // The front page is the one the browser draws, and so the one whose
        // thumb slides.
        const follow = async (choice: Choice) => {
          await shell.bringToFront();
          return until(async () => {
            const [one, two] = [await state(shell), await state(signIn)];
            return (
              shows(one, choice, "light") &&
              control(one, choice) &&
              shows(two, choice, "light")
            );
          });
        };

        await pick(chooser, "Dark");
        check(
          "Dark in one tab: the other shell page and the sign-in page turn dark, the control says Dark",
          await follow("Dark"),
          [await state(shell), await state(signIn)],
        );
        await pick(chooser, "System");
        check(
          "System in one tab: both follow the device again",
          await follow("System"),
          [await state(shell), await state(signIn)],
        );
        await chooser.bringToFront();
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

        // In the background nothing is drawn, so nothing has to move: the tab
        // is right the moment it comes back.
        await made.addInitScript(background);
        const away = await open(made);
        await pick(chooser, "Dark");
        const there = await until(async () =>
          shows(await state(away), "Dark", "light"),
        );
        const ready = await state(away);
        check(
          "a tab in the background: Dark at once, the colours and the thumb in place before it is drawn again",
          there && ready.background === paper.dark && control(ready, "Dark"),
          ready,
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

    // The fade: 240ms in which every colour on the page runs to its new value.
    await step("the fade", async () => {
      const made = await context(1280, {
        colorScheme: "light",
        initScripts: [writeCounter],
      });
      try {
        const page = await open(made);
        const red = (color: string) => Number(color.match(/[\d.]+/)![0]);
        const before = await colors(page);
        await page.evaluate("window.__same = true");
        // The click, then everything it started held at chosen moments.
        type Held = { at: number; colors: Colors; thumb: number };
        const hold = (label: Choice, moments: number[]) =>
          page.evaluate<Held[]>(`(() => {
            const radios = [...document.querySelectorAll('aside [role="radio"]')];
            radios.find((el) => el.getAttribute("aria-label") === "${label}").click();
            const held = document.getAnimations();
            for (const animation of held) animation.pause();
            const thumb = document.querySelector("[data-theme-thumb]");
            return ${JSON.stringify(moments)}.map((at) => {
              for (const animation of held) animation.currentTime = at;
              return { at, colors: ${colorsProbe}, thumb: thumb.getBoundingClientRect().x };
            });
          })()`);
        const release = async () => {
          await page.evaluate(
            "for (const animation of document.getAnimations()) animation.finish()",
          );
          return rested(page);
        };
        const film = await hold("Dark", [0, 60, 120, 180]);
        const over = await release();
        const after = await colors(page);
        const falls = (values: number[]) =>
          values.every((value, i) => i === 0 || value < values[i - 1]);
        const inStep = (shown: Colors) =>
          shown.nav === shown.ink && shown.icon === shown.caption;
        check(
          "Dark: the page starts from its light colours and darkens, the ink lightens, the thumb slides left from System",
          JSON.stringify(film[0].colors) === JSON.stringify(before) &&
            falls([
              ...film.map((moment) => red(moment.colors.paper)),
              red(after.paper),
            ]) &&
            falls([
              ...film.map((moment) => -red(moment.colors.ink)),
              -red(after.ink),
            ]) &&
            falls(film.map((moment) => moment.thumb)),
          film,
        );
        check(
          "every element is in step with the page at every moment, whatever eases its own colours",
          film.every((moment) => inStep(moment.colors)) &&
            inStep(after) &&
            (Object.keys(before) as (keyof Colors)[]).every(
              (key) =>
                film[2].colors[key] !== before[key] &&
                film[2].colors[key] !== after[key],
            ),
          { before, halfway: film[2].colors, after },
        );
        const shown = await state(page);
        check(
          "then the page rests: dark, the control on Dark, stored, not reloaded",
          over &&
            shows(shown, "Dark", "light") &&
            shown.background === paper.dark &&
            control(shown, "Dark") &&
            shown.stored === "dark" &&
            (await page.evaluate<boolean>("window.__same === true")),
          shown,
        );

        // A click in the middle of a fade, with the real pointer: it lands,
        // and the page turns around from the colours on screen.
        const [halfway] = await hold("Light", [120]);
        const at = (await radio(page, "Dark").boundingBox())!;
        await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
        await page.mouse.down();
        await page.mouse.up();
        const turned = await page.evaluate<{ from: string; theme: string }>(
          `({
            from: document.documentElement.getAnimations()[0].effect.getKeyframes()[0]["--background"],
            theme: document.documentElement.getAttribute("data-theme"),
          })`,
        );
        const rest = await rested(page);
        check(
          "a click halfway through a fade lands, and the page turns around from the colours on screen",
          turned.theme === "dark" &&
            turned.from === halfway.colors.paper &&
            halfway.colors.paper !== paper.dark &&
            halfway.colors.paper !== paper.light &&
            rest &&
            shows(await state(page), "Dark", "light") &&
            control(await state(page), "Dark"),
          { turned, halfway: halfway.colors.paper },
        );

        // Left alone, frame by frame: the click has no pointer, so nothing on
        // the page has a reason of its own to ease, the control's parts aside.
        // A little longer than the fade, for what might start when it ends.
        type Run = {
          took: number;
          papers: string[];
          parts: number;
          eased: string[];
        };
        const live = (target: Page, label: Choice) =>
          target.evaluate<Run>(`new Promise((done) => {
            const html = document.documentElement;
            const papers = [];
            const eased = [];
            let parts = 0;
            const listen = ({ target }) => {
              if (target.matches("[data-theme-thumb], [data-theme-show]")) parts += 1;
              else eased.push(target.tagName + " " + target.getAttribute("class"));
            };
            document.addEventListener("transitionrun", listen, true);
            const start = performance.now();
            const look = () => {
              papers.push(getComputedStyle(document.body).backgroundColor);
              if (html.hasAttribute("data-theme-fade")) return requestAnimationFrame(look);
              const took = Math.round(performance.now() - start);
              setTimeout(() => {
                document.removeEventListener("transitionrun", listen, true);
                done({ took, papers, parts, eased });
              }, 200);
            };
            document.querySelector('aside [role="radio"][aria-label="${label}"]').click();
            look();
          })`);
        await page.mouse.move(700, 500);
        await settle(200);
        const run = await live(page, "Light");
        check(
          "left alone it takes 240ms, from dark through colours in between to light, and nothing else eases, then or after",
          run.took >= 220 &&
            run.took < 600 &&
            run.papers[0] === paper.dark &&
            run.papers.at(-1) === paper.light &&
            run.papers.some(
              (color) => color !== paper.dark && color !== paper.light,
            ) &&
            run.parts > 0 &&
            run.eased.length === 0,
          run,
        );

        // The choice it already has.
        const writes = await page.evaluate<number>("window.__themeWrites");
        await radio(page, "Light").click();
        check(
          "the same choice again writes nothing and starts nothing",
          (await page.evaluate<number>("window.__themeWrites")) === writes &&
            writes === 4 &&
            (await page.evaluate<boolean>(
              '!document.documentElement.hasAttribute("data-theme-fade")',
            )),
          { writes },
        );

        // A page turns while the colours run.
        await radio(page, "Dark").click();
        await page.getByRole("link", { name: "Locations" }).first().click();
        await page.waitForURL(`${origin}/manage/locations`);
        await rested(page);
        check(
          "a link clicked during the fade turns the page, which ends up dark",
          shows(await state(page), "Dark", "light") &&
            (await state(page)).background === paper.dark,
          await state(page),
        );

        const calm = await context(1280, { still: true });
        try {
          const quiet = await open(calm);
          const cut = await live(quiet, "Dark");
          check(
            "reduced motion: dark at once, with nothing in between, the control too",
            cut.papers.every((color) => color === paper.dark) &&
              cut.took < 200 &&
              cut.parts === 0 &&
              cut.eased.length === 0 &&
              control(await state(quiet), "Dark"),
            cut,
          );
        } finally {
          await calm.close();
        }
      } finally {
        await made.close();
      }
    });

    // The sidebar's row at 1280px, open and collapsed.
    await step("row, 1280px", async () => {
      const made = await context(1280, { colorScheme: "light" });
      try {
        const page = await open(made);
        const rowOf = () => page.evaluate<Row>(rowProbe);
        const open1280 = await rowOf();
        const { row, nav, track, thumb, radios } = open1280;
        check(
          "the Theme row: right above the footer's divider (8px), the footer at the sidebar's foot, as tall and wide as a nav row, the word in the nav icons' column",
          !open1280.inNav &&
            !open1280.scrolls &&
            near(open1280.aside.bottom - open1280.footerBottom, 20) &&
            near(open1280.footerTop - row.bottom, 8) &&
            open1280.footerBorder === "1px" &&
            near(row.height, 32) &&
            near(row.height, nav.height) &&
            near(row.x, nav.x) &&
            near(row.width, nav.width) &&
            open1280.caption === "Theme" &&
            near(open1280.captionX, open1280.navIcon.x, 1),
          open1280,
        );
        check(
          "its three buttons, Light, Dark and System, 28 by 24px side by side in a track at the row's right edge, the thumb under System, the only tab stop",
          near(track.right, row.right) &&
            near(track.y + track.height / 2, row.y + row.height / 2) &&
            near(track.height, 28) &&
            radios.map(({ name, title }) => `${name} ${title}`).join() ===
              "Light Light,Dark Dark,System System" &&
            radios.every(
              ({ box, icon }, i) =>
                near(box.width, 28) &&
                near(box.height, 24) &&
                near(box.x, track.x + 2 + 28 * i) &&
                near(icon.width, 14) &&
                near(icon.x + 7, box.x + 14),
            ) &&
            near(thumb.x, radios[2].box.x) &&
            near(thumb.y, radios[2].box.y) &&
            near(thumb.width, 28) &&
            near(thumb.height, 24) &&
            radios.map(({ stop }) => stop).join() === "-1,-1,0" &&
            !open1280.wide.inert &&
            open1280.narrow.inert &&
            open1280.narrow.opacity === "0",
          open1280,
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

        await pick(page, "Dark");
        check(
          "Dark: the pill still on Overview",
          (await rowOf()).pill === "translateY(0px)",
          await rowOf(),
        );
        await pick(page, "System");

        await page.getByRole("button", { name: "Collapse sidebar" }).click();
        await until(async () => near((await rowOf()).aside.width, 60));
        await settle(400);
        const narrow = await rowOf();
        check(
          "collapsed: one button as wide as the nav rows, its icon in their column; title and name Theme: System; the three are out of reach",
          near(narrow.button.box.x, narrow.nav.x) &&
            near(narrow.button.box.width, narrow.nav.width) &&
            near(narrow.button.box.width, 35) &&
            near(narrow.button.box.height, 32) &&
            near(narrow.row.y, row.y) &&
            narrow.button.icon !== null &&
            near(narrow.button.icon.x, narrow.navIcon.x) &&
            near(narrow.button.icon.x, open1280.navIcon.x) &&
            near(narrow.button.icon.width, 16) &&
            narrow.button.name === "Theme: System" &&
            narrow.button.title === "Theme: System" &&
            !narrow.narrow.inert &&
            narrow.narrow.opacity === "1" &&
            narrow.wide.inert &&
            narrow.wide.opacity === "0",
          narrow,
        );
        // From System the look the device does not have, then the device's.
        const round = async (device: "light" | "dark") => {
          await page.emulateMedia({ colorScheme: device });
          await rested(page);
          const seen: string[] = [];
          for (let i = 0; i < 3; i++) {
            await button(page).click();
            await rested(page);
            const now = await state(page);
            const choice = now.control?.says as Choice;
            seen.push(
              shows(now, choice, device) && control(now, choice)
                ? choice
                : JSON.stringify(now),
            );
          }
          return seen.join();
        };
        const rounds = [await round("light"), await round("dark")];
        check(
          "collapsed: a click goes to the next choice, Dark first on a light device and Light first on a dark one, and round to System",
          rounds[0] === "Dark,Light,System" &&
            rounds[1] === "Light,Dark,System",
          rounds,
        );
        const column = page.evaluate<number[]>(columnTrace);
        await page.getByRole("button", { name: "Expand sidebar" }).click();
        const seen = await column;
        const again = await rowOf();
        check(
          "expanded again: the three buttons back where they were, and no row ever moved sideways",
          near(again.aside.width, 216) &&
            JSON.stringify(again.radios) === JSON.stringify(radios) &&
            !again.wide.inert &&
            again.narrow.inert &&
            seen.join() === String(Math.round(open1280.navIcon.x)),
          { seen, again },
        );
      } finally {
        await made.close();
      }
    });

    // The phone header.
    await step("390px", async () => {
      const made = await context(390, {
        colorScheme: "light",
        initScripts: [writeCounter],
      });
      try {
        const page = await open(made);
        const header = () =>
          page.evaluate<{
            header: Box;
            theme: Box | null;
            avatar: Box | null;
            signOut: Box | null;
            label: string | null;
            title: string | null;
            scroll: number;
            width: number;
          }>(`(() => {${naming}
            const box = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            };
            const header = document.querySelector("header");
            const theme = [...header.querySelectorAll("button")].find(isTheme);
            return {
              header: box(header),
              theme: box(theme),
              avatar: box(header.querySelector('a[href="/account"]')),
              signOut: box(header.querySelector('button[aria-label="Sign out"]')),
              label: header.querySelector("span.truncate")?.textContent ?? null,
              title: theme ? hintOf(theme) : null,
              scroll: document.documentElement.scrollWidth,
              width: innerWidth,
            };
          })()`);
        // While a page turns, the pointer finds nothing on it, and the Overview
        // turns in when its data came late.
        let bar = await header();
        await until(async () => (bar = await header()).title !== null);
        const middle = (box: Box | null) => (box ? box.y + box.height / 2 : -1);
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
            bar.title === "Theme: System" &&
            bar.scroll <= bar.width &&
            control(await state(page), "System"),
          bar,
        );
        const seen: boolean[] = [];
        for (const choice of ["Dark", "Light", "System"] as const) {
          await button(page).click();
          await rested(page);
          const now = await state(page);
          seen.push(shows(now, choice, "light") && control(now, choice));
        }
        const same = await header();
        check(
          "390px: a tap goes to Dark, the next to Light, the next back to System; the header keeps its shape",
          seen.every(Boolean) &&
            JSON.stringify(same) === JSON.stringify(bar) &&
            (await page.evaluate<number>("window.__themeWrites")) === 3,
          { seen, same },
        );
        // Faster than the fade.
        const at = bar.theme!;
        await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
        for (let i = 0; i < 6; i++) {
          await page.mouse.down();
          await page.mouse.up();
          await settle(40);
        }
        await rested(page);
        const ended = await state(page);
        check(
          "390px: six quick taps all count, twice round to System",
          (await page.evaluate<number>("window.__themeWrites")) === 9 &&
            shows(ended, "System", "light") &&
            control(ended, "System") &&
            ended.background === paper.light,
          ended,
        );
      } finally {
        await made.close();
      }
    });

    // Keys, focus and `[`.
    await step("keyboard", async () => {
      const made = await context(1280, {
        colorScheme: "light",
        initScripts: [writeCounter],
      });
      try {
        const page = await open(made);
        const asideWidth = () =>
          page.evaluate<number>(
            "document.querySelector('aside').getBoundingClientRect().width",
          );
        const at = async () => {
          const where = await focus(page);
          const now = await state(page);
          return `${where.name}/${now.control?.says}`;
        };

        await radio(page, "System").focus();
        const walk: string[] = [];
        for (const key of [
          "ArrowRight",
          "ArrowRight",
          "ArrowDown",
          "ArrowLeft",
          "ArrowUp",
          "ArrowUp",
        ]) {
          await page.keyboard.press(key);
          await rested(page);
          walk.push(await at());
        }
        const ring = await focus(page);
        check(
          "→ and ↓ go on, ← and ↑ back, round both ends, each choosing what it lands on; the accent ring on it",
          walk.join() ===
            "Light/Light,Dark/Dark,System/System,Dark/Dark,Light/Light,System/System" &&
            ring.outline === `solid 2px ${rgb("#0a64d6")}`,
          { walk, ring },
        );

        // Held down, a key repeats: one step, or the page would flash.
        const hold = async (key: string) => {
          const writes = await page.evaluate<number>("window.__themeWrites");
          for (let i = 0; i < 5; i++) await page.keyboard.down(key);
          await page.keyboard.up(key);
          await rested(page);
          return (await page.evaluate<number>("window.__themeWrites")) - writes;
        };
        const held = await hold("ArrowRight");
        const writes = await page.evaluate<number>("window.__themeWrites");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Space");
        check(
          "a held arrow takes one step; Enter and Space on the chosen button write nothing",
          held === 1 &&
            (await at()) === "Light/Light" &&
            (await page.evaluate<number>("window.__themeWrites")) === writes,
          { held, at: await at() },
        );

        // `[` folds the sidebar from in here, and the focus goes along.
        await page.keyboard.press("[");
        const folded = await until(async () => near(await asideWidth(), 60));
        const onButton = await focus(page);
        await page.keyboard.press("Enter");
        await rested(page);
        const entered = await at();
        await page.keyboard.press("Space");
        await rested(page);
        const spaced = await at();
        const heldEnter = await hold("Enter");
        const afterHold = await at();
        check(
          "[ folds the sidebar, the focus on the one button; Enter and Space go to the next choice, a held Enter one step",
          folded &&
            onButton.name === "Theme: Light" &&
            entered === "Theme: System/System" &&
            spaced === "Theme: Dark/Dark" &&
            heldEnter === 1 &&
            afterHold === "Theme: Light/Light",
          { onButton, entered, spaced, heldEnter, afterHold },
        );
        const column = page.evaluate<number[]>(columnTrace);
        await page.keyboard.press("[");
        const seen = await column;
        const back = await focus(page);
        check(
          "[ again unfolds it, the focus on the chosen one of the three, and no row ever moved sideways",
          near(await asideWidth(), 216) &&
            back.role === "radio" &&
            back.name === "Light" &&
            seen.length === 1,
          { back, seen },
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
