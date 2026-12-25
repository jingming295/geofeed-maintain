// Run after `npm run build` (with `.next/static` and `public/` copied into
// `.next/standalone/`, as the deploy does), with PG_TEST_DATABASE_URL naming a
// geofeed_test_* database whose role may create databases, PLAYWRIGHT_MODULE
// pointing at Playwright, and SHARED_BROWSER one of chromium (default, with
// CHROMIUM_EXECUTABLE), firefox or webkit:
//   SHARED_BROWSER=webkit npx tsx tests/browser/public-pages.ts
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// DESIGN.md · 公开页 and Settings page · Public pages (epic 11, ticket 1), on the
// production server behind HTTPS. The switch is one row for the whole site, so
// the walk makes a database of its own and drops it. Every sentence it looks for
// is read from `src/content/`, so new wording needs no change here.
// Never touched: the front door leads to sign-in, or into the application, as it
// always did, and nothing else is there. The switch: On at once, the sentence
// under it when the server has said so, a click or a key in between ignored with
// the focus kept, one audit row each time, and the very next visitor sees it;
// what a fault, a lost answer, an ended session and an admin no more leave
// behind. A switch that cannot be read: closed for visitors, never called Off in
// Settings, Email untouched, and the other way round. What a search engine gets:
// the first HTML of every listed page, whole, under any Host and whoever asks,
// with its own head, robots.txt, the sitemap and the pictures. What a person
// gets: every link followed, in the same tab; the same page without scripts and
// nothing that looks as if it could be pressed; the way through it by Tab and in
// a screen reader; the design's measures from 320 to 3840px, light and dark, in
// both languages; the right theme from the first frame. Signing in moves into
// the application without a new document. A restart keeps the switch, and
// another configured origin is in every URL. No page or console error, nothing
// asked of another site, nothing stored in the browser.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "otplib";
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  publicPagesNote,
  publicPagesRow,
  switchFailed,
  switchUnknown,
} from "../../src/components/app/public-pages-settings-view";
import {
  announcedBlocks,
  demoNetwork,
  legend,
  places,
  publicFile,
  registryEntry,
  shop,
} from "../../src/content/demo";
import { frame as englishFrame } from "../../src/content/frame.en";
import { frame as chineseFrame } from "../../src/content/frame.zh";
import { home as englishHome } from "../../src/content/home.en";
import { home as chineseHome } from "../../src/content/home.zh";
import {
  languages,
  pageVersion,
  pageVersions,
  publicLanguages,
  publicPages,
  siteName,
  siteUrl,
  type PublicLanguage,
  type PublicPageId,
} from "../../src/content/public-pages";
import { siteFacts } from "../../src/content/site-facts";
import type { FrameWords, HomeWords } from "../../src/content/words";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { testCertificate } from "../mail/gateway";
import { catalogRows, fixture } from "../postgres/catalog-fixture";
import { contrast, over, rgba } from "./contrast";

const database = new URL(process.env.PG_TEST_DATABASE_URL ?? "");
assert.match(database.pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
assert.match(engine, /^(chromium|firefox|webkit)$/);
// The site itself listens on the next one. Both stay below the ports the system
// hands out at random, so no other program is there by accident.
const port = Number(process.env.SHARED_PORT) || 24621;
const origin = `https://localhost:${port}`;
const switchPath = "/api/admin/settings/public-pages";
const password = "Public pages walk password";
const unreadable = "Couldn't load the settings. Reload to try again.";
const unreadableLine =
  '{"scope":"public","event":"switch_unreadable","error":"42P01"}';
// An ordinary browser, and what fetches the preview of a shared link. Next.js
// always sends the second the whole head; the first gets it because of the
// setting `htmlLimitedBots`, which only counts when a request has a User-Agent.
const browserAgent =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const previewAgent = "facebookexternalhit/1.1";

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
  first(): Locator;
  nth(index: number): Locator;
  click(): Promise<void>;
  check(): Promise<void>;
  fill(value: string): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  allInnerTexts(): Promise<string[]>;
  waitFor(): Promise<void>;
  ariaSnapshot(): Promise<string>;
};
type Route = {
  request(): { url(): string };
  abort(): Promise<void>;
  continue(): Promise<void>;
  fetch(): Promise<unknown>;
  fulfill(answer: {
    status: number;
    contentType: string;
    body: string;
  }): Promise<void>;
};
type Context = {
  addCookies(cookies: object[]): Promise<void>;
  cookies(): Promise<object[]>;
  clearCookies(): Promise<void>;
  addInitScript(script: string): Promise<void>;
  newPage(): Promise<Page>;
  pages(): Page[];
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Page = {
  goto(url: string): Promise<{ status(): number } | null>;
  reload(): Promise<unknown>;
  url(): string;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  locator(selector: string): Locator;
  keyboard: { press(key: string): Promise<void> };
  // Page code goes in as a string: a function compiled here reaches the page
  // wrapped in the build's __name, which the page does not have.
  evaluate<T>(fn: string): Promise<T>;
  route(
    url: string | RegExp,
    handler: (route: Route) => unknown,
  ): Promise<void>;
  unroute(url: string | RegExp): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  waitForURL(url: string): Promise<void>;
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

/* ---- The words, from `src/content/` ---- */

const words: Record<PublicLanguage, { home: HomeWords; frame: FrameWords }> = {
  en: { home: englishHome, frame: englishFrame },
  zh: { home: chineseHome, frame: chineseFrame },
};
const facts = siteFacts();
// Every page of the list in each of its languages, and the addresses that are
// not found while the pages are closed: all but the front door, which leads on.
const pages = publicPages.flatMap(({ id }) =>
  pageVersions(id).map((version) => ({ id, ...version })),
);
const hidden = pages.map(({ path }) => path).filter((path) => path !== "/");

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#x27": "'",
};
const decoded = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|#x27);/g, (_, name) => entities[name]);
/** The text of a piece of HTML: no scripts, no comments, no tags. */
const textOf = (html: string) =>
  decoded(
    html
      .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, ""),
  );
const plain = (words: ReactNode) =>
  textOf(renderToStaticMarkup(createElement(Fragment, null, words)));
const squeezed = (text: string) => text.replace(/\s+/g, "");

/** All that the landing page says, from top to bottom, in the design's order. */
const landingWords = (language: PublicLanguage): string[] => {
  const { home, frame } = words[language];
  const { hero, demo, steps, rows, end } = home;
  const doors = [frame.register, frame.signIn];
  const others = pageVersions("home")
    .filter((version) => version.language !== language)
    .map((version) => languages[version.language].name);
  return [
    ...[frame.label.skip, "geofeed/maintain", ...others],
    ...[frame.signIn, frame.register],
    ...[pageVersion("home", language).heading, hero.lead, ...doors, hero.note],
    ...[demo.heading, demoNetwork, demo.network],
    ...legend.flatMap(({ country, blocks }) => [
      country === "other" ? demo.other : demo.countries[country],
      String(blocks),
    ]),
    ...[demo.step1.title, demo.step1.ask],
    ...places.flatMap(({ city, country }) =>
      demo.cities[city] === demo.countries[country]
        ? [demo.cities[city]]
        : [demo.cities[city], demo.countries[country]],
    ),
    ...[demo.step2.title, demo.step2.idle, publicFile.name, publicFile.version],
    ...[...publicFile.lines, demo.publish],
    ...[demo.step3.title, demo.step3.idle, shop.address, shop.greeting],
    ...[shop.item, shop.price, shop.delivery, demo.wait, demo.tip],
    ...[steps.heading, steps.first.when, steps.first.title, steps.first.text],
    ...[demoNetwork, steps.first.count, ...announcedBlocks, steps.first.rest],
    ...[steps.last.when, steps.last.title, steps.last.text],
    ...[announcedBlocks[2], steps.last.example],
    ...registryEntry.flatMap(({ name, value, added }) => [
      ...(added ? ["+"] : []),
      ...[name, value],
    ]),
    rows.heading,
    ...[
      rows.link,
      rows.publish,
      rows.back,
      rows.codes,
      rows.several,
      rows.decide,
    ].flatMap(({ title, text }) => [title, text]),
    ...[end.heading, ...doors, end.need, "geofeed/maintain"],
    ...[frame.footer.who, frame.footer.issues, frame.footer.mail],
    ...[frame.footer.code, ...others],
  ].map(plain);
};
// Each page's own words. A page added to the list does not compile until it is
// here.
const everyWord: Record<PublicPageId, (language: PublicLanguage) => string[]> =
  { home: landingWords };
/** The first of these that the text does not say, after the one before it. */
const missingFrom = (text: string, pieces: string[]): string | null => {
  const all = squeezed(text);
  let from = 0;
  for (const piece of pieces.map(squeezed)) {
    const at = all.indexOf(piece, from);
    if (at < 0) return piece;
    from = at + piece.length;
  }
  return null;
};

/* ---- What the first HTML says about itself ---- */

const tags = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "gi"))].map(
    ([, attributes]) =>
      Object.fromEntries(
        [...attributes.matchAll(/([\w:-]+)="([^"]*)"/g)].map(
          ([, key, value]) => [key.toLowerCase(), decoded(value)],
        ),
      ) as Record<string, string>,
  );
const headOf = (html: string) => {
  const [head, ...rest] = html.split("</head>");
  const metas = tags(head, "meta").filter((tag) => tag.name ?? tag.property);
  return {
    whole: rest.length === 1,
    lang: tags(head, "html")[0]?.lang,
    title: decoded(/<title>([^<]*)<\/title>/.exec(head)?.[1] ?? ""),
    // Everything a search engine or a link preview reads, by name.
    metas: Object.fromEntries(
      metas
        .map(({ name, property, content }) => [name ?? property, content])
        .filter(([name]) => !/^(viewport|next-size-adjust)$/.test(name))
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    links: tags(head, "link")
      .filter(({ rel }) => rel === "canonical" || rel === "alternate")
      .map(({ rel, hreflang, href }) =>
        [rel, hreflang, href].filter(Boolean).join(" "),
      )
      .sort(),
  };
};
/** The head one version of a page must have, on this origin. */
const headWanted = (
  from: string,
  id: PublicPageId,
  language: PublicLanguage,
) => {
  const { path, title, description } = pageVersion(id, language);
  const { preview, tag } = languages[language];
  const url = siteUrl(from, path);
  const image = `${from}${preview.path}`;
  const metas: Record<string, string> = {
    description,
    "og:description": description,
    "og:image": image,
    "og:image:alt": preview.alt,
    "og:image:height": "630",
    "og:image:type": "image/png",
    "og:image:width": "1200",
    "og:site_name": siteName,
    "og:title": title,
    "og:type": "website",
    "og:url": url,
    "twitter:card": "summary_large_image",
    "twitter:description": description,
    "twitter:image": image,
    "twitter:image:alt": preview.alt,
    "twitter:image:height": "630",
    "twitter:image:type": "image/png",
    "twitter:image:width": "1200",
    "twitter:title": title,
  };
  return {
    whole: true,
    lang: tag,
    title,
    metas,
    links: [
      `alternate x-default ${siteUrl(from, pageVersion(id, "en").path)}`,
      ...pageVersions(id).map(
        (each) =>
          `alternate ${languages[each.language].tag} ${siteUrl(from, each.path)}`,
      ),
      `canonical ${url}`,
    ].sort(),
  };
};

/* ---- Probes that run in the page ---- */

// The Public pages section as a person gets it: its words, the choice it says
// and the one its thumb lies under, the line below the card, and the focus.
type Section = {
  row: string;
  note: string;
  chosen: string;
  thumb: string;
  said: string;
  focus: string;
  card: number | null;
};
const sectionProbe = `(() => {
  const heading = [...document.querySelectorAll("main h2")].find((each) => each.textContent === "Public pages");
  const section = heading?.closest("section");
  if (!section) return null;
  const middle = (el) => { const r = el.getBoundingClientRect(); return r.x + r.width / 2; };
  const group = section.querySelector('[role="radiogroup"]');
  const radios = [...(group?.querySelectorAll('[role="radio"]') ?? [])];
  const names = (test) => radios.filter(test).map((radio) => radio.innerText.trim()).join();
  const thumb = group && middle(group.querySelector('[data-slot="segmented-control-thumb"]'));
  const [row, note] = group ? [...section.querySelectorAll("p")].map((each) => each.textContent) : ["", ""];
  const at = document.activeElement;
  return {
    row,
    note,
    chosen: names((radio) => radio.getAttribute("aria-checked") === "true"),
    thumb: names((radio) => Math.abs(middle(radio) - thumb) < 1),
    said: section.querySelector('[role="status"]').textContent,
    focus: at === document.body ? "nothing" : group?.contains(at) ? at.innerText.trim() : "elsewhere",
    card: group ? group.parentElement.getBoundingClientRect().height : null,
  };
})()`;

// Nothing on the page is moving or fading any more.
const restProbe = `!document.getAnimations().some((animation) => animation.playState === "running")`;

/*
 * The page's colour on each of the first frames that show any text, before the
 * frame is painted. A theme that came later than the text would show here.
 */
const framesTrace = `(() => {
  window.__frames = [];
  const look = () => {
    const body = document.body;
    if (body && body.innerText.trim())
      window.__frames.push(getComputedStyle(body).backgroundColor);
    if (window.__frames.length < 30) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
})();`;

// What has the focus: its name, and where it goes.
const focusProbe = `(() => {
  const at = document.activeElement;
  if (!at || at === document.body) return "nothing";
  if (at.id) return "#" + at.id;
  return (at.getAttribute("aria-label") || at.innerText).trim() + " → " + (at.getAttribute("href") ?? at.tagName);
})()`;

/*
 * The landing page's measures, in pixels from the page's top left corner. The
 * line that leads from the block that moves is the block's ::after.
 */
const measureProbe = `(() => {
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, right: r.right + scrollX, bottom: r.bottom + scrollY };
  };
  const linesOf = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rows = [];
    for (const r of range.getClientRects())
      if (r.width > 1 && !rows.some((y) => Math.abs(y - r.y) < 8)) rows.push(r.y);
    return rows.length;
  };
  const size = (el) => Number.parseFloat(getComputedStyle(el).fontSize);
  const inUse = (el) => el.getClientRects().length > 0;
  const main = document.querySelector("main");
  const h1 = main.querySelector("h1");
  const [lead, doors, note] = [...h1.parentElement.children].slice(1);
  const band = document.getElementById("try").closest("section");
  const [strip, ruler] = [...band.children].filter((el) => el.getAttribute("aria-hidden") === "true");
  const blocks = all(":scope > span > span", strip);
  const moving = strip.children[2].firstElementChild;
  const after = getComputedStyle(moving, "::after");
  const number = (value) => Number.parseFloat(value) || 0;
  const line = {
    x: box(moving).x + box(moving).width / 2,
    bottom: box(moving).bottom - number(getComputedStyle(moving).borderBottomWidth) + number(after.marginTop) + number(after.height),
  };
  const steps = all("ol > li", band);
  const placeList = steps[0].querySelector("ul");
  const cards = all("ul > li > div:last-child > div", document.getElementById("steps").closest("section"));
  const cities = all(":scope > span > span", ruler).map((cell) => {
    const name = cell.lastElementChild;
    if (!name) return null;
    const [a, b] = [box(cell), box(name)];
    return b.y >= a.bottom - 1 ? "left out" : b.y >= a.y - 1 && b.right <= a.right + 0.5 ? "whole" : "cut";
  }).filter(Boolean);
  const start = document.getElementById("start");
  const closing = start.closest("section").firstElementChild;
  const footer = document.querySelector("footer > div");
  const links = all("a").filter(inUse);
  // A finger hits the link itself, up to the top and bottom of each line of it;
  // the way past the header is out of sight until it has the focus.
  const reached = (a) => {
    a.scrollIntoView({ block: "center", behavior: "instant" });
    return [...a.getClientRects()].every((r) => r.bottom < 0 || [0.1, 0.5, 0.9].every((part) =>
      [r.y + 1, r.bottom - 1].every((y) => a.contains(document.elementFromPoint(r.x + r.width * part, y)))));
  };
  const small = links.filter((a) => box(a).height < 43.9 || !reached(a));
  scrollTo(0, 0);
  const shared = (a, b) => {
    const [p, q] = [box(a), box(b)];
    return Math.min(p.right, q.right) - Math.max(p.x, q.x) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.y, q.y) > 1;
  };
  const wide = all("body *").filter((el) => inUse(el) && !el.closest('[aria-hidden="true"]') && box(el).right > innerWidth + 0.5 && !el.closest(".overflow-x-auto"));
  return {
    sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    beyond: wide.length,
    h1: { ...box(h1), lines: linesOf(h1), size: size(h1) },
    phrases: all("h1 > span, h2 > span").map(linesOf),
    lead: box(lead), doors: box(doors), note: box(note),
    button: box(doors.firstElementChild).height,
    band: box(band),
    strip: { ...box(strip), blocks: blocks.length, first: box(blocks[0]).x, last: box(blocks.at(-1)).right },
    line,
    cities,
    stepsTop: box(steps[0].parentElement).y,
    steps: steps.map(box),
    places: all("li", placeList).map(box),
    level: steps.map((step) => box(step.children[2]).y),
    roomy: steps.slice(1).every((step) => box(step.lastElementChild.firstElementChild).height <= box(step.lastElementChild).height),
    rows: steps.slice(1).map((step) => box(step.lastElementChild).height),
    more: box(document.getElementById("steps")),
    tip: box(band.nextElementSibling.firstElementChild),
    cards: cards.map(box),
    closing: { ...box(closing), blocks: all(":scope > span > span", closing).length, first: box(closing.querySelector("span > span")).x, last: box(all(":scope > span > span", closing).at(-1)).right, filled: all("*", closing).filter((el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)").length },
    end: { ...box(start), lines: linesOf(start), size: size(start) },
    footer: [...footer.children].map(box),
    small: small.map((a) => a.innerText.trim() + " " + box(a).height),
    crowded: links.flatMap((a, i) => links.slice(i + 1).filter((b) => shared(a, b)).map((b) => a.innerText.trim() + " and " + b.innerText.trim())),
    dark: document.documentElement.classList.contains("dark"),
    paper: getComputedStyle(document.body).backgroundColor,
  };
})()`;
type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
};
type Lines = Box & { lines: number; size: number };
type Strip = Box & { blocks: number; first: number; last: number };
type Measures = {
  sideways: number;
  beyond: number;
  h1: Lines;
  /** How many lines each phrase of a Chinese heading takes. */
  phrases: number[];
  lead: Box;
  doors: Box;
  note: Box;
  button: number;
  band: Box;
  strip: Strip;
  line: { x: number; bottom: number };
  cities: ("whole" | "left out" | "cut")[];
  stepsTop: number;
  steps: Box[];
  /** Where the thing under each step's sentence begins. */
  level: number[];
  /** Whether each sentence fits where a button will be, and that row's height. */
  roomy: boolean;
  rows: number[];
  places: Box[];
  more: Box;
  tip: Box;
  cards: Box[];
  closing: Strip & { filled: number };
  end: Lines;
  footer: Box[];
  /** Links a finger hits on less than 44px, and pairs that share a place. */
  small: string[];
  crowded: string[];
  dark: boolean;
  paper: string;
};
// Draws the page as the fonts of Windows and of a Mac would, told with one of this
// machine's. Segoe UI and Roboto are as wide as Liberation Sans and San Francisco
// at most 4% wider, so 5% covers them all; and they sit differently on a line than
// the data among them. Fails when the machine has neither font.
const otherFonts = `(() => {
  const style = document.createElement("style");
  style.textContent =
    '@font-face { font-family: Other; src: local("Liberation Sans"), local("Arial"); ascent-override: 108%; descent-override: 26% }' +
    " body { font-family: Other; letter-spacing: 0.024em } .font-mono, .font-mono * { letter-spacing: 0 }";
  document.head.append(style);
  return document.fonts.load("16px Other").then((faces) => faces.length);
})()`;
const near = (a: number, b: number, tolerance = 1) =>
  Math.abs(a - b) <= tolerance;

/*
 * What must stand out from the ground beside it: every word, but for the site's
 * name, which is a logo, and the edge of every address block. The colours under
 * it go from the one on top down to the first that is solid.
 */
const paintProbe = `(() => {
  const under = (el) => {
    const found = [];
    for (let at = el; at; at = at.parentElement) {
      const color = getComputedStyle(at).backgroundColor;
      const alpha = Number(/^rgba\\(.*, ([\\d.]+)\\)$/.exec(color)?.[1] ?? 1);
      if (alpha > 0) found.push(color);
      if (alpha === 1) break;
    }
    return found;
  };
  const inUse = (el) => el.getClientRects().length > 0 && !el.closest("script, style");
  const words = [...document.querySelectorAll("body *")]
    .filter((el) => [...el.childNodes].some((node) => node.nodeType === 3 && node.data.trim()))
    .filter((el) => inUse(el) && !el.closest("a[aria-label]"))
    .map((el) => ({ what: el.textContent.trim(), ink: getComputedStyle(el).color, on: under(el), beside: under(el), need: 4.5 }));
  const blocks = [...document.querySelectorAll(".border-block-edge, .border-draft-ink")]
    .filter(inUse)
    .map((el) => ({ what: "a block's edge", ink: getComputedStyle(el).borderTopColor, on: under(el), beside: under(el.parentElement), need: 3 }));
  return { words, blocks };
})()`;
type Painted = {
  what: string;
  ink: string;
  on: string[];
  beside: string[];
  need: number;
};
/** Those of them that are too faint, each with its contrast. */
const tooFaint = (painted: Painted[]) => {
  const flat = (colours: string[]) =>
    colours.map(rgba).reduceRight((base, top) => over(top, base));
  return painted
    .map(({ what, ink, on, beside, need }) => ({
      ...{ what, need },
      ratio: contrast(over(rgba(ink), flat(on)), flat(beside)),
    }))
    .filter(({ ratio, need }) => ratio < need)
    .map(({ what, ratio }) => `${what}: ${ratio.toFixed(2)}`);
};

async function main() {
  const root = createPostgresPool(readPostgresConfig(process.env, "test"));
  const owned = `geofeed_test_public_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(database);
  url.pathname = `/${owned}`;
  const dir = mkdtempSync(join(tmpdir(), "public-pages-"));
  const certificate = await testCertificate();
  // Everything the site prints, and whatever its pages complain about.
  const printed: string[] = [];
  const errors: string[] = [];
  const elsewhere = new Set<string>();
  /** The site's own lines in the log, without their times. */
  const logLines = () =>
    printed
      .join("")
      .split("\n")
      .map((line) => line.trim().replace(/"at":"[^"]*",/, ""))
      // What Next.js says when it starts.
      .filter((line) => line && !/^(▲ Next\.js|- \w+:|✓ )/.test(line));
  let pool: ReturnType<typeof createPostgresPool> | undefined;
  let app: ChildProcess | undefined;
  let front: ReturnType<typeof httpsServer> | undefined;
  let browser: Browser | undefined;
  const stop = async () => {
    const running = app;
    app = undefined;
    if (!running || running.exitCode !== null) return;
    const gone = new Promise((resolve) => running.once("exit", resolve));
    running.kill();
    await gone;
  };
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

    const secret = randomBytes(32).toString("base64");
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "production",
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
    };
    mkdirSync(join(dir, "feeds"));

    /**
     * One request straight to the site, from an ordinary browser unless told
     * otherwise: no cookie, no redirect followed, and any `Host` it likes.
     */
    const read = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{
        status: number;
        headers: IncomingHttpHeaders;
        body: string;
        bytes: Buffer;
      }>((resolve, reject) => {
        const asked = httpRequest(
          {
            host: "127.0.0.1",
            port: port + 1,
            path,
            headers: {
              host: `localhost:${port}`,
              "user-agent": browserAgent,
              ...headers,
            },
          },
          (answer) => {
            const parts: Buffer[] = [];
            answer.on("data", (part: Buffer) => parts.push(part));
            answer.on("error", reject);
            answer.on("end", () => {
              const bytes = Buffer.concat(parts);
              resolve({
                status: answer.statusCode ?? 0,
                headers: answer.headers,
                body: bytes.toString("utf8"),
                bytes,
              });
            });
          },
        );
        asked.setTimeout(15_000, () => asked.destroy(new Error("no answer")));
        asked.on("error", reject);
        asked.end();
      });
    const start = async (over: Record<string, string> = {}) => {
      const child = spawn(process.execPath, [".next/standalone/server.js"], {
        env: { ...env, ...over } as unknown as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      app = child;
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (text) => printed.push(String(text)));
      const answered = await until(
        async () =>
          child.exitCode !== null || (await read("/api/health")).status === 200,
        30_000,
      );
      assert.ok(
        answered && child.exitCode === null,
        `the server never came up\n${printed.join("").slice(-1000)}`,
      );
    };
    await start();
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
            headers: request.headers,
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
    // A port somebody else holds has to end in the clean-up below, not in a
    // server, a database and a directory left behind.
    await new Promise<void>((resolve, reject) =>
      listening.once("error", reject).listen(port, "127.0.0.1", resolve),
    );

    const store = new PostgresIdentityStore(db);
    const { full } = catalogRows(db, store);
    const passwordHash = await hashPlainPassword(password);
    const account = async (role = "user") => {
      const email = `${randomUUID()}@example.test`;
      const { id } = (
        await db.query<{ id: string }>(
          `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
           VALUES ($1,$2,'argon2id',$3,'active',clock_timestamp(),'email') RETURNING id`,
          [email, passwordHash, role],
        )
      ).rows[0];
      return { id, email, token: await full(id) };
    };
    const ada = await account("platform_admin");
    const reader = await account();
    const halfway = (
      await store.issueSession(
        (await account()).id,
        "password_verified",
        fixture,
      )
    ).token;
    const cookie = (token: string) => ({
      cookie: `geofeed_pg_session=${token}`,
    });

    /** What the database holds of the switch, and who moved it. */
    const stored = async () => ({
      enabled: (
        await db.query<{ enabled: boolean }>(
          "SELECT enabled FROM public_pages_settings",
        )
      ).rows.map((row) => row.enabled),
      moves: (
        await db.query<{ actor: string; after: string }>(
          `SELECT actor_user_id AS actor, metadata->>'after' AS after
             FROM identity_audit_events WHERE action = 'set_public_pages'
            ORDER BY created_at, id`,
        )
      ).rows.map(
        (row) => `${row.actor === ada.id ? "ada" : "somebody"} ${row.after}`,
      ),
    });
    const put = (enabled: boolean) =>
      db.query(
        `INSERT INTO public_pages_settings (key, enabled) VALUES ('global', $1)
         ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled`,
        [enabled],
      );
    /** Runs `body` while the site cannot read one of its tables. */
    const without = async (table: string, body: () => Promise<void>) => {
      await db.query(`ALTER TABLE ${table} RENAME TO out_of_reach`);
      try {
        await body();
      } finally {
        await db.query(`ALTER TABLE out_of_reach RENAME TO ${table}`);
      }
    };

    const playwright = createRequire(import.meta.url)(
      process.env.PLAYWRIGHT_MODULE ?? "playwright",
    ) as Record<string, { launch(options: object): Promise<Browser> }>;
    const launched = await playwright[engine].launch(
      engine === "chromium"
        ? {
            executablePath: process.env.CHROMIUM_EXECUTABLE,
            args: ["--no-sandbox"],
          }
        : {},
    );
    browser = launched;
    console.log(`# ${engine} ${launched.version()}`);

    const signedIn = (token: string) => [
      {
        name: "geofeed_pg_session",
        value: token,
        url: origin,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ];
    const open = async (
      path: string,
      {
        token = null,
        width = 1280,
        height = 900,
        dark = false,
        scripts = true,
        before = "",
      }: {
        token?: string | null;
        width?: number;
        height?: number;
        dark?: boolean;
        scripts?: boolean;
        /** Page code that runs before the page's own. */
        before?: string;
      } = {},
    ) => {
      const context = await launched.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width, height },
        colorScheme: dark ? "dark" : "light",
        javaScriptEnabled: scripts,
      });
      context.setDefaultTimeout(10_000);
      if (before) await context.addInitScript(before);
      if (token) await context.addCookies(signedIn(token));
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
          const from = message.location().url;
          // The browser names every refused request, and this walk asks for
          // plenty: saves that must not succeed, and pages that are not there.
          if (
            /Failed to load resource|status of [45]\d\d/.test(message.text()) &&
            [switchPath, "/no-such-page", "/admin/settings", ...hidden].some(
              (path) => from.endsWith(path),
            )
          )
            return;
          errors.push(
            `console: ${message.text().slice(0, 300)} (${from}, on ${page.url()})`,
          );
        },
      );
      page.on("request", (request: { url(): string }) => {
        const asked = request.url();
        if (!asked.startsWith(`${origin}/`) && !asked.startsWith("data:"))
          elsewhere.add(asked);
      });
      const answer = await page.goto(origin + path);
      return { page, context, status: answer?.status() ?? 0 };
    };
    const text = (page: Page) =>
      page.evaluate<string>("document.body.innerText.trim()");
    const rested = (page: Page) =>
      until(() => page.evaluate<boolean>(restProbe));

    /* ---- Closed ---- */

    const notFoundWords = "404\n\nPage not found.\n\nBack to home";
    // The look of what a page says: each piece's place, size and colours.
    const lookProbe = `[...document.querySelectorAll("h1, p, a")].map((el) => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return [el.textContent, r.x, r.y, r.width, r.height, s.color, s.fontSize, s.fontWeight, s.fontFamily].join("|");
    })`;
    /** With the public pages closed, whatever closed them; how many it asked. */
    const closed = async (label: string) => {
      const answers = await Promise.all([
        ...["/", "/robots.txt", "/sitemap.xml"].map((path) => read(path)),
        ...hidden.flatMap((path) => [
          read(path),
          read(path, cookie(ada.token)),
        ]),
      ]);
      const [home, robots, sitemap, ...rest] = answers;
      same(
        `${label}: / leads to sign-in, every other page of the list (${hidden.join(", ")}) is not found, signed in or not, and kept out of search engines, there is no robots.txt or sitemap, and nothing gives the pages away`,
        [
          [home.status, home.headers.location],
          rest.map(({ status, body }) => [status, headOf(body).metas.robots]),
          [robots.status, robots.headers["cache-control"]],
          [sitemap.status, sitemap.headers["cache-control"]],
          answers.some((answer) => answer.headers["set-cookie"]),
          pages.some(({ title, heading }) =>
            answers.some(({ body }) =>
              [title, heading].some((each) => body.includes(each)),
            ),
          ),
        ],
        [
          [307, "/identity/login"],
          rest.map(() => [404, "noindex"]),
          [404, "no-store"],
          [404, "no-store"],
          false,
          false,
        ],
      );
      return answers.length;
    };
    /** Whoever is signed in goes on from the front door, open or closed. */
    const goesOn = async (label: string) =>
      same(
        `${label}: signed in, / goes on to the application, or to the missing second step`,
        await Promise.all(
          [ada.token, reader.token, halfway].map(async (token) => {
            const answer = await read("/", cookie(token));
            return [answer.status, answer.headers.location];
          }),
        ),
        [
          [307, "/app"],
          [307, "/app"],
          [307, "/identity/mfa"],
        ],
      );

    await step("never touched", async () => {
      await closed("never touched");
      await goesOn("never touched");
      const visitor = await open("/");
      same(
        "never touched: a visitor to the home page arrives at sign-in",
        [visitor.page.url(), await visitor.page.locator("h1").count()],
        [`${origin}/identity/login`, 1],
      );
      const missing = [];
      for (const path of ["/no-such-page", ...hidden]) {
        const { page, status, context } = await open(path);
        await page.getByRole("link", { name: "Back to home" }).waitFor();
        missing.push([
          status,
          await text(page),
          await page.evaluate<string[]>(lookProbe),
        ]);
        await context.close();
      }
      const unknown = JSON.stringify(missing[0]);
      check(
        `never touched: any unknown address and every other page of the list (${hidden.join(", ")}) are the same not-found page`,
        missing.every((each) => JSON.stringify(each) === unknown) &&
          missing[0][0] === 404 &&
          missing[0][1] === notFoundWords,
        missing.map((each) => each.slice(0, 2)),
      );
      // Not found inside the application is drawn inside the application.
      const refused = await open("/admin/settings", { token: reader.token });
      await refused.page.getByRole("link", { name: "Back to home" }).waitFor();
      same(
        "never touched: an administrator's page is not found for anybody else, with the sidebar beside it",
        [
          refused.status,
          await refused.page.evaluate<[number, string | undefined]>(`[
            document.querySelectorAll("aside").length,
            document.querySelector("main")?.innerText.trim(),
          ]`),
        ],
        [404, [1, notFoundWords]],
      );
      await refused.context.close();
      await visitor.context.close();
      same("and nobody's look wrote anything", await stored(), {
        enabled: [],
        moves: [],
      });
    });

    /* ---- The switch in Settings ---- */

    const section = (page: Page) => page.evaluate<Section | null>(sectionProbe);
    const settled = async (page: Page) => {
      await rested(page);
      return (await section(page))!;
    };
    const radio = (page: Page, name: "On" | "Off") =>
      page.getByRole("radio", { name, exact: true });
    // The switch answers from the moment React has taken it over.
    const usable = async (page: Page) =>
      assert.ok(
        await until(
          () =>
            page.evaluate<boolean>(
              `Object.keys(document.querySelector('[role="radiogroup"][aria-label="Public pages"]')).some((key) => key.startsWith("__reactProps"))`,
            ),
          10_000,
        ),
        "the switch never became usable",
      );
    const settings = async (over: { token?: string; width?: number } = {}) => {
      const opened = await open("/admin/settings", {
        token: ada.token,
        ...over,
      });
      await usable(opened.page);
      return opened;
    };
    /** Its answers are held back until `release`; `count` are the requests. */
    const hold = async (page: Page) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const seen = { count: 0, release };
      await page.route(`**${switchPath}`, async (route) => {
        seen.count += 1;
        await held;
        await route.continue();
      });
      return seen;
    };
    const says = (page: Page, note: string) =>
      until(async () => (await section(page))?.note === note);
    const standing = ({ chosen, thumb, note, said }: Section) => ({
      chosen,
      thumb,
      note,
      said,
    });
    const at = (on: boolean, said = "") => ({
      chosen: on ? "On" : "Off",
      thumb: on ? "On" : "Off",
      note: publicPagesNote(on),
      said,
    });

    await step("the switch", async () => {
      const { page, context } = await settings();
      const first = await settled(page);
      same(
        "Settings: Public pages stands under Email, and never touched is Off",
        [
          (await page.locator("main h2").allInnerTexts()).map((each) =>
            each.trim(),
          ),
          first.row,
          standing(first),
        ],
        [["Email", "Public pages"], publicPagesRow, at(false)],
      );
      const waiting = await hold(page);
      await radio(page, "On").click();
      const during = await settled(page);
      same(
        "On: the thumb goes there at once, and the sentence waits for the server",
        [standing(during), (await stored()).enabled],
        [{ ...at(true), note: publicPagesNote(false) }, []],
      );
      await radio(page, "Off").click();
      for (const key of ["ArrowRight", "ArrowLeft", " ", "Enter"])
        await page.keyboard.press(key);
      const after = await settled(page);
      same(
        "a click or a key while it is being saved does nothing, and the focus stays",
        [standing(after), after.focus, waiting.count],
        [standing(during), "On", 1],
      );
      waiting.release();
      const saved = await says(page, publicPagesNote(true));
      const open = await settled(page);
      same(
        "saved: the sentence says what it does now, the card kept its height, and there is one row and one audit row",
        [saved, standing(open), open.card, open.focus, await stored()],
        [
          true,
          at(true),
          first.card,
          "On",
          { enabled: [true], moves: ["ada on"] },
        ],
      );
      const visitor = await read("/");
      same(
        "the next visitor to the home page reads it",
        [visitor.status, headOf(visitor.body).title],
        [200, pageVersion("home", "en").title],
      );

      await page.unroute(`**${switchPath}`);
      let asked = 0;
      page.on("request", (request: { url(): string }) => {
        if (request.url().endsWith(switchPath)) asked += 1;
      });
      await page.keyboard.press("Enter");
      await page.keyboard.press(" ");
      await radio(page, "On").click();
      await settle(200);
      const again = asked;
      await page.keyboard.press("ArrowRight");
      const off = await says(page, publicPagesNote(false));
      const now = await settled(page);
      same(
        "the chosen half again is no change; an arrow turns it off, and the focus goes along",
        [again, off, standing(now), now.focus, asked],
        [0, true, at(false), "Off", 1],
      );
      await closed("turned off");
      await page.keyboard.press("ArrowLeft");
      await says(page, publicPagesNote(true));
      same("each move left its own audit row", await stored(), {
        enabled: [true],
        moves: ["ada on", "ada off", "ada on"],
      });
      await context.close();
    });

    await step("answers that say no", async () => {
      const { page, context } = await settings();
      const before = await stored();
      const press = async (name: "On" | "Off", line: string) => {
        await radio(page, name).click();
        await until(async () => (await section(page))?.said === line);
        return settled(page);
      };
      await without("public_pages_settings", async () => {
        const seen = await press("Off", switchFailed);
        same(
          "a fault on the site's side: the thumb is back, nothing changed, and the focus is kept",
          [standing(seen), seen.focus !== "nothing"],
          [at(true, switchFailed), true],
        );
      });
      const answers: [label: string, line: string, answer: object | null][] = [
        ["no answer at all", switchUnknown, null],
        [
          "an answer nobody can read",
          switchUnknown,
          { status: 502, contentType: "text/html", body: "<h1>Bad gateway" },
        ],
        [
          "a 429 from whatever stands in front",
          switchFailed,
          { status: 429, contentType: "text/plain", body: "Too many" },
        ],
      ];
      for (const [label, line, answer] of answers) {
        await page.route(`**${switchPath}`, (route) =>
          answer ? route.fulfill(answer as never) : route.abort(),
        );
        // The line of the time before goes away with the click, so it is not
        // taken for this one's.
        same(
          `${label}: the thumb is back, and the line says what is known`,
          standing(await press("Off", line)),
          at(true, line),
        );
        await page.unroute(`**${switchPath}`);
      }
      same("none of these wrote anything", await stored(), before);
      await page.route(`**${switchPath}`, async (route) => {
        await route.fetch();
        await route.abort();
      });
      const lost = await press("Off", switchUnknown);
      const behind = (await stored()).enabled;
      await page.unroute(`**${switchPath}`);
      await page.reload();
      await usable(page);
      same(
        "saved, but the answer got lost: never “Nothing changed”, and a reload shows how it stands",
        [standing(lost), behind, standing(await settled(page))],
        [at(true, switchUnknown), [false], at(false)],
      );
      await context.close();

      const bo = await account("platform_admin");
      const was = await stored();
      const ended = await settings({ token: bo.token });
      await store.revokeCurrentSession(bo.token);
      await radio(ended.page, "On").click();
      await ended.page.waitForURL(`${origin}/identity/login`);
      await ended.context.close();
      const cy = await account("platform_admin");
      const demoted = await settings({ token: cy.token });
      await db.query("UPDATE users SET role = 'user' WHERE id = $1", [cy.id]);
      await radio(demoted.page, "On").click();
      const gone = await until(async () =>
        (await text(demoted.page)).includes("Page not found."),
      );
      await demoted.context.close();
      same(
        "an ended session goes to sign-in, an admin no more finds no page, and neither moved the switch",
        [gone, await stored()],
        [true, was],
      );
    });

    await step("a switch that cannot be read", async () => {
      await put(true);
      const before = logLines().length;
      await without("public_pages_settings", async () => {
        const asked = await closed("unreadable");
        await settle(200);
        same(
          "one line in the log for each request, with the fault's class and nothing else",
          logLines().slice(before),
          Array(asked).fill(unreadableLine),
        );
        await goesOn("unreadable");
        const { page, context } = await open("/admin/settings", {
          token: ada.token,
        });
        const seen = await section(page);
        same(
          "Settings says so under its own name and offers no switch, never Off",
          [seen?.said, await page.getByRole("radio", { name: "On" }).count()],
          [unreadable, 0],
        );
        // Email, set up for the first time meanwhile.
        const part = (name: string) =>
          page.locator(`main form :not([inert] *)[data-at="${name}"]`);
        await until(() =>
          page.evaluate<boolean>(
            `Object.keys(document.querySelector("main form")).some((key) => key.startsWith("__reactProps"))`,
          ),
        );
        for (const [name, value] of Object.entries({
          host: "smtp.example.com",
          username: "mailer",
          password: "a password for the gateway",
          from: "noreply@example.com",
        }))
          await part(name).fill(value);
        await page.getByRole("button", { name: "Save…", exact: true }).click();
        await part("currentPassword").fill(password);
        await page.keyboard.press("Enter");
        check(
          "and Email can still be set up and saved",
          await until(async () =>
            (await text(page)).includes(
              "Saved. New emails go out through smtp.example.com.",
            ),
          ),
        );
        await context.close();
      });
      await without("email_settings", async () => {
        const { page, context } = await settings();
        const statuses = await page
          .locator('main [role="status"]')
          .allInnerTexts();
        await radio(page, "Off").click();
        const off = await says(page, publicPagesNote(false));
        await radio(page, "On").click();
        const on = await says(page, publicPagesNote(true));
        same(
          "Email unreadable: it says so, and the switch works",
          [
            await page.locator("main h2").allInnerTexts(),
            statuses,
            await page.locator("main form").count(),
            off,
            on,
          ],
          [["Email", "Public pages"], [unreadable, ""], 0, true, true],
        );
        await context.close();
      });
    });

    /* ---- Open: what a search engine reads ---- */

    await step("the first HTML", async () => {
      await put(true);
      await goesOn("open");
      const strange = {
        host: "somebody-elses.example",
        "x-forwarded-host": "somebody-elses.example",
        "x-forwarded-proto": "http",
      };
      for (const { id, path, language } of pages) {
        const answer = await read(path);
        same(
          `${path}: its own title, description, address, languages and share data, all in <head>`,
          headOf(answer.body),
          headWanted(origin, id, language),
        );
        const outline = tags(answer.body, "h1").length;
        same(
          `${path}: every word is in the first HTML, in the design's order, under one H1, and no cookie comes with it`,
          [
            answer.status,
            missingFrom(textOf(answer.body), everyWord[id](language)),
            outline,
            answer.headers["set-cookie"] ?? null,
          ],
          [200, null, 1, null],
        );
        const others = await Promise.all([
          read(path, strange),
          read(path, { "accept-language": language === "en" ? "zh-CN" : "en" }),
          read(path, { "user-agent": previewAgent }),
          ...(path === "/"
            ? []
            : [read(path, cookie(reader.token)), read(path, cookie(halfway))]),
        ]);
        check(
          `${path}: the same to the letter under any Host, in any browser language and for a link preview${path === "/" ? "" : ", signed in or not"}`,
          others.every(
            (other) => other.status === 200 && other.body === answer.body,
          ) && !others[0].body.includes("somebody-elses"),
          others.map((other) => [other.status, other.body.length]),
        );
      }
      for (const [label, headers] of [
        ["", {}],
        [", under another Host too", strange],
      ] as const) {
        const [robots, sitemap] = await Promise.all([
          read("/robots.txt", headers),
          read("/sitemap.xml", headers),
        ]);
        same(
          `robots.txt keeps nothing out and names the sitemap, which has each page once${label}`,
          [
            [robots.status, robots.headers["cache-control"], robots.body],
            [
              sitemap.status,
              sitemap.headers["cache-control"],
              sitemap.headers["content-type"],
              [...sitemap.body.matchAll(/<loc>([^<]*)<\/loc>/g)].map(
                ([, loc]) => loc,
              ),
            ],
          ],
          [
            [
              200,
              "no-store",
              `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`,
            ],
            [
              200,
              "no-store",
              "application/xml; charset=utf-8",
              pages.map(({ path }) => siteUrl(origin, path)),
            ],
          ],
        );
      }
      const pictures = await Promise.all(
        publicLanguages.map((language) =>
          read(languages[language].preview.path),
        ),
      );
      same(
        "the pictures for shared links: PNG, 1200 by 630",
        pictures.map(({ status, headers, bytes }) => [
          status,
          headers["content-type"],
          bytes.readUInt32BE(16),
          bytes.readUInt32BE(20),
        ]),
        pictures.map(() => [200, "image/png", 1200, 630]),
      );
      const kept = [
        "/identity/login",
        "/identity/register",
        "/identity/request-reset",
        "/identity/resend-verification",
        "/identity/reset-password",
        "/identity/verify-email",
        "/identity/mfa",
        "/identity/status",
        "/app",
        "/account",
        "/manage/asns",
        "/manage/locations",
        "/admin/users",
        "/admin/dictionary",
        "/admin/settings",
      ];
      const seen = await Promise.all(
        kept.map(async (path) => {
          const { status, body } = await read(
            path,
            path.startsWith("/identity/") ? {} : cookie(ada.token),
          );
          const { lang, metas } = headOf(body);
          // Three of them are sentences on the sign-in page and lead there.
          return [path, status === 307 ? "en" : lang, metas.robots].join(" ");
        }),
      );
      same(
        "sign-in, sign-up and the application's pages are in English and still ask to be left out",
        seen,
        kept.map((path) => `${path} en noindex, nofollow`),
      );
      same(
        "any other address is still not found",
        await Promise.all(
          ["/en", "/zh/zh", "/zh/no-such-page", "/no-such-page"].map(
            async (path) => (await read(path)).status,
          ),
        ),
        [404, 404, 404, 404],
      );
    });

    /* ---- Open: what a person gets ---- */

    await step("every link, followed", async () => {
      for (const { path, language } of pages) {
        const { frame } = words[language];
        const { page, context } = await open(path);
        // The other sites are not asked for anything: a stand-in answers, once
        // the browser has gone where the link leads.
        const away: string[] = [];
        await page.route(/^https:\/\/github\.com\//, (route) => {
          away.push(route.request().url());
          return route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<title>elsewhere</title>",
          });
        });
        // The two doors, for somebody who is not signed in: the page each
        // passes on to, and a button only that one has.
        const doors: Record<string, [lands: string, has: string]> = {
          [`${origin}/app`]: ["/identity/login", "Forgot password"],
          [`${origin}/identity/register`]: [
            "/identity/login?mode=register",
            "Back to sign in",
          ],
        };
        const count = await page.locator("a").count();
        const led: string[] = [];
        for (let i = 0; i < count; i++) {
          if (i > 0) await page.goto(origin + path);
          const link = page.locator("a").nth(i);
          const href = await page.evaluate<string>(
            `document.querySelectorAll("a")[${i}].href`,
          );
          const name = await page.evaluate<string>(
            `(document.querySelectorAll("a")[${i}].getAttribute("aria-label") ?? document.querySelectorAll("a")[${i}].innerText).trim()`,
          );
          if (href.endsWith("#main") || href.startsWith("mailto:")) {
            led.push(`${name}: ${href.replace(origin, "")}`);
            continue;
          }
          const [lands, has] = doors[href] ?? [];
          await link.click();
          await page.waitForURL(lands ? origin + lands : href);
          if (has) await page.getByRole("button", { name: has }).waitFor();
          led.push(`${name}: ${page.url().replace(origin, "")}`);
        }
        const [other] = pageVersions("home").filter(
          (version) => version.language !== language,
        );
        const brand = `${frame.label.home}: ${path}`;
        const across = `${languages[other.language].name}: ${other.path}`;
        const into = `${frame.signIn}: /identity/login`;
        const register = `${frame.register}: /identity/login?mode=register`;
        same(
          `${path}: every link leads where it says, in the same tab`,
          [led, context.pages().length, new Set(away).size],
          [
            [
              `${frame.label.skip}: ${path}#main`,
              ...[brand, across, into, register],
              ...[register, into],
              ...[register, into],
              brand,
              `${facts.owner.name}: ${facts.owner.url}`,
              `GitHub Issues: ${facts.issuesUrl}`,
              `${facts.email}: mailto:${facts.email}`,
              `${plain(frame.footer.code)}: ${facts.sourceUrl}`,
              across,
            ],
            1,
            3,
          ],
        );
        await page.goto(origin + path);
        same(
          `${path}: nothing is remembered about the visitor`,
          [
            await context.cookies(),
            await page.evaluate("localStorage.length + sessionStorage.length"),
          ],
          [[], 0],
        );
        await context.close();
      }
      const member = await open("/zh", { token: reader.token });
      await member.page
        .getByRole("link", { name: words.zh.frame.signIn, exact: true })
        .first()
        .click();
      await member.page.waitForURL(`${origin}/app`);
      check("signed in, Sign in opens the application straight away", true);
      await member.context.close();
    });

    await step("without scripts", async () => {
      for (const { id, path, language } of pages) {
        const { page, context } = await open(path, { scripts: false });
        // Read from outside: the page runs nothing. Whatever is hidden from
        // sight is not in here.
        const seen = await page.locator("body").innerText();
        const { demo } = words[language].home;
        const spoken = await page.locator("main").ariaSnapshot();
        same(
          `${path} without scripts: all there, and nothing to press but links`,
          [
            missingFrom(
              seen,
              everyWord[id](language).filter((each) => each !== ""),
            ),
            await page
              .locator("button, input, select, textarea, [role=button]")
              .count(),
            [demo.publish, demo.wait].map((each) => spoken.includes(each)),
          ],
          [null, 0, [true, true]],
        );
        await context.close();
      }
      // What does not react must not look as if it did, and nothing jumps when
      // the scripts arrive.
      const { page, context } = await open("/");
      const quiet = await page.evaluate<unknown[]>(
        `[...document.querySelectorAll('section[aria-labelledby="try"] ol li')].map((el) => {
          const s = getComputedStyle(el);
          return [s.cursor, s.backgroundColor, el.closest("ul") ? s.borderTopWidth : "0px"].join();
        }).filter((each) => each !== "auto,rgba(0, 0, 0, 0),0px")`,
      );
      same("the places are plain text: no hand, no box, no ground", quiet, []);
      await context.close();
    });

    await step("the accessibility tree", async () => {
      for (const { path, language, heading } of pages) {
        const { home, frame } = words[language];
        const { demo, steps, rows, end } = home;
        for (const width of [1280, 390]) {
          const { page, context } = await open(path, { width });
          const tree = await page.locator("body").ariaSnapshot();
          const spoken = [
            ...tree.matchAll(
              /^\s*- '?(banner|navigation|main|region|contentinfo|heading|list "[^"]+")(?: "((?:[^"\\]|\\.)*)")?(?: \[level=(\d)\])?'?:?.*$/gm,
            ),
          ].map(([, role, name, level]) =>
            squeezed([role, name?.replaceAll('\\"', '"'), level].join(" ")),
          );
          same(
            `${path} at ${width}px in a screen reader: the landmarks and headings, in the design's order`,
            spoken,
            [
              "banner",
              `navigation ${frame.label.header}`,
              "main",
              `heading ${heading} 1`,
              `region ${demo.heading}`,
              `heading ${demo.heading} 2`,
              `list "${demo.legend}"`,
              `heading 1 ${demo.step1.title} 3`,
              `heading 2 ${demo.step2.title} 3`,
              `heading 3 ${demo.step3.title} 3`,
              `region ${steps.heading}`,
              `heading ${steps.heading} 2`,
              `heading ${steps.first.title} 3`,
              `heading ${steps.last.title} 3`,
              `region ${rows.heading}`,
              `heading ${rows.heading} 2`,
              ...[
                rows.link,
                rows.publish,
                rows.back,
                rows.codes,
                rows.several,
                rows.decide,
              ].map(({ title }) => `heading ${title} 3`),
              `region ${end.heading}`,
              `heading ${end.heading} 2`,
              "contentinfo",
              `navigation ${frame.label.footer}`,
            ].map(squeezed),
          );
          // The strips, the names under them and the pointer say nothing the
          // words do not, so they are not read out; the added line's plus is.
          const drawn = await page.evaluate<string[]>(
            `[...document.querySelectorAll('main [aria-hidden="true"]')].map((el) => el.textContent.trim()).filter(Boolean)`,
          );
          const tongues = await page.evaluate<string[]>(
            `[...document.querySelectorAll("body [lang]")].map((el) => el.lang + " " + el.textContent.trim().slice(0, 12))`,
          );
          const [other] = pageVersions("home").filter(
            (version) => version.language !== language,
          );
          const { tag, name } = languages[other.language];
          same(
            `${path} at ${width}px: drawings are silent, and what is in another language says which`,
            [
              drawn.length,
              drawn.includes("›"),
              tree.includes("›"),
              tree.includes("+ geofeed:"),
              tongues,
            ],
            [
              2,
              true,
              false,
              true,
              [`${tag} ${name}`, `${shop.lang} shop.example`, `${tag} ${name}`],
            ],
          );
          await context.close();
        }
      }
    });

    await step("the keyboard alone", async () => {
      for (const { path, language } of pages)
        for (const width of [1280, 390]) {
          const { frame } = words[language];
          const { page, context } = await open(path, { width });
          const stops: string[] = [];
          await page.keyboard.press("Tab");
          stops.push(await page.evaluate<string>(focusProbe));
          await rested(page);
          const skip = await page.evaluate<Box & { front: boolean }>(`(() => {
            const at = document.activeElement, r = at.getBoundingClientRect();
            return { x: r.x, y: r.y, height: r.height, front: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === at };
          })()`);
          // Past the last stop Tab goes to nothing, back to the top or, in
          // Firefox, nowhere: never to a stop it has not made.
          await page.evaluate(
            "void (window.__stops = new Set([null, document.body, document.activeElement]))",
          );
          while (stops.length < 40) {
            await page.keyboard.press("Tab");
            const moved = await page.evaluate<boolean>(`(() => {
              const before = window.__stops.size;
              return window.__stops.add(document.activeElement).size > before;
            })()`);
            if (!moved) break;
            stops.push(await page.evaluate<string>(focusProbe));
          }
          const [other] = pageVersions("home").filter(
            (version) => version.language !== language,
          );
          const brand = `${frame.label.home} → ${siteUrl(origin, path)}`;
          const across = `${languages[other.language].name} → ${siteUrl(origin, other.path)}`;
          const register = `${frame.register} → ${origin}/identity/register`;
          const into = `${frame.signIn} → ${origin}/app`;
          same(
            `${path} at ${width}px by Tab: the way past the header first, in sight at the top left, then every link in the order it is read`,
            [
              stops,
              near(skip.x, width < 768 ? 20 : 48),
              skip.y > 0,
              skip.front,
            ],
            [
              [
                `${frame.label.skip} → #main`,
                ...[brand, across, into],
                ...(width < 768 ? [] : [register]),
                ...[register, into],
                ...[register, into],
                brand,
                `${facts.owner.name} → ${facts.owner.url}`,
                `GitHub Issues → ${facts.issuesUrl}`,
                `${facts.email} → mailto:${facts.email}`,
                `${plain(frame.footer.code)} → ${facts.sourceUrl}`,
                across,
              ],
              true,
              true,
              true,
            ],
          );
          await page.goto(origin + path);
          await page.keyboard.press("Tab");
          await page.keyboard.press("Enter");
          const landed = await page.evaluate<string>(focusProbe);
          await page.keyboard.press("Tab");
          same(
            `${path} at ${width}px: Enter on it goes past the header`,
            [landed, await page.evaluate<string>(focusProbe)],
            ["#main", register],
          );
          await context.close();
        }
    });

    /* ---- Widths, themes and languages ---- */

    const paper: Record<string, string> = {};
    for (const { path, language } of pages)
      for (const width of [1280, 1024, 900, 768, 390, 320])
        for (const dark of [false, true])
          await step(
            `${path} at ${width}px ${dark ? "dark" : "light"}`,
            async () => {
              const { page, context } = await open(path, { width, dark });
              const m = await page.evaluate<Measures>(measureProbe);
              const { words: written, blocks } =
                await page.evaluate<Record<"words" | "blocks", Painted[]>>(
                  paintProbe,
                );
              assert.equal(await page.evaluate<number>(otherFonts), 1);
              const other = await page.evaluate<Measures>(measureProbe);
              const faint = tooFaint([...written, ...blocks]);
              const pc = width >= 1024;
              const phone = width < 768;
              const margin = phone ? 20 : 48;
              const content = Math.min(width - 2 * margin, 1080);
              const left = (width - content) / 2;
              const english = language === "en";
              const wrong = Object.entries({
                "no sideways scroll, nothing past the edge":
                  m.sideways === 0 && m.beyond === 0,
                "the page's margins":
                  near(m.h1.x, left, 3) &&
                  near(m.tip.x, left) &&
                  near(m.more.x, left) &&
                  near(m.footer[0].x, left),
                "the heading's size, in two lines":
                  near(
                    m.h1.size,
                    english
                      ? phone
                        ? 40
                        : pc
                          ? Math.min(53, ((content - 64) * 5.22) / 100)
                          : 53
                      : phone
                        ? Math.min(44, (width * 11.55) / 100)
                        : 60,
                    0.1,
                  ) &&
                  (pc || (phone && !english)
                    ? m.h1.lines === 2
                    : m.h1.lines <= (phone ? 5 : 2)),
                "a Chinese heading breaks after its comma and nowhere else":
                  m.phrases.length === (english ? 0 : 4) &&
                  m.phrases.every((each) => each === 1),
                "the opening: two columns, or one below the other": pc
                  ? near(m.h1.width / m.lead.width, 1.28, 0.02) &&
                    m.lead.x > m.h1.right &&
                    near(m.doors.x, left) &&
                    near(m.note.x, m.lead.x)
                  : m.lead.y >= m.h1.bottom &&
                    m.doors.y >= m.lead.bottom &&
                    m.note.y >= m.doors.bottom,
                "the main button's height": m.button === (phone ? 48 : 44),
                "28 blocks past both edges, 58 or 46px high":
                  m.strip.blocks === 28 &&
                  m.strip.height === (phone ? 46 : 58) &&
                  m.strip.first < 0 &&
                  m.strip.last > width &&
                  m.band.x === 0 &&
                  m.band.width === width,
                "the names under the strip are whole or not there":
                  m.cities.length === 3 && !m.cities.includes("cut"),
                "the line from the block that moves ends on the first step":
                  near(m.line.bottom, m.stepsTop, 2) &&
                  m.line.x > m.steps[0].x &&
                  m.line.x < m.steps[0].right,
                "the steps: side by side, or stacked": pc
                  ? m.steps.every((each) => near(each.y, m.steps[0].y)) &&
                    near(m.steps[1].width / m.steps[0].width, 1.26, 0.02)
                  : m.steps.every(
                      (each, i) =>
                        i === 0 || near(each.y, m.steps[i - 1].bottom),
                    ),
                "what is under each step's sentence begins level":
                  !pc || m.level.every((each) => near(each, m.level[0], 0.1)),
                "the sentences fit where the buttons will be": m.roomy,
                "in rows exactly as high as the main button": m.rows.every(
                  (each) => each === m.button,
                ),
                "with other fonts too, and nothing past the edge or cut":
                  other.sideways === 0 &&
                  other.beyond === 0 &&
                  !other.cities.includes("cut") &&
                  other.roomy &&
                  (!pc ||
                    (other.h1.lines === 2 &&
                      other.level.every((each) =>
                        near(each, other.level[0], 0.1),
                      ))),
                "the four places: a column, a row, or two by two":
                  new Set(m.places.map((each) => Math.round(each.x))).size ===
                    (pc ? 1 : phone ? 2 : 4) &&
                  m.places.every((each) => each.height === (pc ? 48 : 60)),
                "the two sheets: side by side and level at the foot, or stacked":
                  m.cards.length === 2 &&
                  (phone
                    ? m.cards[1].y > m.cards[0].bottom
                    : near(m.cards[0].bottom, m.cards[1].bottom) &&
                      m.cards[1].x > m.cards[0].right),
                "the distance to the next section": near(
                  m.more.y - m.tip.bottom,
                  phone ? 58 : 92,
                ),
                "the strip the page ends on, every block empty":
                  m.closing.blocks === 28 &&
                  m.closing.filled === 0 &&
                  m.closing.first < 0 &&
                  m.closing.last > width &&
                  m.end.size === (phone ? 38 : 54),
                "the footer: three columns, two, or one": pc
                  ? m.footer[1].x > m.footer[0].right &&
                    m.footer[2].x > m.footer[1].right
                  : phone
                    ? m.footer[2].y >= m.footer[1].bottom
                    : m.footer[1].y >= m.footer[0].bottom &&
                      m.footer[2].x > m.footer[1].right,
                "44px to press on a phone, and no two links share a place":
                  !phone || (m.small.length === 0 && m.crowded.length === 0),
                "the device's theme": m.dark === dark,
                "every word 4.5:1 on its ground, every block's edge 3:1":
                  written.length > 80 &&
                  blocks.length > 50 &&
                  faint.length === 0,
              })
                .filter(([, ok]) => !ok)
                .map(([name]) => name);
              paper[String(dark)] ??= m.paper;
              check(
                `${path} at ${width}px ${dark ? "dark" : "light"}: as the design has it`,
                wrong.length === 0 && m.paper === paper[String(dark)],
                wrong.length ? { wrong, faint, m, other } : "",
              );
              await context.close();
            },
          );
    await step("very wide windows", async () => {
      const seen = [];
      for (const { path } of pages)
        for (const width of [1920, 2560, 3840]) {
          const { page, context } = await open(path, { width });
          const m = await page.evaluate<Measures>(measureProbe);
          seen.push(
            m.sideways === 0 &&
              near(m.more.x, (width - 1080) / 2) &&
              m.strip.first < 0 &&
              m.strip.last > width &&
              m.line.x > m.steps[0].x &&
              m.line.x < m.steps[0].right &&
              near(m.line.bottom, m.stepsTop, 2),
          );
          await context.close();
        }
      same(
        "up to 3840px the strip still goes past both edges, and its line still leads to the first step",
        seen,
        seen.map(() => true),
      );
    });

    await step("the theme from the first frame", async () => {
      const remember = (choice: string) =>
        `try { localStorage.setItem("ledger:theme", "${choice}"); } catch {}`;
      const looks = async (paths: string[]) => {
        const seen: Record<string, string[]> = {};
        for (const path of paths)
          for (const [label, dark, before] of [
            ["the device is dark", true, ""],
            ["Dark was chosen here", false, remember("dark")],
            ["Light was chosen here", true, remember("light")],
          ] as const) {
            const { page, context } = await open(path, {
              dark,
              before: before + framesTrace,
            });
            await until(() =>
              page.evaluate<boolean>("window.__frames.length >= 30"),
            );
            const frames = await page.evaluate<string[]>("window.__frames");
            const wanted = paper[String(label !== "Light was chosen here")];
            (seen[label] ??= []).push(
              frames.length === 30 && frames.every((each) => each === wanted)
                ? path
                : `${path}: ${[...new Set(frames)].join(" then ")}`,
            );
            await context.close();
          }
        return seen;
      };
      const all = (paths: string[]) => ({
        "the device is dark": paths,
        "Dark was chosen here": paths,
        "Light was chosen here": paths,
      });
      const there = ["/", "/zh", "/no-such-page"];
      same(
        "the first frame already has the device's theme, or the one chosen in this browser",
        await looks(there),
        all(there),
      );
      await put(false);
      same(
        "and so has /zh while it is closed, which the browser draws by itself",
        await looks(["/zh"]),
        all(["/zh"]),
      );
      await put(true);
    });

    /* ---- Beside the application ---- */

    await step("signing in without a new document", async () => {
      const { page, context } = await open("/");
      const answer = await page.request.post(`${origin}/api/identity/login`, {
        headers: { Origin: origin },
        data: { email: reader.email, password },
      });
      assert.equal(answer.status(), 200);
      await page.goto(`${origin}/identity/mfa`);
      await page
        .getByRole("button", { name: "Set up an authenticator app" })
        .click();
      const key = new URL(
        await page
          .getByLabel("Authenticator setup", { exact: true })
          .inputValue(),
      ).searchParams.get("secret");
      assert.ok(key);
      // Codes count 30-second steps and each works once: the two used here are
      // the last step's and this one's, with room to spare before the next.
      const left = 30_000 - (Date.now() % 30_000);
      if (left < 15_000) await settle(left + 200);
      const code = (offset: number) =>
        generate({
          secret: key,
          epoch: Math.floor(Date.now() / 30000) * 30 + offset * 30,
          algorithm: "sha1",
          digits: 6,
          period: 30,
        });
      await page
        .getByLabel("I saved my recovery codes", { exact: true })
        .check();
      await page
        .getByLabel("Six-digit authenticator code", { exact: true })
        .fill(await code(-1));
      await page.waitForURL(`${origin}/app`);

      await context.clearCookies();
      await page.goto(`${origin}/`);
      await page
        .getByRole("link", { name: words.en.frame.signIn, exact: true })
        .first()
        .click();
      await page.waitForURL(`${origin}/identity/login`);
      await until(() =>
        page.evaluate<boolean>(
          `Object.keys(document.querySelector("#login-email")).some((key) => key.startsWith("__reactProps"))`,
        ),
      );
      await page.evaluate("void (window.__document = true)");
      await page.locator("#login-email").fill(reader.email);
      await page.locator("#login-password").fill(password);
      await page.keyboard.press("Enter");
      await page.locator("#login-mfa-code").waitFor();
      await page.locator("#login-mfa-code").fill(await code(0));
      await page.waitForURL(`${origin}/app`);
      const kept = [await page.evaluate("window.__document === true")];
      await page
        .getByRole("link", { name: "My ASNs", exact: true })
        .first()
        .click();
      await page.waitForURL(`${origin}/manage/asns`);
      kept.push(await page.evaluate("window.__document === true"));
      same(
        "from the landing page to sign-in, and on into the application without loading a new page",
        kept,
        [true, true],
      );
      await context.close();
    });

    /* ---- Started again, and under another address ---- */

    await step("a restart, and another origin", async () => {
      const bodies = async () =>
        (await Promise.all(pages.map(({ path }) => read(path)))).map(
          ({ body }) => body,
        );
      const before = await bodies();
      await stop();
      await start();
      same(
        "after a restart the switch stands where it stood",
        [(await bodies()).join() === before.join(), (await stored()).enabled],
        [true, [true]],
      );
      await stop();
      const moved = "https://geofeed.example";
      await start({
        IDENTITY_ORIGIN: moved,
        IDENTITY_PASSKEY_RP_ID: "geofeed.example",
      });
      const seen = (await bodies()).map(
        (body, i) =>
          body === before[i].replaceAll(origin, moved) &&
          !body.includes(origin),
      );
      const [robots, sitemap] = [
        await read("/robots.txt"),
        await read("/sitemap.xml"),
      ];
      same(
        "the same build under another origin writes that one in every URL, and changes nothing else",
        [
          seen,
          robots.body.match(/https:\/\/\S+/g),
          sitemap.body.match(/(?<=<loc>)[^<]+/g),
        ],
        [
          pages.map(() => true),
          [`${moved}/sitemap.xml`],
          pages.map(({ path }) => siteUrl(moved, path)),
        ],
      );
    });

    same(
      "the site logged its faults by their class, and nothing else",
      [...new Set(logLines())].sort(),
      ["[public pages settings] request failed (42P01)", unreadableLine],
    );
    same(
      "no page asked another site for anything, but for the links followed above",
      [...elsewhere].sort(),
      [facts.issuesUrl, facts.owner.url, facts.sourceUrl].sort(),
    );
    check("no page or console errors", errors.length === 0, errors);
  } finally {
    await browser?.close();
    await stop();
    front?.closeAllConnections();
    front?.close();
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
