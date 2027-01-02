// Run after `npm run build` (with `.next/static` and `public/` copied into
// `.next/standalone/`, as the deploy does), with PG_TEST_DATABASE_URL naming a
// geofeed_test_* database whose role may create databases, PLAYWRIGHT_MODULE
// pointing at Playwright, and SHARED_BROWSER one of chromium (default, with
// CHROMIUM_EXECUTABLE), firefox or webkit:
//   SHARED_BROWSER=webkit npx tsx tests/browser/public-pages.ts
// ONLY=<regex> takes some of the steps, by their names, on pages that are open.
// With WALK_SOFT=1 a failed check prints NOT OK and the walk goes on, then
// exits non-zero at the end. Every wait is bounded.
// DESIGN.md · 公开页, Settings page · Public pages and the last line of the
// register page (epic 11, tickets 1 to 4), on the production server behind HTTPS.
// The switch is one row for the whole site, so the walk makes a database of its
// own and drops it. Every sentence it looks for is read from `src/content/`, so
// new wording needs no change here.
// Never touched: the front door leads to sign-in, or into the application, as it
// always did, and nothing else is there. The switch: On at once, the sentence
// under it when the server has said so, a click or a key in between ignored with
// the focus kept, one audit row each time, and the very next visitor sees it;
// what a fault, a lost answer, an ended session and an admin no more leave
// behind. A switch that cannot be read: closed for visitors, never called Off in
// Settings, Email untouched, and the other way round. What a search engine gets:
// the first HTML of every listed page, whole, under any Host and whoever asks,
// with its own head, on the front door alone the note that names the site
// (backlog ticket 24), robots.txt, the sitemap and the pictures. What a person
// gets: every link by its name and address, and each place on the site followed
// from each page, in the same tab; the same page without scripts and nothing that
// looks as if it could be pressed; the way through it by Tab and in a screen
// reader; the design's measures from 320 to 3840px, light and dark, in every
// language; the right theme from the first frame. The demonstration: it
// takes over without moving anything when the scripts arrive; each state of each
// place as `demo-state.ts` has it, nothing asked for and nothing kept; where the
// focus goes and what is read out; a held key, a double click, a click at the
// wrong time, a visitor who has gone on reading, a page the browser translates;
// its two waits, and no week to wait for where motion is reduced; and at every
// width, with wider letters too, nothing around it that moves and nothing in it
// that is cut or too small to press. The guides: their measures at the same
// widths, a contents list that marks the section being read down to the last one,
// goes where it is pressed and stays there until the reader goes on, comes back
// with Back, and folds up where there is no margin for it; without scripts and
// with less motion, too. The privacy notice and the terms are read and measured
// the same way: every public page has no missing-fact marks or placeholder text,
// the notice in Malay is offered under the date alone, and has the only header
// that takes two rows on a phone. The register page: one more line while the pages are open, on that page
// and no other, with two links that open beside what has been typed and never
// share a place under a finger. Signing in moves into the application without a
// new document. A restart keeps the switch, and another configured origin is in every
// URL. No page or console error, nothing asked of another site, nothing stored in
// the browser.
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
import { RegisterNote } from "../../src/components/identity/register-note";
import {
  nothingChosen,
  scene,
  type DemoState,
} from "../../src/components/public/demo-state";
import { factIn } from "../../src/components/public/fact";
import {
  announcedBlocks,
  demoNetwork,
  legend,
  places,
  publicFile,
  registryEntry,
  shopAddress,
  shopBefore,
} from "../../src/content/demo";
import {
  frame as englishFrame,
  guideFrame as englishGuideFrame,
} from "../../src/content/frame.en";
import { frame as malayFrame } from "../../src/content/frame.ms";
import {
  frame as chineseFrame,
  guideFrame as chineseGuideFrame,
} from "../../src/content/frame.zh";
import { guides as englishGuides } from "../../src/content/guides.en";
import { guides as chineseGuides } from "../../src/content/guides.zh";
import { home as englishHome } from "../../src/content/home.en";
import { home as chineseHome } from "../../src/content/home.zh";
import { privacy as englishPrivacy } from "../../src/content/privacy.en";
import { privacy as malayPrivacy } from "../../src/content/privacy.ms";
import { privacy as chinesePrivacy } from "../../src/content/privacy.zh";
import {
  guideIds,
  languages,
  legalIds,
  otherVersions,
  pageUrl,
  pageVersion,
  pageVersions,
  publicLanguages,
  publicPages,
  siteName,
  siteUrl,
  type GuideId,
  type LanguageOf,
  type LegalId,
  type PublicLanguage,
  type PublicPageId,
} from "../../src/content/public-pages";
import { siteFacts } from "../../src/content/site-facts";
import { terms as englishTerms } from "../../src/content/terms.en";
import { terms as chineseTerms } from "../../src/content/terms.zh";
import type {
  FrameWords,
  GuideFrameWords,
  GuideWords,
  HomeWords,
  LegalWords,
} from "../../src/content/words";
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
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const step = async (label: string, body: () => Promise<void>) => {
  if (only && !only.test(label)) return;
  try {
    await body();
  } catch (error) {
    if (!soft) throw error;
    const message = error instanceof Error ? error.message : String(error);
    check(`${label}: the step ran to the end`, false, message.split("\n")[0]);
  }
};
/** Several things at a time, each with a page of its own. */
const sideBySide = async (jobs: (() => Promise<void>)[], hands = 6) => {
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: hands }, async () => {
      for (let job; (job = queue.shift());) await job();
    }),
  );
};
const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
// Polls `probe` until it holds or `ms` run out; never throws.
const until = async (probe: () => Promise<boolean>, ms = 10_000) => {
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
  click(options?: object): Promise<void>;
  dblclick(): Promise<void>;
  focus(): Promise<void>;
  check(): Promise<void>;
  fill(value: string): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  allInnerTexts(): Promise<string[]>;
  boundingBox(): Promise<{ x: number; y: number; height: number } | null>;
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
  setDefaultNavigationTimeout(timeout: number): void;
  close(): Promise<void>;
};
type Page = {
  goto(url: string, options?: object): Promise<{ status(): number } | null>;
  reload(): Promise<unknown>;
  goBack(): Promise<unknown>;
  goForward(): Promise<unknown>;
  url(): string;
  context(): Context;
  getByRole(role: string, options?: object): Locator;
  getByLabel(label: string, options?: object): Locator;
  locator(selector: string): Locator;
  keyboard: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  mouse: {
    click(x: number, y: number): Promise<void>;
    down(options?: object): Promise<void>;
    up(options?: object): Promise<void>;
    move(x: number, y: number): Promise<void>;
    wheel(x: number, y: number): Promise<void>;
  };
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
  close(): Promise<void>;
};
type Browser = {
  newContext(options: object): Promise<Context>;
  version(): string;
  close(): Promise<void>;
};

/* ---- The words, from `src/content/` ---- */

// All of them, in each language the list has a page in: a page or a language added
// there does not compile until its words are here.
const frames: Record<PublicLanguage, FrameWords> = {
  en: englishFrame,
  zh: chineseFrame,
  ms: malayFrame,
};
/** The languages that have the landing page and the guides. */
type Shared = LanguageOf<"home" | GuideId>;
const words: Record<
  Shared,
  {
    home: HomeWords;
    guideFrame: GuideFrameWords;
    guides: Record<GuideId, GuideWords>;
  }
> = {
  en: {
    home: englishHome,
    guideFrame: englishGuideFrame,
    guides: englishGuides,
  },
  zh: {
    home: chineseHome,
    guideFrame: chineseGuideFrame,
    guides: chineseGuides,
  },
};
const wordsIn = (language: PublicLanguage) => words[language as Shared];
const legal: { [Id in LegalId]: Record<LanguageOf<Id>, LegalWords> } = {
  privacy: { en: englishPrivacy, zh: chinesePrivacy, ms: malayPrivacy },
  terms: { en: englishTerms, zh: chineseTerms },
};
const facts = siteFacts();
// Every page of the list in each of its languages, and the addresses that are
// not found while the pages are closed: all but the front door, which leads on.
const pages = publicPages.flatMap(({ id }) =>
  pageVersions(id).map((version) => ({ id, ...version })),
);
const hidden = pages.map(({ path }) => path).filter((path) => path !== "/");
const landings = pages.filter(({ id }) => id === "home");
/** Something to read from top to bottom: a guide, the notice or the terms. */
type ArticleId = GuideId | LegalId;
const articles = pages.flatMap(({ id, ...page }) =>
  id === "home" ? [] : [{ id, ...page }],
);
const isGuide = (id: PublicPageId): id is GuideId =>
  guideIds.some((guide) => guide === id);
const guides = articles.filter(({ id }) => isGuide(id));
/** What some of a page's other versions are called, wherever they are offered. */
const namesOf = (versions: { language: PublicLanguage }[]) =>
  versions.map(({ language }) => languages[language].name);

/** An article's own words, with its links as the page gets them. */
const articleOf = (
  id: ArticleId,
  language: PublicLanguage,
): {
  lead: string;
  date: ReactNode;
  sections: { id: string; heading: string; body: ReactNode }[];
} => {
  if (!isGuide(id)) {
    const inEach: Partial<Record<PublicLanguage, LegalWords>> = legal[id];
    const article = inEach[language]?.({
      Fact: factIn(facts, language),
      privacy: pageUrl(origin, "privacy", language),
    });
    assert.ok(article, `${id} has no words in ${language}`);
    return { ...article, sections: [...article.sections] };
  }
  const { guides, guideFrame } = wordsIn(language);
  const { sources, sections, ...article } = guides[id].article({
    guide: (to, section) => pageUrl(origin, to, language, section),
    register: {
      label: frames[language].register,
      href: `${origin}/identity/register`,
    },
  });
  const body = sources.map(({ name, covers, href }) =>
    createElement("a", { key: href, href }, `${name} ${covers}`),
  );
  return {
    ...article,
    sections: [
      ...sections,
      { id: "sources", heading: guideFrame.sources, body },
    ],
  };
};
/** Its way back, and what its contents are called. */
const aroundOf = (
  id: ArticleId,
  language: PublicLanguage,
): { back: Stop; contents: string } => {
  const { home, onThisPage } = frames[language].legal;
  if (!isGuide(id))
    return {
      back: [home, pageUrl(origin, "home", language)],
      contents: onThisPage,
    };
  const { allGuides, inThisGuide } = wordsIn(language).guideFrame;
  return {
    back: [allGuides, pageUrl(origin, "home", language, "guides")],
    contents: inThisGuide,
  };
};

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

/**
 * Who is looking: a crawler reads every word there is, a reader only what is on
 * the page at this width. Below 1024px an article's contents are folded up under
 * the date, and below 768px the header has two of its links less.
 */
type Reader = "crawler" | "wide" | "tablet" | "phone";
const readerAt = (width: number): Reader =>
  width < 768 ? "phone" : width < 1024 ? "tablet" : "wide";

const headerWords = (
  id: PublicPageId,
  language: PublicLanguage,
  reader: Reader,
) => {
  const { label, guides, signIn, register } = frames[language];
  const roomy = reader !== "phone";
  return [
    ...[label.skip, "geofeed/maintain"],
    ...(roomy ? [guides] : []),
    ...namesOf(otherVersions(id, language).around),
    ...[signIn, ...(roomy ? [register] : [])],
  ];
};
const footerWords = (id: PublicPageId, language: PublicLanguage) => {
  const { who, issues, mail, legal, code } = frames[language].footer;
  return [
    ...["geofeed/maintain", who, issues, mail],
    ...legalIds.map((id) => legal[id]),
    ...[code, ...namesOf(otherVersions(id, language).around)],
  ];
};
const listWords = (language: PublicLanguage, except?: GuideId) =>
  guideIds
    .filter((id) => id !== except)
    .flatMap((id) => [
      pageVersion(id, language).heading,
      wordsIn(language).guides[id].summary,
    ]);

/** All that the landing page says, from top to bottom, in the design's order. */
const landingWords = (language: PublicLanguage, reader: Reader) => {
  const { home } = wordsIn(language);
  const frame = frames[language];
  const { hero, demo, steps, rows, end } = home;
  const doors = [frame.register, frame.signIn];
  return [
    ...headerWords("home", language, reader),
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
    ...[demo.step3.title, demo.step3.idle, shopAddress, shopBefore.greeting],
    ...[shopBefore.item, shopBefore.price, shopBefore.delivery],
    ...[demo.wait, demo.tip],
    ...[steps.heading, steps.first.when, steps.first.title, steps.first.text],
    ...[demoNetwork, steps.first.count, ...announcedBlocks, steps.first.rest],
    ...[steps.last.when, steps.last.title, steps.last.text, steps.last.how],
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
    ...[rows.decide.wait, frame.guides, ...listWords(language)],
    ...[end.heading, ...doors, end.need],
    ...footerWords("home", language),
  ];
};
/**
 * The same for an article: what it comes to, since when that holds, the languages
 * only this page has, its sections, and after a guide the others.
 */
const articleWords = (
  id: ArticleId,
  language: PublicLanguage,
  reader: Reader,
) => {
  const { back, contents } = aroundOf(id, language);
  const { lead, date, sections } = articleOf(id, language);
  const entries = sections.map(({ heading }) => heading);
  return [
    ...headerWords(id, language, reader),
    ...(/crawler|wide/.test(reader) ? [back[0], ...entries] : []),
    ...(reader === "wide" ? [] : [back[0]]),
    ...[pageVersion(id, language).heading, lead, date],
    ...namesOf(otherVersions(id, language).underDate),
    ...(reader === "wide" ? [] : [contents]),
    ...(reader === "crawler" ? entries : []),
    ...sections.flatMap(({ heading, body }) => [heading, body]),
    ...(isGuide(id)
      ? [wordsIn(language).guideFrame.keepReading, ...listWords(language, id)]
      : []),
    ...footerWords(id, language),
  ];
};
/** All that a page says. */
const everyWord = (
  id: PublicPageId,
  language: PublicLanguage,
  reader: Reader = "crawler",
): string[] =>
  (id === "home"
    ? landingWords(language, reader)
    : articleWords(id, language, reader)
  ).map(plain);

/** What Tab comes to: what it is called, and where it leads, or what it is. */
type Stop = [name: string, leads: string];
/** The links in a piece of HTML, and in what a page says. */
const linksOf = (html: string) =>
  [...html.matchAll(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
    ([, href, inside]): Stop => [textOf(inside).trim(), decoded(href)],
  );
const linksIn = (words: ReactNode) =>
  linksOf(renderToStaticMarkup(createElement(Fragment, null, words)));
/** Everything a page of this width has to press, in the order it is read. */
const stopsOn = (id: PublicPageId, language: PublicLanguage, width: number) => {
  const frame = frames[language];
  const reader = readerAt(width);
  const to = (page: PublicPageId, section?: string) =>
    pageUrl(origin, page, language, section);
  const register: Stop = [frame.register, `${origin}/identity/register`];
  const signIn: Stop = [frame.signIn, `${origin}/app`];
  const brand: Stop = [frame.label.home, to("home")];
  const { around, underDate } = otherVersions(id, language);
  const inWords = (versions: typeof around) =>
    versions.map((other): Stop => [
      languages[other.language].name,
      siteUrl(origin, other.path),
    ]);
  const listed = (except?: GuideId) =>
    guideIds
      .filter((guide) => guide !== except)
      .map((guide): Stop => [
        `${pageVersion(guide, language).heading} ${wordsIn(language).guides[guide].summary}`,
        to(guide),
      ]);
  const ofTheLandingPage = (): Stop[] => {
    const { demo, steps, rows } = wordsIn(language).home;
    return [
      ...[register, signIn],
      ...placeNames(demo).map((name): Stop => [name, "BUTTON"]),
      [steps.last.how, to("register-geofeed")],
      [rows.decide.wait, to("ip-wrong-country", "wait")],
      ...listed(),
      ...[register, signIn],
    ];
  };
  const ofAnArticle = (id: ArticleId): Stop[] => {
    const { back, contents } = aroundOf(id, language);
    const { sections } = articleOf(id, language);
    const beside = reader === "wide";
    return [
      back,
      ...(beside
        ? sections.map(({ id, heading }): Stop => [heading, `#${id}`])
        : []),
      ...inWords(underDate),
      ...(beside ? [] : [[contents, "SUMMARY"] satisfies Stop]),
      ...sections.flatMap(({ body }) => linksIn(body)),
      ...(isGuide(id) ? listed(id) : []),
    ];
  };
  return {
    header: [
      [frame.label.skip, "#main"],
      brand,
      ...(reader === "phone"
        ? []
        : [[frame.guides, to("home", "guides")] satisfies Stop]),
      ...inWords(around),
      signIn,
      ...(reader === "phone" ? [] : [register]),
    ] as Stop[],
    main: id === "home" ? ofTheLandingPage() : ofAnArticle(id),
    footer: [
      brand,
      [facts.owner.name, facts.owner.url],
      ["GitHub Issues", facts.issuesUrl],
      [facts.email, `mailto:${facts.email}`],
      ...legalIds.map((id): Stop => [frame.footer.legal[id], to(id)]),
      [plain(frame.footer.code), facts.sourceUrl],
      ...inWords(around),
    ] as Stop[],
  };
};
/** Where /identity/register leads, and the line that stands there. */
const registerPath = "/identity/login?mode=register";
const noteWanted = (from: string) => {
  const note = createElement(RegisterNote, {
    terms: pageUrl(from, "terms", "en"),
    privacy: pageUrl(from, "privacy", "en"),
  });
  // With what is only heard: the links open in a new tab.
  return { says: plain(note), links: linksIn(note) };
};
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
    // Notes in schema.org's words, which stand in the page and not in its head.
    jsonLd: [
      ...html.matchAll(
        /<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi,
      ),
    ].map(([, json]) => JSON.parse(json) as unknown),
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
    // The front door alone tells a search engine what the site is called.
    jsonLd:
      path === "/"
        ? [
            {
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "Geofeed Maintain",
              url: from,
            },
          ]
        : [],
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

// Nothing on the page is moving or fading any more, but for a spinner. WebKit
// lists one that is over until the frame that takes it off the page, and until
// then the page still looks as it did a moment before the end.
const restProbe = `!document.getAnimations().some((animation) => {
  const { endTime, fill } = animation.effect.getComputedTiming();
  const over = animation.playState === "finished" && !/forwards|both/.test(fill);
  return endTime !== Infinity && (over || animation.playState === "running");
})`;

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
  return (at.getAttribute("aria-label") || at.innerText).replace(/\\s+/g, " ").trim() + " → " + (at.getAttribute("href") ?? at.tagName);
})()`;

const missingPlaceholders = [
  ...new Set(Object.values(frames).map(({ legal }) => legal.missing)),
];

/*
 * What the probes below measure with, in pixels from the page's top left corner.
 * `fingers` finds what is hard to press: what a finger hits on less than 44px,
 * and pairs that share a place.
 */
const measuring = `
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
  // Not so what is folded up: in Chrome it has a place all the same.
  const inUse = (el) => el.checkVisibility();
  const fingers = (which = "a, summary, button:not([data-disabled])") => {
    const links = all(which).filter(inUse);
    // A finger hits the link itself, up to the top and bottom of each line of it,
    // give or take what the browser rounds; the way past the header is out of
    // sight until it has the focus.
    const reached = (a) => {
      a.scrollIntoView({ block: "center", behavior: "instant" });
      return [...a.getClientRects()].every((r) => r.bottom < 0 || [0.1, 0.5, 0.9].every((part) =>
        [r.y + 2, r.bottom - 2].every((y) => a.contains(document.elementFromPoint(r.x + r.width * part, y)))));
    };
    const small = links.filter((a) => box(a).height < 43.9 || !reached(a));
    scrollTo(0, 0);
    const shared = (a, b) => {
      const [p, q] = [box(a), box(b)];
      return Math.min(p.right, q.right) - Math.max(p.x, q.x) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.y, q.y) > 1;
    };
    return {
      small: small.map((a) => a.innerText.trim() + " " + box(a).height),
      crowded: links.flatMap((a, i) => links.slice(i + 1).filter((b) => shared(a, b)).map((b) => a.innerText.trim() + " and " + b.innerText.trim())),
    };
  };
  const header = () => {
    const [name, nav] = document.querySelector("header").children;
    const links = all("a", nav).filter(inUse);
    const words = document.createRange();
    words.selectNodeContents(links[0]);
    return { name: box(name), links: box(nav), words: words.getBoundingClientRect().x, lines: links.map(linesOf) };
  };
  const missingPlaceholders = ${JSON.stringify(missingPlaceholders)};
  const ground = () => {
    const bodyText = document.body.innerText.toLowerCase();
    return {
      header: header(),
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      beyond: all("body *").filter((el) => inUse(el) && !el.closest('[aria-hidden="true"]') && box(el).right > innerWidth + 0.5 && !el.closest(".overflow-x-auto")).length,
      dark: document.documentElement.classList.contains("dark"),
      paper: getComputedStyle(document.body).backgroundColor,
      footer: [...document.querySelector("footer > div").children].map(box),
      missingMarks: all("[data-missing-fact]").map((el) => el.getAttribute("data-missing-fact") + ":" + el.textContent.trim()),
      placeholders: missingPlaceholders.filter((word) => bodyText.includes(word.toLowerCase())),
    };
  };
`;
/** What they say of every page. */
type Ground = {
  /** The site's name, the links, where the words of the first begin. */
  header: { name: Box; links: Box; words: number; lines: number[] };
  sideways: number;
  beyond: number;
  dark: boolean;
  paper: string;
  footer: Box[];
  missingMarks: string[];
  placeholders: string[];
  small: string[];
  crowded: string[];
};

/*
 * The landing page's measures. The line that leads from the block that moves is
 * the block's ::after.
 */
const measureProbe = `(() => {
  ${measuring}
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
  return {
    ...ground(),
    ...fingers(),
    h1: { ...box(h1), lines: linesOf(h1), size: size(h1) },
    phrases: all("h1 > .inline-block, h2 > .inline-block").map(linesOf),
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
    guides: all("li", document.getElementById("guides").closest("section")).map(box),
    end: { ...box(start), lines: linesOf(start), size: size(start) },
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
type Measures = Ground & {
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
  guides: Box[];
  end: Lines;
};

/*
 * An article's measures: the way back, the title, the opening, the date, the
 * contents in the margin or folded up, the headings, each pair of a table, and
 * what does not fit where it is.
 */
const articleProbe = `(() => {
  ${measuring}
  const main = document.querySelector("main");
  const article = main.querySelector("article");
  const h1 = article.querySelector("h1");
  const [lead, date, folded] = all(":scope > :is(p, nav)", article).slice(-3);
  const column = article.previousElementSibling;
  const type = (el) => ({ ...box(el), lines: linesOf(el), size: size(el) });
  const headings = all("section > h2", article);
  // A line of a Chinese heading that ends inside a word, not after a space or a
  // mark: "怎么登记你 / 的 geofeed".
  const torn = [h1, ...headings].filter((el) => {
    const text = el.firstChild;
    const top = (i) => {
      const range = document.createRange();
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      return range.getBoundingClientRect().y;
    };
    return [...text.data].some((letter, i) => i > 0 && top(i) > top(i - 1) + 8 && /\\p{L}/u.test(text.data[i - 1]) && /\\p{L}/u.test(letter));
  });
  // The lines of a file or a record are never wider than the sheet they are on.
  const cut = all("section > div > ul > li", article).filter((el) => [el, ...all("span", el)].some((each) => each.scrollWidth > each.clientWidth + 1 && getComputedStyle(each).display !== "inline") ||
    all("span", el).some((each) => box(each).right > box(el).right));
  // Nor does the last sign of one go down to a row of its own.
  const alone = all("section > div > ul > li > span:last-child", article).filter((el) => {
    const rows = {};
    for (const part of all("span", el)) {
      const y = Math.round(box(part).y);
      rows[y] = (rows[y] ?? "") + part.textContent.trim();
    }
    return Object.values(rows).some((row) => row.length < 2);
  });
  const signUp = article.querySelector('a[href$="/identity/register"]');
  return {
    ...ground(),
    ...fingers(),
    back: box(all("a", main).find(inUse)),
    column: inUse(column) ? box(column) : null,
    article: box(article),
    h1: type(h1), lead: type(lead), date: type(date),
    folded: inUse(folded) ? box(folded.querySelector("summary")) : null,
    headings: headings.map(type),
    text: size(article.querySelector("section > p")),
    rows: all("nav ol a", main).filter(inUse).map(box),
    // From the end of what is before a heading to the heading.
    gaps: headings.slice(1).map((el) => box(el).y - box(el.parentElement.previousElementSibling).bottom),
    pairs: all("dl > div", article).map((row) => [...row.children].map(box)),
    signUp: signUp && box(signUp),
    guides: all('[aria-labelledby="next"] li', article).map(box),
    torn: torn.map((el) => el.textContent),
    cut: [...cut, ...alone].map((el) => el.textContent),
  };
})()`;
type ArticleMeasures = Ground & {
  back: Box;
  column: Box | null;
  article: Box;
  h1: Lines;
  lead: Lines;
  date: Lines;
  folded: Box | null;
  headings: Lines[];
  /** The contents' entries, the ones to be seen. */
  rows: Box[];
  text: number;
  gaps: number[];
  pairs: Box[][];
  signUp: Box | null;
  guides: Box[];
  torn: string[];
  cut: string[];
};

/*
 * An article's contents in the margin: which entry is marked and whether the wash
 * lies behind it, where the list stands, and how far that entry's heading is from
 * where a link to it leads: 32px under the window's top, or as near to it as the
 * end of the page allows. In whole pixels: a page scrolls by those, and a heading
 * may stand between two. `third` is the last heading in the window's top third.
 */
const contentsProbe = `(() => {
  const list = document.querySelector("main nav > ol");
  const nav = list.parentElement;
  const wash = nav.querySelector(":scope > span");
  const marked = [...list.querySelectorAll("[aria-current]")];
  const [at] = marked;
  const box = (el) => el.getBoundingClientRect();
  const heading = (entry) => document.getElementById(entry.hash.slice(1));
  const end = document.documentElement.scrollHeight - innerHeight;
  const room = end - scrollY;
  // The last section whose heading is no lower than this.
  const above = (line) => [...list.querySelectorAll("a")].findLast((entry) => box(heading(entry)).y <= line)?.hash.slice(1) ?? "";
  return {
    at: marked.map((each) => each.hash.slice(1) + (each.getAttribute("aria-current") === "location" ? "" : "?")).join(),
    washed: Boolean(at && wash) && ["y", "height"].every((side) => Math.abs(box(wash)[side] - box(at)[side]) < 1),
    third: above(innerHeight / 3),
    // Through the last screenful the reading line goes down to the window's foot.
    read: above(innerHeight / 3 * (1 + 2 * Math.max(0, 1 - room / Math.min(innerHeight, end)))),
    hash: location.hash.slice(1),
    off: at ? Math.floor(Math.abs(Math.min(room, box(heading(at)).y - 32))) : null,
    scrolled: Math.round(scrollY),
    room: Math.round(room),
    list: Math.round(box(nav).y),
    foot: Math.round(box(nav).bottom),
    kept: window.__document === true,
    smooth: document.documentElement.style.scrollBehavior,
  };
})()`;
type Reading = {
  at: string;
  washed: boolean;
  third: string;
  read: string;
  hash: string;
  off: number | null;
  scrolled: number;
  room: number;
  list: number;
  foot: number;
  kept: boolean;
  smooth: string;
};
/** Notes every slide of the wash from here on, however late somebody asks. */
const slideTrace = `(() => {
  window.__slides = [];
  document.querySelector("main nav").addEventListener("transitionrun", ({ target, propertyName }) =>
    window.__slides.push(propertyName + " " + getComputedStyle(target).transitionDuration));
})()`;
/** Notes the marked entry and the page's place on every frame from here on. */
const wayTrace = `(() => {
  const way = (window.__way = []);
  const look = () => {
    if (window.__way !== way) return;
    const at = document.querySelector("main nav > ol [aria-current]");
    way.push([at?.hash.slice(1) ?? "", Math.round(scrollY)]);
    requestAnimationFrame(look);
  };
  look();
})()`;
type Way = [at: string, scrolled: number][];
// Draws the page as the fonts of Windows and of a Mac would, told with one of this
// machine's. Segoe UI and Roboto are as wide as Liberation Sans and San Francisco
// at most 4% wider, so 5% covers them all; and they sit differently on a line than
// the data among them. The shop's Georgia is a tenth wider than the serif here.
// Fails when the machine has neither font.
const otherFonts = `(() => {
  const style = document.createElement("style");
  style.id = "other-fonts";
  style.textContent =
    '@font-face { font-family: Other; src: local("Liberation Sans"), local("Arial"); ascent-override: 108%; descent-override: 26% }' +
    " body { font-family: Other; letter-spacing: 0.024em } .font-mono, .font-mono * { letter-spacing: 0 } .font-serif * { letter-spacing: 0.045em }";
  document.head.append(style);
  return document.fonts.load("16px Other").then((faces) => faces.length);
})()`;
const ownFonts = `void document.getElementById("other-fonts").remove()`;
/** Run before the page's own code: a browser whose letters are set to 20px. */
const largerLetters = `(() => {
  const grow = () => (document.documentElement.style.fontSize = "20px");
  // Firefox has the page's first element by now, the others are about to make it.
  if (document.documentElement) return void grow();
  new MutationObserver((_, seen) => (grow(), seen.disconnect())).observe(document, { childList: true });
})()`;
const near = (a: number, b: number, tolerance = 1) =>
  Math.abs(a - b) <= tolerance;

/** The register page's line, by the only links there that open a new tab. */
const noteLinks = 'main a[target="_blank"]';
const noteProbe = `(() => {
  ${measuring}
  const links = all('${noteLinks}');
  const note = links[0]?.closest("p");
  return note ? {
    says: note.textContent,
    links: links.map((a) => [a.textContent, a.href]),
    last: note === note.parentElement.lastElementChild,
    gap: Math.round(box(note).y - box(note.previousElementSibling).bottom),
    size: size(note),
    set: getComputedStyle(note).textAlign,
    torn: links.filter((a) => linesOf(a.firstElementChild) !== 1).length,
    // Below 0 where room is kept for a scrollbar.
    sideways: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  } : null;
})()`;
type Note = {
  says: string;
  links: Stop[];
  /** Nothing comes after it. */
  last: boolean;
  /** How far it is under what comes before it. */
  gap: number;
  size: number;
  set: string;
  /** How many of its links are on more than one line. */
  torn: number;
  sideways: number;
};
/*
 * The same line in a window of every width a phone may have: on how many lines
 * it stands, and where one of its links is hard to press or in the other's way.
 */
const noteOnPhones = `(() => {
  ${measuring}
  const note = document.querySelector('${noteLinks}').closest("p");
  const lines = new Set();
  const amiss = [];
  for (let width = 320; width < 768; width++) {
    document.documentElement.style.width = width + "px";
    const { small, crowded } = fingers('${noteLinks}');
    lines.add(linesOf(note));
    if (small.length + crowded.length > 0) amiss.push([width, small, crowded]);
  }
  document.documentElement.style.width = "";
  return { lines: [...lines].sort(), amiss };
})()`;

/*
 * What must stand out from the ground beside it: every word, but for the site's
 * name, which is a logo, and what cannot be pressed now, and the edge of every
 * address block. The colours under it go from the one on top down to the first
 * that is solid.
 */
const paintProbe = (within: string) => `(() => {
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
  const inUse = (el) => el.getClientRects().length > 0 && !el.closest("script, style, [data-disabled]");
  const words = [...document.querySelectorAll('${within}, ${within} *')]
    .filter((el) => [...el.childNodes].some((node) => node.nodeType === 3 && node.data.trim()))
    .filter((el) => inUse(el) && !el.closest("a[aria-label]"))
    .map((el) => ({ what: el.textContent.trim(), ink: getComputedStyle(el).color, on: under(el), beside: under(el), need: 4.5 }));
  // What lies over the block that moves has its edge on the block's own.
  const edged = ".border-block-edge, .border-draft-ink";
  const blocks = [...document.querySelector('${within}').querySelectorAll(edged)]
    .filter((el) => inUse(el) && !el.parentElement.closest(edged))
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

/* ---- The landing page's demonstration ---- */

type DemoWords = HomeWords["demo"];
const homes = pageVersions("home").map(({ path, language }) => ({
  path,
  demo: wordsIn(language).home.demo,
}));
const bandSection = 'section[aria-labelledby="try"]';
// Its buttons: the four places, the one that publishes, and the one that skips
// a week and then starts over.
const [publishing, skipping] = [places.length, places.length + 1];
/** What the button for each place says. */
const placeNames = ({ cities, countries }: DemoWords) =>
  places.map(({ city, country }) =>
    cities[city] === countries[country]
      ? cities[city]
      : `${cities[city]} ${countries[country]}`,
  );
type Phase = DemoState["phase"];
const stateOf = (phase: Phase, place: number): DemoState =>
  phase === "idle" ? nothingChosen : { phase, city: places[place].city };

// Publishing takes 0.9 seconds, and so does the week. With this in front of the
// page's own code neither is over until the walk says so (`waited`).
const heldWaits = `(() => {
  const real = window.setTimeout;
  window.setTimeout = (run, ms, ...rest) => {
    if (ms !== 900) return real(run, ms, ...rest);
    window.__waited = run;
    return 0;
  };
})();`;
/** Ends the wait. Done once one of the steps shows what comes of it. */
const waited = `new Promise((done) => {
  const run = window.__waited;
  window.__waited = undefined;
  new MutationObserver((_, watch) => { watch.disconnect(); done(); }).observe(
    document.querySelector('${bandSection} ol'),
    { subtree: true, childList: true, characterData: true, attributes: true },
  );
  setTimeout(done, 5000);
  run();
})`;

/*
 * The demonstration as somebody sees it, in words: the step that is lit, the
 * sentences, the legend, the block that moves, the file, the shop, everything
 * that can be pressed, and the small print under it.
 */
const bandProbe = `(() => {
  const band = document.querySelector('${bandSection}');
  const words = (el) => el.innerText.replace(/\\s+/g, " ").trim();
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const blue = (el) => {
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = getComputedStyle(el).backgroundColor;
    paint.fillRect(0, 0, 1, 1);
    const [r, , b, a] = paint.getImageData(0, 0, 1, 1).data;
    return a > 0 && b - r > 60;
  };
  const steps = [...band.querySelectorAll("ol > li")];
  const ink = getComputedStyle(document.body).color;
  // A step has the bar over it and its title in full ink, or neither.
  const lit = steps.map((step) => [
    !/^0/.test(getComputedStyle(step, "::before").scale),
    getComputedStyle(step.querySelector("h3")).color === ink,
  ].join());
  const legend = [...band.querySelector("ul").children];
  const moving = band.querySelector(':scope > [aria-hidden="true"]').children[2].firstElementChild;
  const ground = getComputedStyle(moving).backgroundColor;
  const over = {
    outline: getComputedStyle(moving, "::before").opacity,
    stripes: getComputedStyle(moving.firstElementChild).opacity,
    line: getComputedStyle(moving, "::after").opacity,
  };
  const layers = Object.keys(over).filter((each) => over[each] !== "0");
  const [sheet, shop] = [steps[1].children[2], steps[2].children[2]];
  return {
    lit: lit.map((each, i) => each === "true,true" ? i + 1 : each === "false,false" ? null : each).filter(Boolean),
    says: steps.map((step) => words(step.children[1])),
    legend: legend.map(words),
    // The three grays are those of the legend's first three.
    block: layers.length ? layers : "gray " + (legend.findIndex((each) => getComputedStyle(each.firstElementChild).backgroundColor === ground) + 1),
    file: [...sheet.firstElementChild.children].map(words),
    lines: [...sheet.querySelectorAll("li")].map((line) => {
      const [sign, text] = line.children;
      return [
        sign.textContent,
        getComputedStyle(line).backgroundColor !== "rgba(0, 0, 0, 0)" && "(on a ground)",
        getComputedStyle(text).textDecorationLine === "line-through" && "(struck)",
        text.textContent,
      ].filter(Boolean).join(" ");
    }),
    shop: [shop.lang, ...[...shop.querySelectorAll("span"), shop.querySelector("div > p:last-child")].map(words)],
    buttons: [...band.querySelectorAll("button")].map((el) => [
      words(el),
      el.disabled ? "off" : el.getAttribute("aria-disabled") === "true" ? "busy" : "ready",
      el.getAttribute("aria-pressed") === "true" && "chosen",
      blue(el) && "blue",
    ].filter(Boolean).join(", ")),
    below: words(band.nextElementSibling.firstElementChild),
  };
})()`;
/** The same, as `demo-state.ts` has that state. */
const bandWanted = (
  state: DemoState,
  demo: DemoWords,
): Record<string, unknown> => {
  const now = scene(state, demo);
  const { lang, greeting, item, price, delivery } = now.shop;
  const button = (label: string, press: string, ...more: unknown[]) =>
    [label, press, ...more].filter(Boolean).join(", ");
  return {
    lit: [now.step],
    says: [plain(demo.step1.ask), now.file.says, now.shop.says],
    legend: now.legend.map(({ country, blocks }) =>
      [country === "other" ? demo.other : demo.countries[country], blocks].join(
        " ",
      ),
    ),
    block:
      now.moving === "asked"
        ? ["outline", "line"]
        : now.moving === "changing"
          ? ["stripes", "line"]
          : `gray ${now.moving}`,
    file: [publicFile.name, now.file.version],
    lines: now.file.lines.map(({ sign, text }) =>
      [
        sign,
        (sign === "−" || sign === "+") && "(on a ground)",
        sign === "−" && "(struck)",
        text,
      ]
        .filter(Boolean)
        .join(" "),
    ),
    shop: [lang, shopAddress, greeting, item, price, delivery],
    buttons: [
      ...placeNames(demo).map((name, i) =>
        button(
          name,
          now.places.press,
          places[i].city === now.places.chosen && "chosen",
        ),
      ),
      ...[now.publish, now.skip].map(({ label, press, blue }) =>
        button(label, press, blue && "blue"),
      ),
    ],
    below: plain(demo.tip),
  };
};

/*
 * From here on, and with its time: every click, where the focus goes, what the
 * demonstration says out loud, and what its two buttons are called.
 */
const diaryProbe = `(() => {
  const band = document.querySelector('${bandSection}');
  const words = (el) => el.innerText.replace(/\\s+/g, " ").trim();
  const diary = (window.__diary = []);
  const write = (what) => void diary.push([what, performance.now()]);
  const spoken = band.querySelector('[role="status"]');
  new MutationObserver(() => write("says: " + spoken.textContent))
    .observe(spoken, { childList: true, characterData: true, subtree: true });
  const called = () => [...band.querySelectorAll("button")].slice(${publishing}).map(words).join(", ");
  let before = called();
  new MutationObserver(() => {
    if (called() !== before) write("shows: " + (before = called()));
  }).observe(band, { childList: true, characterData: true, subtree: true });
  addEventListener("focusin", (event) => write("focus: " + words(event.target)));
  addEventListener("click", () => write("click"), true);
})()`;
type Diary = [what: string, at: number][];

/** How full each of the week's seven squares is, frame by frame, while it passes. */
const weekProbe = `(() => {
  const button = document.querySelectorAll('${bandSection} button')[${skipping}];
  const days = [...button.nextElementSibling.children].map((day) => day.firstElementChild);
  window.__week = [];
  const look = () => {
    window.__week.push(days.map((day) => Number(getComputedStyle(day).opacity)));
    if (window.__week.length < 600 && window.__week.at(-1).at(-1) < 1) requestAnimationFrame(look);
  };
  button.addEventListener("click", look, { once: true });
})()`;

/** What has the focus, whether the ring is round it, and whether it is in sight. */
const stopProbe = `(() => {
  const at = document.activeElement;
  if (!at || at === document.body) return "nothing";
  const probe = document.createElement("i");
  probe.style.color = "var(--ring)";
  document.body.append(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();
  const s = getComputedStyle(at);
  const ring = s.outlineStyle === "solid"
    ? s.outlineColor === accent && parseFloat(s.outlineWidth) >= 2
    : parseFloat(s.boxShadow.split(accent + " 0px 0px 0px ")[1] ?? "0") >= 2;
  const r = at.getBoundingClientRect();
  return [
    at.innerText.replace(/\\s+/g, " ").trim(),
    ring && s.opacity === "1" && "ring",
    r.top >= 0 && r.bottom <= innerHeight && "in sight",
  ].filter(Boolean).join(", ");
})()`;

/*
 * What a browser does to a page it translates, the way Chrome does it: the words
 * of every piece of text go into two <font> elements of its own, and so does
 * what the page writes later. «These» stand for the other language.
 */
const translated = `(() => {
  const translate = (text) => {
    if (!text.isConnected || !text.data.trim() || text.parentElement.closest("script, style, font")) return;
    const [outer, inner] = [document.createElement("font"), document.createElement("font")];
    inner.append("«" + text.data + "»");
    outer.append(inner);
    text.replaceWith(outer);
  };
  const all = (root) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const found = root.nodeType === Node.TEXT_NODE ? [root] : [];
    while (texts.nextNode()) found.push(texts.currentNode);
    found.forEach(translate);
  };
  all(document.body);
  new MutationObserver((changes) => changes.forEach(({ target }) => all(target)))
    .observe(document.body, { subtree: true, childList: true, characterData: true });
})()`;

/*
 * Where every piece of text on the page is. Left out are the two rows where a
 * sentence makes way for a button, and what is only spoken.
 */
const textsProbe = `(() => {
  const swapped = [...document.querySelectorAll('${bandSection} ol > li > :last-child:not(ul)')];
  const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const found = [];
  for (let node; (node = all.nextNode()); ) {
    const el = node.parentElement;
    if (!node.data.trim() || el.closest('script, style, [role="status"]') || swapped.some((row) => row.contains(el))) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    found.push([node.data.trim(), ...[...range.getClientRects()].flatMap((r) => [r.x + scrollX, r.y + scrollY, r.width, r.height].map((each) => each.toFixed(2)))].join(" "));
  }
  return found;
})()`;

/*
 * What has to stay as it is from the demonstration's first state to its last:
 * how long the page is, and where the band, the small print under it, the steps
 * and all that is in them are. What must not happen: something that does not fit
 * the box it is in, a page that scrolls sideways, or, of what can be pressed,
 * less than 44px or less than all of it within a finger's reach.
 */
const fitProbe = `(() => {
  const band = document.querySelector('${bandSection}');
  const buttons = [...band.querySelectorAll("button")];
  const steps = [...band.querySelectorAll("ol > li")];
  const [sheet, shop, week] = [steps[1].children[2], steps[2].children[2], buttons.at(-1).nextElementSibling];
  const root = document.documentElement;
  const words = (el) => el.innerText.replace(/\\s+/g, " ").trim();
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return [r.x + scrollX, r.y + scrollY, r.width, r.height].map((each) => each.toFixed(2)).join(" ");
  };
  const still = [
    root.scrollHeight,
    ...[band, band.nextElementSibling.firstElementChild, ...steps.flatMap((step) => [step, ...step.children]), ...buttons, week].map(box),
  ].join("; ");
  const seen = (el) => el.getClientRects().length > 0 && !el.closest('.sr-only, .heard-only, .invisible, svg, [aria-hidden="true"]') && getComputedStyle(el).display !== "inline";
  const cut = [...band.querySelectorAll("*")].filter((el) => seen(el) &&
    (el.scrollWidth > el.clientWidth + 0.5 || ([sheet, shop, ...buttons].includes(el) && el.scrollHeight > el.clientHeight + 1)));
  const reached = (el) => {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    return [0.1, 0.5, 0.9].every((part) => [r.y + 1, r.bottom - 1].every((y) => el.contains(document.elementFromPoint(r.x + r.width * part, y))));
  };
  const small = buttons.filter((el) => !el.matches("[data-disabled]") && (el.getBoundingClientRect().height < 43.9 || !reached(el)));
  return {
    still,
    wrong: [
      ...cut.map((el) => "cut: " + words(el)),
      ...small.map((el) => "hard to press: " + words(el)),
      ...(root.scrollWidth > root.clientWidth ? ["the page scrolls sideways"] : []),
    ],
  };
})()`;
type Fit = { still: string; wrong: string[] };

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
  /** The links to other sites that the walk followed. */
  const left = new Set<string>();
  /** What a browser has asked for and has no answer to yet. */
  const underway = new Set<object>();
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
              "x-forwarded-proto": "https",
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
        underway.add(request);
        response.on("close", () => underway.delete(request));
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
        held = false,
        still = false,
        before = "",
      }: {
        token?: string | null;
        width?: number;
        height?: number;
        dark?: boolean;
        scripts?: boolean;
        /** Its scripts stay away until `release`, all but the theme's own. */
        held?: boolean;
        /** The visitor has asked for less motion. */
        still?: boolean;
        /** Page code that runs before the page's own. */
        before?: string;
      } = {},
    ) => {
      const context = await launched.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width, height },
        colorScheme: dark ? "dark" : "light",
        reducedMotion: still ? "reduce" : "no-preference",
        javaScriptEnabled: scripts,
      });
      context.setDefaultTimeout(10_000);
      // How fast a page opens on a busy machine is nothing this walk looks at.
      context.setDefaultNavigationTimeout(30_000);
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
            [
              ...[switchPath, "/no-such-page", "/admin/settings"],
              ...[...hidden, ...strangers],
            ].some((path) => from.endsWith(path))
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
      let release = () => {};
      if (held) {
        const told = new Promise<void>((resolve) => (release = resolve));
        await page.route(/\/_next\/static\/.*\.js/, async (route) => {
          await told;
          await route.continue();
        });
      }
      const answer = await page.goto(
        origin + path,
        held ? { waitUntil: "domcontentloaded" } : {},
      );
      return { page, context, release, status: answer?.status() ?? 0 };
    };
    const text = (page: Page) =>
      page.evaluate<string>("document.body.innerText.trim()");
    // What a press sets off begins with a frame, so let two of them pass first.
    const rested = async (page: Page) => {
      await page.evaluate(
        "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))",
      );
      return until(() => page.evaluate<boolean>(restProbe));
    };
    /** A landing page whose demonstration can be walked, and its buttons. */
    const openDemo = async (
      path: string,
      options: Parameters<typeof open>[1] = {},
    ) => {
      const opened = await open(path, options);
      const buttons = opened.page.locator(`${bandSection} button`);
      await buttons.first().waitFor();
      return { ...opened, buttons };
    };

    /* ---- Closed ---- */

    const notFoundWords = "404\n\nPage not found.\n\nBack to home";
    // The look of what a page says: each piece's place, size and colours.
    const lookProbe = `[...document.querySelectorAll("h1, p, a")].map((el) => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return [el.textContent, r.x, r.y, r.width, r.height, s.color, s.fontSize, s.fontWeight, s.fontFamily].join("|");
    })`;
    /** With the public pages closed, whatever closed them; how many it asked. */
    const closed = async (label: string) => {
      const forms = ["/identity/login", registerPath];
      const answers = await Promise.all([
        ...["/", "/robots.txt", "/sitemap.xml", ...forms].map((path) =>
          read(path),
        ),
        ...hidden.flatMap((path) => [
          read(path),
          read(path, cookie(ada.token)),
        ]),
      ]);
      const [home, robots, sitemap, signIn, register, ...rest] = answers;
      same(
        `${label}: / leads to sign-in, every other page of the list (${hidden.join(", ")}) is not found, signed in or not, and kept out of search engines, there is no robots.txt or sitemap, and nothing gives the pages away or notes the site's name for a search engine, the register page neither`,
        [
          [home.status, home.headers.location],
          rest.map(({ status, body }) => [status, headOf(body).metas.robots]),
          [robots.status, robots.headers["cache-control"]],
          [sitemap.status, sitemap.headers["cache-control"]],
          [signIn.status, register.status],
          answers.some((answer) => answer.headers["set-cookie"]),
          pages.some(({ title, heading, path }) =>
            answers.some(({ body }) =>
              [title, heading, ...(path === "/" ? [] : [origin + path])].some(
                (each) => body.includes(each),
              ),
            ),
          ),
          answers.some(({ body }) => body.includes("ld+json")),
        ],
        [
          [307, "/identity/login"],
          rest.map(() => [404, "noindex"]),
          [404, "no-store"],
          [404, "no-store"],
          [200, 200],
          false,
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

    // Next to an article's address, or like one: none of them is a page.
    const strangers = [
      ...["/guides", "/guides/x", "/guides/home", "/guides/What-Is-A-Geofeed"],
      ...["/guides/what-is-a-geofeed/more", "/zh/guides", "/zh/guides/x"],
      ...["/guides/privacy", "/zh/Privacy", "/privacy/more"],
      ...["/ms", "/ms/terms", "/ms/guides/what-is-a-geofeed"],
    ];
    /** Whether somebody sees the same at each of these: nothing is there. */
    const notThere = async (label: string, paths: string[]) => {
      const seen: Record<
        string,
        [status: number, words: string, look: string]
      > = {};
      const unknown = "/no-such-page";
      await sideBySide(
        [unknown, ...paths].map((path) => async () => {
          const { page, status, context } = await open(path);
          await page.getByRole("link", { name: "Back to home" }).waitFor();
          const look = await page.evaluate<string[]>(lookProbe);
          seen[path] = [status, await text(page), look.join()];
          await context.close();
        }),
      );
      check(
        `${label} (${paths.join(", ")}) are the same not-found page`,
        paths.every((path) => `${seen[path]}` === `${seen[unknown]}`) &&
          seen[unknown][0] === 404 &&
          seen[unknown][1] === notFoundWords,
        seen,
      );
    };

    await step("never touched", async () => {
      await closed("never touched");
      await goesOn("never touched");
      const visitor = await open("/");
      same(
        "never touched: a visitor to the home page arrives at sign-in",
        [visitor.page.url(), await visitor.page.locator("h1").count()],
        [`${origin}/identity/login`, 1],
      );
      await notThere(
        "never touched: any unknown address and every other page of the list",
        hidden,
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
      for (const key of [
        "ArrowRight",
        "ArrowLeft",
        "Home",
        "End",
        " ",
        "Enter",
      ])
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
      await put(true);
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
      // The page left last asks for the front door ahead of a click. That has
      // to be over, or its line in the log is taken for one of these.
      await settle(100);
      await until(async () => underway.size === 0);
      await settle(100);
      const before = logLines().length;
      await without("public_pages_settings", async () => {
        const asked = await closed("unreadable");
        await settle(200);
        same(
          "one line in the log for each request, with the fault's class and nothing else",
          logLines().slice(before),
          Array(asked).fill(unreadableLine),
        );
        const beforeUnknown = logLines().length;
        const unknownGuides = await Promise.all([
          read("/guides/does-not-exist"),
          read("/zh/guides/does-not-exist"),
        ]);
        await settle(200);
        same(
          "unknown guide slugs return 404 without touching the switch or logging switch_unreadable",
          [
            unknownGuides.map(({ status, body }) => [
              status,
              headOf(body).metas.robots,
            ]),
            logLines().slice(beforeUnknown),
          ],
          [
            [
              [404, "noindex"],
              [404, "noindex"],
            ],
            [],
          ],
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

    await put(true);
    await step("the first HTML", async () => {
      await goesOn("open");
      const strange = {
        host: "somebody-elses.example",
        "x-forwarded-host": "somebody-elses.example",
        "x-forwarded-proto": "http",
      };
      const readable = async ({
        id,
        path,
        language,
      }: (typeof pages)[number]) => {
        const answer = await read(path);
        same(
          `${path}: its own title, description, address, languages and share data, all in <head>, and ${path === "/" ? "one note that names the site" : "no note that names the site"}`,
          headOf(answer.body),
          headWanted(origin, id, language),
        );
        const outline = tags(answer.body, "h1").length;
        same(
          `${path}: every word is in the first HTML, in the design's order, under one H1, and no cookie comes with it`,
          [
            answer.status,
            missingFrom(textOf(answer.body), everyWord(id, language)),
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
      };
      await sideBySide(pages.map((page) => () => readable(page)));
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
      const nowhere = ["/en", "/zh/zh", "/zh/no-such-page", ...strangers];
      same(
        "any other address is still not found, and kept out of search engines",
        await Promise.all(
          nowhere.map(async (path) => {
            const { status, body } = await read(path);
            return [status, headOf(body).metas.robots];
          }),
        ),
        nowhere.map(() => [404, "noindex"]),
      );
      await notThere(
        "beside the pages of the list, any other address",
        strangers,
      );
    });

    /* ---- Open: what a person gets ---- */

    // A desk and a phone: a guide's contents are beside its text, or folded up.
    const deskAndPhone = pages.flatMap((page) =>
      [1280, 390].map((width) => ({ ...page, width })),
    );
    type Opened = (typeof deskAndPhone)[number];

    // Nobody is asked for anything on another site: a stand-in answers, once the
    // browser has gone where the link leads.
    const away = new RegExp(`^https://(?!localhost:${port}/)`);
    // The two doors, for somebody who is not signed in: the page each passes on
    // to, and a button only that one has.
    const passesOn: Record<string, [lands: string, has: string]> = {
      [`${origin}/app`]: ["/identity/login", "Forgot password"],
      [`${origin}/identity/register`]: [
        "/identity/login?mode=register",
        "Back to sign in",
      ],
    };
    // Where a heading stands that the URL names, and where it can get to: 32px
    // under the window's top, or as near to it as the end of the page allows.
    const arrivedProbe = `(() => {
      const root = document.documentElement;
      const top = document.getElementById(location.hash.slice(1)).getBoundingClientRect().top;
      return Math.abs(Math.min(root.scrollHeight - innerHeight - scrollY, top - 32)) < 2;
    })()`;
    await step("every link, followed", async () => {
      const follow = async ({ id, path, language }: (typeof pages)[number]) => {
        const { page, context } = await open(path);
        await page.route(away, (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<title>elsewhere</title>",
          }),
        );
        const { header, main, footer } = stopsOn(id, language, 1280);
        const wanted = [...header, ...main, ...footer]
          .filter(([, leads]) => leads !== "BUTTON")
          .map(([name, leads]) => [name, new URL(leads, origin + path).href]);
        const links = await page.evaluate<[at: number, ...Stop][]>(
          `[...document.querySelectorAll("a")].flatMap((a, i) => a.checkVisibility()
            ? [[i, (a.getAttribute("aria-label") ?? a.innerText).replace(/\\s+/g, " ").trim(), a.href]]
            : [])`,
        );
        same(
          `${path}: every link says where it leads, whole addresses on this site and the official pages`,
          links.map(([, ...link]) => link),
          wanted,
        );
        // Each place once from each page, and one of the other sites from an
        // article. Its own sections are pressed further down.
        const followed = links.filter(
          ([, , href], i) =>
            !href.startsWith(`${origin}${path}#`) &&
            !href.startsWith("mailto:") &&
            links.findIndex(([, , each]) => each === href) === i &&
            (id === "home" ||
              href.startsWith(origin) ||
              links.findIndex(
                ([, , each]) =>
                  !each.startsWith(origin) && !each.startsWith("mailto:"),
              ) === i),
        );
        const astray: unknown[] = [];
        for (const [i, [at, name, href]] of followed.entries()) {
          if (i > 0) await page.goto(origin + path);
          if (!href.startsWith(origin)) left.add(href);
          const [lands, has] = passesOn[href] ?? [];
          await page.locator("a").nth(at).click();
          await page.waitForURL(lands ? origin + lands : href);
          if (has) await page.getByRole("button", { name: has }).waitFor();
          const to = pages.find(
            (each) => new URL(each.path, origin).href === href.split("#")[0],
          );
          const there =
            (!to ||
              (await page.locator("h1").innerText()).includes(to.heading)) &&
            (!/#/.test(href) ||
              (await until(() => page.evaluate<boolean>(arrivedProbe))));
          if (!there || context.pages().length !== 1)
            astray.push([name, page.url()]);
        }
        // The landing page and its guides, the other language, the two doors, the
        // notice, the terms and one other site: every page has at least these.
        check(
          `${path}: followed, they lead there in the same tab, down to the section`,
          followed.length >= 8 && astray.length === 0,
          astray.length ? astray : `${followed.length} of ${links.length}`,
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
      };
      await sideBySide(pages.map((page) => () => follow(page)));
      const member = await open("/zh", { token: reader.token });
      await member.page
        .getByRole("link", { name: frames.zh.signIn, exact: true })
        .first()
        .click();
      await member.page.waitForURL(`${origin}/app`);
      check("signed in, Sign in opens the application straight away", true);
      await member.context.close();
    });

    await step("without scripts", async () => {
      const bare = async ({ id, path, language, width }: Opened) => {
        const { page, context } = await open(path, { scripts: false, width });
        // Read from outside: the page runs nothing. Whatever is hidden from
        // sight is not in here.
        const seen = await page.locator("body").innerText();
        same(
          `${path} at ${width}px without scripts: all there, and nothing to press but links`,
          [
            missingFrom(seen, everyWord(id, language, readerAt(width))),
            await page
              .locator("button, input, select, textarea, [role=button]")
              .count(),
          ],
          [null, 0],
        );
        if (id !== "home") {
          const to = articleOf(id, language).sections[2].id;
          const beside = readerAt(width) === "wide";
          if (!beside) await page.locator("main summary").click();
          const entries = `main nav ${beside ? "> ol" : "details"}`;
          await page.locator(`${entries} a[href="#${to}"]`).click();
          const heading = await page.locator(`#${to}`).boundingBox();
          const list = await page.locator(entries).boundingBox();
          same(
            `${path} at ${width}px without scripts: its contents lead to the section${beside ? " and stay in view" : ""}, and none of them is marked`,
            [
              page.url(),
              near(heading?.y ?? 0, 32),
              !beside || (list && list.y > 0 && list.y + list.height < 900),
              await page.locator("main nav [aria-current]").count(),
              await page.locator("main nav > span").count(),
            ],
            [`${origin}${path}#${to}`, true, true, 0, 0],
          );
        } else {
          const { demo } = wordsIn(language).home;
          const spoken = await page.locator("main").ariaSnapshot();
          same(
            `${path} at ${width}px without scripts: where the buttons would be, a sentence says what they would do`,
            [demo.publish, demo.wait].filter((each) => !spoken.includes(each)),
            [],
          );
        }
        await context.close();
      };
      await sideBySide(deskAndPhone.map((each) => () => bare(each)));
      // What does not react must not look as if it did; once the scripts are
      // there it reacts, and then it has to look like it.
      const { page, context, release } = await open("/", { held: true });
      const looks = `[...document.querySelectorAll('${bandSection} ol ul')[0].children].map((el) => {
        const s = getComputedStyle(el.querySelector("button") ?? el);
        return [s.cursor, s.backgroundColor, s.borderTopWidth, s.boxShadow === "none" ? "no edge" : "an edge"].join();
      })`;
      const early = await page.evaluate<string[]>(looks);
      const buttons = page.locator(`${bandSection} button`);
      const none = await buttons.count();
      release();
      await buttons.first().waitFor();
      same(
        "until the scripts are there the places are plain text: no hand, no box, no ground; then they are buttons",
        [none, early, await page.evaluate<string[]>(looks)],
        [
          0,
          places.map(() => "auto,rgba(0, 0, 0, 0),0px,no edge"),
          places.map(() => "pointer,rgba(0, 0, 0, 0),0px,an edge"),
        ],
      );
      await context.close();
    });

    await step("the accessibility tree", async () => {
      /** A page's landmarks and headings, in the design's order. */
      const outlineOf = ({ id, language, heading, width }: Opened) => {
        const { label, guides } = frames[language];
        const section = (name: string) => [
          `region ${name}`,
          `heading ${name} 2`,
        ];
        const title = `heading ${heading} 1`;
        const ofTheLandingPage = () => {
          const { demo, steps, rows, end } = wordsIn(language).home;
          return [
            title,
            ...section(demo.heading),
            `list "${demo.legend}"`,
            `heading 1 ${demo.step1.title} 3`,
            `list "${plain(demo.step1.ask)}"`,
            `heading 2 ${demo.step2.title} 3`,
            `heading 3 ${demo.step3.title} 3`,
            ...section(steps.heading),
            `heading ${steps.first.title} 3`,
            `heading ${steps.last.title} 3`,
            ...section(rows.heading),
            ...[
              rows.link,
              rows.publish,
              rows.back,
              rows.codes,
              rows.several,
              rows.decide,
            ].map(({ title }) => `heading ${title} 3`),
            ...section(guides),
            ...section(end.heading),
          ];
        };
        const ofAnArticle = (id: ArticleId) => {
          const contents = `navigation ${aroundOf(id, language).contents}`;
          return [
            ...(readerAt(width) === "wide"
              ? [contents, title]
              : [title, contents]),
            ...articleOf(id, language).sections.flatMap((each) =>
              section(each.heading),
            ),
            ...(isGuide(id)
              ? section(wordsIn(language).guideFrame.keepReading)
              : []),
          ];
        };
        return [
          "banner",
          `navigation ${label.header}`,
          "main",
          ...(id === "home" ? ofTheLandingPage() : ofAnArticle(id)),
          "contentinfo",
          `navigation ${label.footer}`,
        ].map(squeezed);
      };
      const heard = async (each: Opened) => {
        const { id, path, language, width } = each;
        const home = id === "home";
        const { page, context } = await (home ? openDemo : open)(path, {
          ...{ width },
        });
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
          outlineOf(each),
        );
        // The strips, the names under them and the pointer say nothing the
        // words do not, so they are not read out; the added line's plus is.
        // The legend's name is no drawing: it is only unseen.
        const drawn = await page.evaluate<string[]>(
          `[...document.querySelectorAll('main [aria-hidden="true"]:not(.heard-only)')].map((el) => el.textContent.trim()).filter(Boolean)`,
        );
        const tongues = await page.evaluate<string[]>(
          `[...document.querySelectorAll("body [lang]")].map((el) => el.lang + " " + el.textContent.trim().slice(0, 12))`,
        );
        const { around, underDate } = otherVersions(id, language);
        const inTheirs = (versions: typeof around) =>
          versions.map(({ language }) => {
            const { tag, name } = languages[language];
            return `${tag} ${name.slice(0, 12)}`;
          });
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
            home ? 2 : 0,
            home,
            false,
            // The landing page's last sheet, and the guide's about registries.
            home || id === "register-geofeed",
            [
              ...inTheirs(around),
              ...(home ? [`${shopBefore.lang} ${shopAddress}`] : []),
              ...[...inTheirs(underDate), ...inTheirs(around)],
            ],
          ],
        );
        const demo = home && wordsIn(language).home.demo;
        same(
          demo
            ? `${path} at ${width}px: the places are buttons, and the two that come later say they cannot be pressed yet`
            : `${path} at ${width}px: no buttons, and nothing that speaks up while somebody reads`,
          [
            [...tree.matchAll(/^\s*- '?button "([^"]+)"(.*?)'?:?$/gm)].map(
              ([, name, state]) => name + state,
            ),
            await page.evaluate<number>(
              `document.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]').length`,
            ),
          ],
          demo
            ? [
                [
                  ...placeNames(demo),
                  ...[demo.buttons.publish, demo.buttons.skip].map(
                    (label) => `${label} [disabled]`,
                  ),
                ],
                1,
              ]
            : [[], 0],
        );
        await context.close();
      };
      await sideBySide(deskAndPhone.map((each) => () => heard(each)));
    });

    await step("the keyboard alone", async () => {
      const said = ([name, leads]: Stop) => `${name} → ${leads}`;
      const byTab = async ({ id, path, language, width }: Opened) => {
        const { page, context } = await (id === "home" ? openDemo : open)(
          path,
          { width },
        );
        const { header, main, footer } = stopsOn(id, language, width);
        const at = () => page.evaluate<string>(focusProbe);
        const stops: string[] = [];
        await page.keyboard.press("Tab");
        stops.push(await at());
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
        while (stops.length < 80) {
          await page.keyboard.press("Tab");
          const moved = await page.evaluate<boolean>(`(() => {
            const before = window.__stops.size;
            return window.__stops.add(document.activeElement).size > before;
          })()`);
          if (!moved) break;
          stops.push(await at());
        }
        same(
          `${path} at ${width}px by Tab: the way past the header first, in sight at the top left, then everything there is to press, in the order it is read`,
          [stops, near(skip.x, width < 768 ? 20 : 48), skip.y > 0, skip.front],
          [[...header, ...main, ...footer].map(said), true, true, true],
        );
        await page.goto(origin + path);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        const landed = await at();
        await page.keyboard.press("Tab");
        same(
          `${path} at ${width}px: Enter on it goes past the header`,
          [landed, await at()],
          ["#main", said(main[0])],
        );
        if (id !== "home") {
          // From the contents to the last section, and on from there: to its
          // first link or, where it has none, to the first of the footer.
          const last = articleOf(id, language).sections.at(-1)!;
          const { contents } = aroundOf(id, language);
          const tabTo = async (stop: Stop) => {
            for (let i = 0; i < 20 && (await at()) !== said(stop); i++)
              await page.keyboard.press("Tab");
            const seen = await page.evaluate<string>(stopProbe);
            await page.keyboard.press("Enter");
            return seen;
          };
          if (readerAt(width) !== "wide") await tabTo([contents, "SUMMARY"]);
          const pressed = await tabTo([last.heading, `#${last.id}`]);
          const there = await until(() => page.evaluate<boolean>(arrivedProbe));
          await page.keyboard.press("Tab");
          same(
            `${path} at ${width}px: Enter in the contents goes to the section, and Tab goes on from there`,
            [pressed, page.url(), there, await at()],
            [
              `${last.heading}, ring, in sight`,
              `${origin}${path}#${last.id}`,
              true,
              said([...linksIn(last.body), ...footer][0]),
            ],
          );
        }
        await context.close();
      };
      await sideBySide(deskAndPhone.map((each) => () => byTab(each)));
    });

    /* ---- The demonstration ---- */

    /** From nothing chosen to nothing chosen, with a look at every state. */
    const allRound = async (
      page: Page,
      place: number,
      at: (phase: Phase) => Promise<void>,
    ) => {
      const buttons = page.locator(`${bandSection} button`);
      await at("idle");
      await buttons.nth(place).click();
      await at("picked");
      await buttons.nth(publishing).click();
      await at("busy");
      await page.evaluate(waited);
      await at("live");
      await buttons.nth(skipping).click();
      await at("waiting");
      await page.evaluate(waited);
      await at("read");
      await buttons.nth(skipping).click();
      await at("idle");
    };

    await sideBySide(
      homes.flatMap(({ path, demo }) =>
        places.map(({ city }, place) => () => {
          const label = `${path}, ${city}`;
          return step(label, async () => {
            const { page, context, buttons } = await openDemo(path, {
              height: 1300,
              before: heldWaits,
            });
            const asked: string[] = [];
            page.on("request", (request: { url(): string }) =>
              asked.push(request.url()),
            );
            await page.evaluate(diaryProbe);
            const wrong: unknown[] = [];
            const look = async (state: DemoState) => {
              await rested(page);
              const { spoken } = scene(state, demo);
              // What is said comes a moment after the step, and skipping is
              // silent: give it the time to say something anyway.
              if (spoken === undefined) await settle(200);
              else
                await until(() =>
                  page.evaluate<boolean>(
                    `document.querySelector('${bandSection} [role="status"]').textContent === ${JSON.stringify(spoken)}`,
                  ),
                );
              const seen =
                await page.evaluate<Record<string, unknown>>(bandProbe);
              for (const [what, wanted] of Object.entries(
                bandWanted(state, demo),
              ))
                if (JSON.stringify(seen[what]) !== JSON.stringify(wanted))
                  wrong.push([state.phase, what, { seen: seen[what], wanted }]);
            };
            const at = (phase: Phase) => look(stateOf(phase, place));
            await allRound(page, place, at);
            check(
              `${label}: every state as the tables have it, from nothing chosen to nothing chosen`,
              wrong.length === 0,
              wrong.length ? wrong : "",
            );

            const says = (phase: Phase) =>
              `says: ${scene(stateOf(phase, place), demo).spoken}`;
            const names = placeNames(demo);
            same(
              `${label}: the focus goes along, and each step is said once, but not skipping or starting over`,
              (await page.evaluate<Diary>("window.__diary"))
                .map(([what]) => what)
                .filter((what) => /^(focus|says)/.test(what)),
              [
                ...[`focus: ${names[place]}`, says("picked")],
                ...[`focus: ${demo.buttons.publish}`, says("busy")],
                ...[`focus: ${demo.buttons.skip}`, says("live"), says("read")],
                ...[`focus: ${names[0]}`, "says: "],
              ],
            );
            const kept = await page.evaluate<number>(
              `(async () => localStorage.length + sessionStorage.length + (await indexedDB.databases()).length + (await caches.keys()).length)()`,
            );
            const url = page.url();
            await buttons.nth(place).click();
            await at("picked");
            same(
              `${label}: nothing was asked for and nothing kept`,
              [asked, await context.cookies(), kept, url],
              [[], [], 0, origin + path],
            );
            await page.reload();
            await buttons.first().waitFor();
            await at("idle");
            check(
              `${label}: after a reload nothing is chosen`,
              wrong.length === 0,
              wrong.length ? wrong : "",
            );
            await context.close();
          });
        }),
      ),
    );

    await sideBySide(
      homes.flatMap(({ path, demo }) =>
        [1280, 390].map((width) => () => {
          const label = `${path} at ${width}px by keyboard`;
          return step(label, async () => {
            const { page, context } = await openDemo(path, {
              ...{ width, height: 700 },
            });
            const names = placeNames(demo);
            const [first, , , last] = names;
            const stop = () => page.evaluate<string>(stopProbe);
            for (let i = 0; i < 12 && !(await stop()).startsWith(first); i++)
              await page.keyboard.press("Tab");
            await page.evaluate(diaryProbe);
            await page.evaluate(weekProbe);
            const { publish, busy, published, skip, again } = demo.buttons;
            /** Presses the keys, until the demonstration has got there. */
            const stops: string[] = [];
            const press = async (keys: string[], shows: string) => {
              for (const key of keys) await page.keyboard.press(key);
              await until(() =>
                page.evaluate<boolean>(
                  `[...document.querySelectorAll('${bandSection} button')].slice(${publishing}).map((el) => el.innerText.trim()).join(", ") === ${JSON.stringify(shows)}`,
                ),
              );
              // The ring takes a moment to come.
              await until(async () => (await stop()).includes("ring"), 600);
              stops.push(await stop());
            };
            await press(["Enter"], `${publish}, ${skip}`);
            await settle(200);
            await press(["Tab", "Tab", "Tab", "Space"], `${publish}, ${skip}`);
            await settle(200);
            await press(["Tab"], `${publish}, ${skip}`);
            await press(["Enter"], `${busy}, ${skip}`);
            await press([], `${published}, ${skip}`);
            await settle(200);
            await press(["Space"], `${published}, ${skip}`);
            await press([], `${published}, ${again}`);
            await settle(200);
            await press(["Enter"], `${publish}, ${skip}`);
            await settle(200);
            same(
              `${label}: the focus is where the next thing to press is, with its ring and in sight, and the question again at the end`,
              [
                stops,
                await page.evaluate<boolean>(
                  `(() => { const r = document.getElementById("ask").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`,
                ),
              ],
              [
                [first, last, publish, busy, skip, skip, again, first].map(
                  (name) => `${name}, ring, in sight`,
                ),
                true,
              ],
            );
            const diary = await page.evaluate<Diary>("window.__diary");
            const said = (phase: Phase, place: number) =>
              `says: ${scene(stateOf(phase, place), demo).spoken}`;
            same(
              `${label}: what happens, in this order: a step is said after the focus has moved on`,
              diary.map(([what]) => what),
              [
                ...["click", said("picked", 0)],
                ...names.slice(1).map((name) => `focus: ${name}`),
                ...["click", said("picked", 3)],
                ...[`focus: ${publish}`, "click", `shows: ${busy}, ${skip}`],
                said("busy", 3),
                ...[`focus: ${skip}`, `shows: ${published}, ${skip}`],
                said("live", 3),
                ...["click", `shows: ${published}, ${again}`],
                said("read", 3),
                ...["click", `focus: ${first}`, `shows: ${publish}, ${skip}`],
                "says: ",
              ],
            );
            // Each wait runs from a click to what comes of it.
            const clicks = diary.filter(([what]) => what === "click");
            const [out, visited] = [
              `shows: ${published}, ${skip}`,
              `shows: ${published}, ${again}`,
            ].map((what) => diary.find(([each]) => each === what)?.[1] ?? 0);
            const waits = [out - clicks[2][1], visited - clicks[3][1]];
            check(
              `${label}: publishing takes 0.9 seconds, and so does the week`,
              waits.every((ms) => ms > 890 && ms < 1500),
              waits.map(Math.round),
            );
            // One day after the other: none is ahead of the one before it.
            const week = await page.evaluate<number[][]>("window.__week");
            const full = week.map(
              (days) => days.filter((each) => each === 1).length,
            );
            check(
              `${label}: the seven squares fill one by one`,
              week.length > 10 &&
                week.every((days) =>
                  days.every((each, i) => i === 0 || each <= days[i - 1]),
                ) &&
                full.every((count, i) => i === 0 || count >= full[i - 1]) &&
                full[0] === 0 &&
                full.at(-1) === 7 &&
                new Set(full).size > 4,
              [...new Set(full)].join(),
            );
            await context.close();
          });
        }),
      ),
    );

    const { demo: english } = homes[0];
    const buttonsOf = english.buttons;
    const [firstPlace] = placeNames(english);
    /** What the demonstration has come to: its two buttons, by their names. */
    const shown = (page: Page) =>
      page.evaluate<string>(
        `[...document.querySelectorAll('${bandSection} button')].slice(${publishing}).map((el) => el.innerText.trim()).join(", ")`,
      );
    const comesTo = (page: Page, publish: string, skip: string) =>
      until(async () => (await shown(page)) === `${publish}, ${skip}`);
    const named = (page: Page) =>
      page.evaluate<string>(
        `(document.activeElement === document.body ? "nothing" : document.activeElement.innerText.replace(/\\s+/g, " ").trim())`,
      );
    /** What was shown since the diary was opened. */
    const history = async (page: Page) =>
      (await page.evaluate<Diary>("window.__diary"))
        .map(([what]) => what)
        .filter((what) => what.startsWith("shows"))
        .map((what) => what.slice(7));

    await sideBySide([
      ...["Enter", "Space"].map(
        (key) => () =>
          step(`${key} held down`, async () => {
            const { page, context, buttons } = await openDemo("/");
            await buttons.nth(0).click();
            await buttons.nth(publishing).focus();
            await page.evaluate(diaryProbe);
            // Space presses a button when it is let go.
            if (key === "Space") await page.keyboard.press(key);
            for (let i = 0; i < 45; i++) {
              await page.keyboard.down(key);
              await settle(33);
            }
            await page.keyboard.up(key);
            await settle(200);
            // A week that is passing changes no words for 0.9 s: the button of
            // the next step has to be waiting still.
            const { buttons: now } = await page.evaluate<{ buttons: string[] }>(
              bandProbe,
            );
            const held = [
              await history(page),
              await named(page),
              now[skipping],
            ];
            await page.keyboard.press(key);
            const went = await comesTo(
              page,
              buttonsOf.published,
              buttonsOf.again,
            );
            same(
              `${key} held down publishes, and does not run on through the rest; let go and pressed again, it does`,
              [held, went],
              [
                [
                  [
                    `${buttonsOf.busy}, ${buttonsOf.skip}`,
                    `${buttonsOf.published}, ${buttonsOf.skip}`,
                  ],
                  buttonsOf.skip,
                  `${buttonsOf.skip}, ready, blue`,
                ],
                true,
              ],
            );
            await context.close();
          }),
      ),
      ...[false, true].map(
        (still) => () =>
          step("double clicks", async () => {
            const { page, context, buttons } = await openDemo("/", {
              ...{ still, height: 1300 },
            });
            await page.evaluate(diaryProbe);
            await buttons.nth(1).dblclick();
            await buttons.nth(publishing).dblclick();
            await comesTo(page, buttonsOf.published, buttonsOf.skip);
            await settle(1000);
            await buttons.nth(skipping).dblclick();
            await comesTo(page, buttonsOf.published, buttonsOf.again);
            await settle(1000);
            await buttons.nth(skipping).dblclick();
            await settle(1000);
            same(
              `every click a double one${still ? ", with less motion" : ""}: each goes one step`,
              [await history(page), await named(page)],
              [
                [
                  `${buttonsOf.busy}, ${buttonsOf.skip}`,
                  `${buttonsOf.published}, ${buttonsOf.skip}`,
                  `${buttonsOf.published}, ${buttonsOf.again}`,
                  `${buttonsOf.publish}, ${buttonsOf.skip}`,
                ],
                firstPlace,
              ],
            );
            await context.close();
          }),
      ),
      () =>
        step("clicks at the wrong time", async () => {
          const { page, context, buttons } = await openDemo("/", {
            ...{ height: 1300, before: heldWaits },
          });
          // Everything there is, one after the other, wherever it leads. The
          // buttons stand still, so where they are now is where they will be.
          const spots = await page.evaluate<[number, number][]>(
            `[...document.querySelectorAll('${bandSection} button')].map((el) => { const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })`,
          );
          const pressAll = async (but: number[]) => {
            const before = JSON.stringify(await page.evaluate(bandProbe));
            const at = await named(page);
            for (const [i, [x, y]] of spots.entries())
              if (!but.includes(i)) await page.mouse.click(x, y);
            await settle(200);
            return (
              before === JSON.stringify(await page.evaluate(bandProbe)) &&
              at === (await named(page)) &&
              at
            );
          };
          const seen: unknown[] = [];
          await buttons.nth(0).focus();
          seen.push(await pressAll([0, 1, 2, 3]));
          await buttons.nth(0).click();
          await rested(page);
          seen.push(await pressAll([1, 2, 3, publishing]));
          await buttons.nth(publishing).click();
          await rested(page);
          seen.push(await pressAll([]));
          await page.keyboard.press("Shift+Tab");
          await rested(page);
          same(
            "while publishing, Tab still goes back to the places, and the ring there is as strong as anywhere",
            await page.evaluate<string>(stopProbe),
            `${placeNames(english).at(-1)}, ring, in sight`,
          );
          await page.evaluate(waited);
          await rested(page);
          seen.push(await pressAll([skipping]));
          await buttons.nth(skipping).click();
          await rested(page);
          seen.push(await pressAll([]));
          await page.evaluate(waited);
          await rested(page);
          seen.push(await pressAll([skipping]));
          same(
            "a click on what cannot be pressed now, or on the place that is chosen already, changes nothing and leaves the focus where it is",
            seen,
            [
              ...[firstPlace, firstPlace, buttonsOf.busy],
              ...[buttonsOf.skip, buttonsOf.skip, buttonsOf.again],
            ],
          );
          await context.close();
        }),
      () =>
        step("a visitor who went elsewhere", async () => {
          const { page, context, buttons } = await openDemo("/", {
            ...{ width: 390, before: heldWaits },
          });
          const scrolled = () => page.evaluate<number>("scrollY");
          const seen: unknown[] = [];
          for (const leave of [
            // On a link, or on the page's text, which Safari gives the focus to
            // when a button is clicked, or on nothing.
            `document.querySelector("footer a").focus()`,
            `document.getElementById("main").focus({ preventScroll: true })`,
            "document.activeElement.blur()",
          ]) {
            await buttons.nth(0).click();
            await buttons.nth(publishing).click();
            await page.evaluate(leave);
            await settle(100);
            const before = await scrolled();
            await page.evaluate(waited);
            await comesTo(page, buttonsOf.published, buttonsOf.skip);
            await settle(200);
            seen.push([await named(page), (await scrolled()) === before]);
            await buttons.nth(skipping).click();
            await page.evaluate(waited);
            await buttons.nth(skipping).click();
            await comesTo(page, buttonsOf.publish, buttonsOf.skip);
          }
          same(
            "when publishing ends, a visitor who has gone on to a link keeps the focus; from the page itself it goes to the next button, and the page stays where it is",
            seen,
            [
              ["geofeed/maintain", true],
              [buttonsOf.skip, true],
              [buttonsOf.skip, true],
            ],
          );
          await context.close();
        }),
      ...homes.map(
        ({ path, demo }) =>
          () =>
            step(`${path} translated`, async () => {
              const { page, context } = await openDemo(path, {
                ...{ height: 1300, before: heldWaits },
              });
              const troubles: string[] = [];
              page.on("pageerror", (error: Error) =>
                troubles.push(error.message),
              );
              await page.evaluate(translated);
              let heard = "";
              await allRound(page, 0, async (phase) => {
                const now = scene(stateOf(phase, 0), demo);
                heard = now.spoken ?? heard;
                const wanted = [
                  ...[now.file.says, now.shop.says, heard],
                  ...[now.publish.label, now.skip.label],
                ].map((each) => each && `«${each}»`);
                let seen: string[] = [];
                const right = await until(async () => {
                  seen = await page.evaluate<string[]>(`(() => {
                    const band = document.querySelector('${bandSection}');
                    return [
                      ...[...band.querySelectorAll("ol > li")].slice(1).map((step) => step.children[1]),
                      band.querySelector('[role="status"]'),
                      ...[...band.querySelectorAll("button")].slice(${publishing}),
                    ].map((el) => el.textContent);
                  })()`);
                  return seen.join() === wanted.join();
                });
                if (!right)
                  throw new Error(
                    `${phase}: ${JSON.stringify({ seen, wanted })}`,
                  );
              });
              same(
                `${path}, translated by the browser: every sentence and both buttons change as they should, all the way round, and nothing breaks`,
                troubles,
                [],
              );
              await context.close();
            }),
      ),
      () =>
        step("less motion", async () => {
          const { page, context, buttons } = await openDemo("/", {
            ...{ still: true },
          });
          /** What is there on the next frame, and whether any movement lasts. */
          const next = (button: number) =>
            page.evaluate<[string, boolean]>(`(async () => {
              const buttons = [...document.querySelectorAll('${bandSection} button')];
              buttons[${button}].click();
              await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
              return [
                buttons.slice(${publishing}).map((el) => el.innerText.trim()).join(", "),
                document.getAnimations().some((animation) => animation.effect.getComputedTiming().endTime > 1),
              ];
            })()`);
          const seen = [await next(3), await next(publishing)];
          await comesTo(page, buttonsOf.published, buttonsOf.skip);
          await buttons.nth(skipping).focus();
          seen.push(await next(skipping), await next(skipping));
          same(
            "with less motion nothing slides or fades, and the week is not waited for",
            seen,
            [
              [`${buttonsOf.publish}, ${buttonsOf.skip}`, false],
              [`${buttonsOf.busy}, ${buttonsOf.skip}`, false],
              [`${buttonsOf.published}, ${buttonsOf.again}`, false],
              [`${buttonsOf.publish}, ${buttonsOf.skip}`, false],
            ],
          );
          await context.close();
        }),
    ]);

    /* ---- Widths, themes and languages ---- */

    const paper: Record<string, string> = {};
    const everyLook = <Which extends object>(which: Which[]) =>
      which.flatMap((page) =>
        [1280, 1024, 900, 768, 390, 320].flatMap((width) =>
          [false, true].map((dark) => ({ ...page, width, dark })),
        ),
      );
    /** What a page says and has edges round, and what of it is too faint. */
    const paint = async (page: Page, within: string) => {
      const { words: written, blocks } = await page.evaluate<
        Record<"words" | "blocks", Painted[]>
      >(paintProbe(within));
      return { written, blocks, faint: tooFaint([...written, ...blocks]) };
    };
    const footerStands = ([name, words, links]: Box[], width: number) =>
      width >= 1024
        ? words.x > name.right && links.x > words.right
        : width < 768
          ? words.y >= name.bottom && links.y >= words.bottom
          : words.y >= name.bottom && links.x > words.right;
    /** One row; on a phone two, where there are three languages to choose from. */
    const headerStands = (
      { name, links, words, lines }: Ground["header"],
      id: PublicPageId,
      language: PublicLanguage,
      width: number,
    ) =>
      lines.every((each) => each === 1) &&
      (width < 768 && otherVersions(id, language).around.length > 1
        ? near(links.y, name.bottom) && near(words, 20) && near(name.x, 20)
        : links.x > name.right &&
          near(links.y + links.height / 2, name.y + name.height / 2));
    await sideBySide(
      everyLook(landings).map(
        ({ id, path, language, width, dark }) =>
          () =>
            step(
              `${path} at ${width}px ${dark ? "dark" : "light"}`,
              async () => {
                const { page, context, release } = await open(path, {
                  ...{ width, dark, held: true, before: heldWaits },
                });
                const m = await page.evaluate<Measures>(measureProbe);
                const { written, blocks, faint } = await paint(page, "body");
                assert.equal(await page.evaluate<number>(otherFonts), 1);
                const other = await page.evaluate<Measures>(measureProbe);
                await page.evaluate(ownFonts);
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
                  "the guides: two by two, or one below the other":
                    m.guides.length === guideIds.length &&
                    new Set(m.guides.map((each) => Math.round(each.x))).size ===
                      (phone ? 1 : 2) &&
                    new Set(m.guides.map((each) => Math.round(each.y))).size ===
                      (phone ? 4 : 2),
                  "the header: one row, each link on one line": [
                    m,
                    other,
                  ].every(({ header }) =>
                    headerStands(header, id, language, width),
                  ),
                  "the footer: three columns, two, or one": footerStands(
                    m.footer,
                    width,
                  ),
                  "44px to press on a phone, and no two links share a place":
                    !phone || (m.small.length === 0 && m.crowded.length === 0),
                  "no missing-fact marks or placeholder text": [m, other].every(
                    ({ missingMarks, placeholders }) =>
                      missingMarks.length === 0 && placeholders.length === 0,
                  ),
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

                // The scripts arrive: text becomes buttons, and nothing moves.
                const early = await page.evaluate<string[]>(textsProbe);
                release();
                const buttons = page.locator(`${bandSection} button`);
                await buttons.first().waitFor();
                await rested(page);
                const late = await page.evaluate<string[]>(textsProbe);
                const alive = await page.evaluate<Measures>(measureProbe);
                const rest = ({ small, crowded, ...more }: Measures) =>
                  JSON.stringify([more, phone && [small, crowded]]);
                check(
                  `${path} at ${width}px ${dark ? "dark" : "light"}: when the scripts arrive nothing moves`,
                  early.length > 100 &&
                    early.join() === late.join() &&
                    rest(alive) === rest(m),
                  early.join() === late.join()
                    ? rest(alive) === rest(m)
                      ? early.length
                      : { m, alive }
                    : {
                        early: early.filter((each) => !late.includes(each)),
                        late: late.filter((each) => !early.includes(each)),
                      },
                );

                // The demonstration, place after place, in this machine's letters
                // and in wider ones.
                const fits = async (): Promise<Fit[]> => {
                  const own = await page.evaluate<Fit>(fitProbe);
                  await page.evaluate<number>(otherFonts);
                  const wider = await page.evaluate<Fit>(fitProbe);
                  await page.evaluate(ownFonts);
                  return [own, wider];
                };
                const atFirst = await fits();
                const amiss: unknown[] = [];
                const look = async (at: string) => {
                  await rested(page);
                  (await fits()).forEach(({ still, wrong }, i) => {
                    const where = `${at}${i ? ", wider letters" : ""}`;
                    if (still !== atFirst[i].still)
                      amiss.push({ where, was: atFirst[i].still, is: still });
                    if (wrong.length > 0) amiss.push({ where, wrong });
                  });
                  const { faint } = await paint(page, bandSection);
                  if (faint.length > 0) amiss.push({ at, faint });
                };
                await look("nothing chosen");
                for (const [i, { city }] of places.entries()) {
                  await buttons.nth(i).click();
                  await look(`${city} chosen`);
                  await buttons.nth(publishing).click();
                  await look(`${city} on its way`);
                  await page.evaluate(waited);
                  await look(`${city} published`);
                  await buttons.nth(skipping).click();
                  await look(`${city}, a week goes by`);
                  await page.evaluate(waited);
                  await look(`${city} read`);
                  await buttons.nth(skipping).click();
                }
                await look("nothing chosen again");
                check(
                  `${path} at ${width}px ${dark ? "dark" : "light"}: from state to state nothing moves, everything fits, and what can be pressed is big enough`,
                  amiss.length === 0,
                  amiss.length ? amiss : "",
                );
                await context.close();
              },
            ),
      ),
    );
    await sideBySide(
      everyLook(articles).map(({ id, path, language, width, dark }) => () => {
        const label = `${path} at ${width}px ${dark ? "dark" : "light"}`;
        return step(label, async () => {
          const { page, context, release } = await open(path, {
            ...{ width, dark, held: true },
          });
          const measure = () => page.evaluate<ArticleMeasures>(articleProbe);
          const fold = (open: boolean) =>
            page.evaluate(
              `void (document.querySelector("main details").open = ${open})`,
            );
          const { sections: entries } = articleOf(id, language);
          const m = await measure();
          await fold(true);
          const unfolded = await measure();
          const { written, faint } = await paint(page, "body");
          assert.equal(await page.evaluate<number>(otherFonts), 1);
          const other = await measure();
          await page.evaluate(ownFonts);
          await fold(false);
          const pc = width >= 1024;
          const phone = width < 768;
          const content = Math.min(width - 2 * (phone ? 20 : 48), 1080);
          const left = (width - content) / 2;
          const text = Math.min(680, pc ? content - 300 : content);
          const chinese = language === "zh";
          const guide = isGuide(id);
          const [size, gap] = [phone ? 23 : chinese ? 26 : 27, phone ? 44 : 56];
          const everyMeasure = [m, unfolded, other];
          const wrong = Object.entries({
            "no sideways scroll, nothing past the edge": everyMeasure.every(
              ({ sideways, beyond }) => sideways === 0 && beyond === 0,
            ),
            "the text: 680px at most, beside a margin of 236px and 64px":
              near(m.article.x, pc ? left + 300 : left) &&
              near(m.article.width, text) &&
              near(m.footer[0].x, left),
            "the contents: in that margin, or folded up under the date": pc
              ? m.folded === null &&
                near(m.column?.x ?? 0, left) &&
                near(m.column?.width ?? 0, 236) &&
                near(m.column?.y ?? 0, m.article.y)
              : m.column === null &&
                near(m.folded?.y ?? 0, m.date.bottom + 22) &&
                near(m.folded?.width ?? 0, text) &&
                m.folded?.height === 48,
            "each entry a row of its own, high enough to be pressed":
              m.rows.length === (pc ? entries.length : 0) &&
              unfolded.rows.length === entries.length &&
              unfolded.rows.every(({ height }) =>
                pc ? [35, 56].includes(height) : height >= 44,
              ),
            "the way back over the contents, or over the title":
              near(m.back.x, left) &&
              m.back.bottom <= (pc ? m.rows[0].y : m.h1.y),
            "the title's size, in no more lines than it needs":
              m.h1.size === (phone ? 34 : chinese ? 46 : 48) &&
              m.h1.lines <= (width < 390 ? 4 : phone ? 3 : 2),
            "the opening and the date under it":
              m.lead.size === (phone ? 18.5 : 21) &&
              near(m.lead.y - m.h1.bottom, phone ? 16 : 22) &&
              m.date.size === 14 &&
              near(m.date.y - m.lead.bottom, 18),
            "the text's size and the headings', with room over each":
              m.text === (phone ? 16 : 17) &&
              m.headings.length === entries.length + (guide ? 1 : 0) &&
              m.headings.every(
                (each, i) => each.size === (i < entries.length ? size : 17),
              ) &&
              m.gaps.every((each, i) =>
                near(each, i < entries.length - 1 ? gap : 60),
              ),
            "no title or heading breaks inside a Chinese word":
              !chinese || everyMeasure.every(({ torn }) => torn.length === 0),
            "every line of a file or a record fits its sheet, and breaks well":
              everyMeasure.every(({ cut }) => cut.length === 0),
            "a table's names beside what belongs to them, or over it":
              m.pairs.every(([name, more]) =>
                phone
                  ? more.y >= name.bottom && near(more.x, name.x)
                  : near((more.width / name.width) * 10, 19, 0.1) &&
                    more.x > name.right,
              ),
            "in a guide the sign-up button, across the box on a phone": guide
              ? m.signUp?.height === (phone ? 48 : 44) &&
                (!phone || near(m.signUp.width, text - 40))
              : m.signUp === null,
            "and the other guides, one below the other":
              m.guides.length === (guide ? guideIds.length - 1 : 0) &&
              m.guides.every(
                (each, i) => i === 0 || near(each.y, m.guides[i - 1].bottom),
              ),
            "no missing-fact marks or placeholder text": everyMeasure.every(
              ({ missingMarks, placeholders }) =>
                missingMarks.length === 0 && placeholders.length === 0,
            ),
            "the header: one row, or two on a phone with a third language":
              everyMeasure.every(({ header }) =>
                headerStands(header, id, language, width),
              ),
            "the footer: three columns, two, or one": footerStands(
              m.footer,
              width,
            ),
            "44px to press on a phone, and no two links share a place":
              !phone ||
              [m, unfolded].every(
                ({ small, crowded }) =>
                  small.length === 0 && crowded.length === 0,
              ),
            "the device's theme": m.dark === dark,
            "every word 4.5:1 on its ground":
              written.length > 50 && faint.length === 0,
          })
            .filter(([, ok]) => !ok)
            .map(([name]) => name);
          paper[String(dark)] ??= m.paper;
          check(
            `${label}: as the design has it`,
            wrong.length === 0 && m.paper === paper[String(dark)],
            wrong.length
              ? { wrong, faint, m, unfolded, other }
              : `${id}: ${m.h1.lines} and ${other.h1.lines} lines, ${written.length} pieces of text`,
          );

          // The scripts arrive: an entry is marked, and nothing moves.
          const early = await page.evaluate<string[]>(textsProbe);
          release();
          const alive = await until(() =>
            page.evaluate<boolean>(
              `Object.keys(document.querySelector("main nav > ol")).some((key) => key.startsWith("__react"))`,
            ),
          );
          const marked = async () =>
            (await page.evaluate<Reading>(contentsProbe)).at;
          if (pc) await until(async () => (await marked()) !== "");
          await rested(page);
          const late = await page.evaluate<string[]>(textsProbe);
          same(
            `${label}: when the scripts arrive nothing moves${pc ? ", and the first section is marked" : ""}`,
            [
              alive,
              early.length > 50,
              early.filter((each) => !late.includes(each)),
              late.filter((each) => !early.includes(each)),
              await marked(),
              (await paint(page, "main nav")).faint,
            ],
            [true, true, [], [], pc ? entries[0].id : "", []],
          );
          await context.close();
        });
      }),
    );

    await step("very wide windows", async () => {
      const seen = [];
      for (const { path } of landings)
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
      const { page, context } = await open(guides[0].path, { width: 3840 });
      const m = await page.evaluate<ArticleMeasures>(articleProbe);
      same(
        "and a guide stands in the middle, no wider than elsewhere",
        [m.sideways, m.column?.x, m.article.x, m.article.width],
        [0, (3840 - 1080) / 2, (3840 - 1080) / 2 + 300, 680],
      );
      await context.close();
    });

    await step("the theme from the first frame", async () => {
      // The two papers are known from the looks, unless ONLY has left those out.
      for (const dark of [true, false])
        if (!paper[String(dark)]) {
          const { page, context } = await open("/", { dark });
          paper[String(dark)] = await page.evaluate<string>(
            "getComputedStyle(document.body).backgroundColor",
          );
          await context.close();
        }
      const remember = (choice: string) =>
        `try { localStorage.setItem("ledger:theme", "${choice}"); } catch {}`;
      const chosen: [label: string, dark: boolean, before: string][] = [
        ["the device is dark", true, ""],
        ["Dark was chosen here", false, remember("dark")],
        ["Light was chosen here", true, remember("light")],
      ];
      const looks = async (paths: string[]) => {
        const seen = Object.fromEntries(
          chosen.map(([label]) => [label, [...paths]]),
        );
        await sideBySide(
          chosen.flatMap(([label, dark, before]) =>
            paths.map((path, i) => async () => {
              const { page, context } = await open(path, {
                dark,
                before: before + framesTrace,
              });
              await until(() =>
                page.evaluate<boolean>("window.__frames.length >= 30"),
              );
              const frames = await page.evaluate<string[]>("window.__frames");
              const wanted = paper[String(label !== "Light was chosen here")];
              if (frames.length < 30 || frames.some((each) => each !== wanted))
                seen[label][i] += `: ${[...new Set(frames)].join(" then ")}`;
              await context.close();
            }),
          ),
        );
        return seen;
      };
      const all = (paths: string[]) =>
        Object.fromEntries(chosen.map(([label]) => [label, paths]));
      const there = [
        ...["/", "/zh", "/ms/privacy", guides[0].path, "/no-such-page"],
      ];
      same(
        "the first frame already has the device's theme, or the one chosen in this browser",
        await looks(there),
        all(there),
      );
      await put(false);
      const elsewhere = ["/zh", "/ms/privacy"];
      same(
        "and so have the other languages while they are closed, which the browser draws by itself",
        await looks(elsewhere),
        all(elsewhere),
      );
      await put(true);
    });

    /* ---- The contents of an article ---- */

    const reading = (page: Page) => page.evaluate<Reading>(contentsProbe);
    /** An article whose contents have begun to follow whoever reads it. */
    const openArticle = async (
      path: string,
      options: Parameters<typeof open>[1] = {},
    ) => {
      const opened = await open(path, options);
      const following = await until(
        async () => (await reading(opened.page)).at !== "",
      );
      assert.ok(following, `${path}: its contents never followed`);
      await opened.page.evaluate("void (window.__document = true)");
      return opened;
    };
    /** Once nothing scrolls, slides or fades any more. */
    const atRest = async (page: Page) => {
      await page.evaluate(`new Promise((done) => {
        let [last, still] = [scrollY, 0];
        const look = () => {
          still = scrollY === last ? still + 1 : 0;
          last = scrollY;
          still > 9 ? done() : requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      })`);
      await rested(page);
      return reading(page);
    };
    const entry = (page: Page, id: string) =>
      page.locator(`main nav > ol a[href="#${id}"]`);
    /** Once the section is there that an entry leads to. */
    const arrivedAt = async (page: Page, id: string) => {
      await until(
        async () =>
          page.url().endsWith(`#${id}`) &&
          (await page.evaluate<boolean>(arrivedProbe)),
      );
      return atRest(page);
    };
    const pressEntry = async (page: Page, id: string) => {
      await entry(page, id).click();
      return arrivedAt(page, id);
    };
    /** The reader's own wheel, over the text. */
    const wheel = async (page: Page, by: number) => {
      await page.mouse.move(700, 400);
      const { scrolled } = await reading(page);
      await page.mouse.wheel(0, by);
      await until(async () => (await reading(page)).scrolled !== scrolled);
      return atRest(page);
    };
    const entriesOf = (id: ArticleId, language: PublicLanguage) =>
      articleOf(id, language).sections.map((each) => each.id);
    /*
     * Reads from the top to the end and back up, a few lines at a time: which
     * entries were marked, one after the other, whether the wash was behind each
     * of them, and where the list stood once it no longer went along, up to where
     * the text ends beside it.
     */
    const readThrough = (page: Page) =>
      page.evaluate<{ down: string[]; up: string[]; amiss: unknown[] }>(
        `(async () => {
          const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          const list = document.querySelector("main nav > ol");
          const nav = list.parentElement;
          scrollTo(0, 0);
          await frame();
          const from = nav.parentElement.getBoundingClientRect().y - 32;
          const till = document.querySelector("article").getBoundingClientRect().bottom - nav.parentElement.offsetHeight - 32;
          const end = document.documentElement.scrollHeight - innerHeight;
          const ways = { down: [], up: [] };
          const amiss = [];
          const stands = [];
          const entries = [...list.querySelectorAll("a")];
          const marked = () => entries.filter((each) => each.hasAttribute("aria-current")).map((each) => each.hash.slice(1)).join();
          // Where the page stands by the rule: a busy browser may take some frames to mark it.
          const read = () => {
            const line = innerHeight / 3 * (1 + 2 * Math.max(0, 1 - (end - scrollY) / Math.min(innerHeight, end)));
            const at = entries.findLast(({ hash }) => document.getElementById(hash.slice(1)).getBoundingClientRect().y <= line);
            return (at ?? entries[0]).hash.slice(1);
          };
          const at = async (y, way) => {
            scrollTo(0, y);
            await frame();
            for (let i = 0; i < 10 && marked() !== read(); i++) await frame();
            const id = marked();
            if (id !== way.at(-1)) way.push(id);
            if (location.hash) amiss.push(["the URL", location.hash]);
            if (y > from && y < Math.min(till, end)) stands.push(Math.round(nav.getBoundingClientRect().y));
          };
          for (let y = 0; y < end + 45; y += 45) await at(y, ways.down);
          // No further at a time: the shortest section is a heading and one line.
          for (let y = end; y > -60; y -= 60) await at(Math.max(y, 0), ways.up);
          if (new Set(stands).size !== 1) amiss.push(["the list", [...new Set(stands)]]);
          return { ...ways, amiss };
        })()`,
      );

    /** Sections so short that the reading rule alone would be in the next. */
    const held: string[] = [];
    const wrongCountry = (language: PublicLanguage) =>
      pageVersion("ip-wrong-country", language).path;
    const format = (language: PublicLanguage) =>
      pageVersion("geofeed-format", language).path;
    // A laptop, and a large tablet held upright: there the reading rule alone
    // would leave most of the sections pressed for the next one.
    const wideWindows = [
      { width: 1280, height: 900 },
      { width: 1024, height: 1366 },
    ];
    await sideBySide([
      ...articles.flatMap(({ id, path, language }) =>
        wideWindows.map((window) => () => {
          const label = `${path} at ${window.width}px`;
          return step(`${label}, its contents`, async () => {
            const all = entriesOf(id, language);
            const { page, context } = await openArticle(path, {
              ...{ ...window, still: true },
            });
            same(
              `${label}, read to the end and back up: every section is marked in its turn, the last ones too, beside a list that stays, and the URL never changes`,
              await readThrough(page),
              { down: all, up: [...all].reverse(), amiss: [] },
            );
            // Short sections too, where a reader would soon be in the next one.
            const wrong: unknown[] = [];
            for (const id of all) {
              const seen = await pressEntry(page, id);
              if (seen.third !== id) held.push(`${label}, ${id}`);
              if (
                seen.at !== id ||
                !seen.washed ||
                seen.hash !== id ||
                (seen.off ?? 9) > 1 ||
                !seen.kept
              )
                wrong.push([id, seen]);
            }
            check(
              `${label}: every entry leads to its section, 32px under the window's top, and is marked while the reader stays there`,
              wrong.length === 0,
              wrong.length ? wrong : "",
            );
            await context.close();
          });
        }),
      ),

      ...pageVersions("ip-wrong-country").flatMap(({ path, language }) => {
        return [
          () =>
            step(`${path}, presses`, async () => {
              const { page, context } = await openArticle(path);
              await page.evaluate(slideTrace);
              const presses: unknown[] = [];
              for (const id of ["wait", "limits", "who", "sources", "fix"]) {
                await page.evaluate(wayTrace);
                await entry(page, id).click();
                const now = await reading(page);
                const there = await arrivedAt(page, id);
                const way = await page.evaluate<Way>("window.__way");
                const marks = way.map(([at]) => at);
                const places = new Set(way.map(([, scrolled]) => scrolled));
                presses.push([
                  [id, now.at, now.hash],
                  marks.filter((at, i) => at !== marks[i - 1]),
                  await page.evaluate("window.__slides.splice(0)"),
                  // Somewhere between the two ends, however few frames a busy
                  // machine draws on the way.
                  places.size > 2,
                  [there.at, there.washed, there.off, there.smooth],
                ]);
              }
              const wanted = ["wait", "limits", "who", "sources", "fix"].map(
                (id, i, all) => [
                  [id, id, id],
                  [i ? all[i - 1] : "who", id],
                  ["transform 0.2s"],
                  true,
                  [id, true, 0, ""],
                ],
              );
              same(
                `${path}: a press marks its entry at once, the wash slides there in 200ms, and the page glides after it with nothing else marked on the way`,
                presses,
                wanted,
              );
              // Whoever reads on is followed again.
              const on = [await wheel(page, 260), await wheel(page, 260)];
              same(
                `${path}: until the reader scrolls on`,
                on.map(({ at, hash, washed }) => [at, hash, washed]),
                on.map(({ third }) => [third, "fix", true]),
              );
              check(
                `${path}: and has come to another section by then`,
                on[1].at !== "fix",
                on[1].at,
              );
              await context.close();
            }),
          () =>
            step(`${path}, a double click`, async () => {
              const { page, context } = await openArticle(path);
              // At the top of the page the list goes up a little before it
              // stays, so the second click finds another entry in its place.
              const place = await entry(page, "wait").boundingBox();
              assert.ok(place);
              await page.mouse.click(place.x + 20, place.y + 10);
              await until(async () => (await reading(page)).scrolled > 150);
              await page.mouse.down({ clickCount: 2 });
              await page.mouse.up({ clickCount: 2 });
              const { at, hash, off } = await arrivedAt(page, "wait");
              const under = await page.evaluate<string>(
                `document.elementFromPoint(${place.x + 20}, ${place.y + 10}).closest("a")?.hash ?? ""`,
              );
              same(
                `${path}: the second half of a double click is no press, though another entry is under it by then`,
                [at, hash, off, under !== "#wait"],
                ["wait", "wait", 0, true],
              );
              await context.close();
            }),
          // The section about postal codes is so short that the reading rule
          // alone would already be in the next one: a press that is let go too
          // early shows there.
          () =>
            step(`${format(language)}, presses that go on`, async () => {
              const short = "postal-code";
              /** Presses this key again and again until the page rests. */
              const hold = async (page: Page, key: string) => {
                let there = false;
                const arrival = arrivedAt(page, short).finally(() => {
                  there = true;
                });
                while (!there) {
                  await page.keyboard.down(key);
                  await settle(33);
                }
                await page.keyboard.up(key);
                return arrival;
              };
              const presses: ((page: Page) => Promise<Reading>)[] = [
                async (page) => {
                  await entry(page, short).dblclick();
                  return arrivedAt(page, short);
                },
                async (page) => {
                  await entry(page, short).focus();
                  return hold(page, "Enter");
                },
                async (page) => {
                  await entry(page, short).click();
                  return hold(page, "Shift");
                },
              ];
              const seen = [];
              for (const press of presses) {
                const { page, context } = await openArticle(format(language));
                await page.evaluate(wayTrace);
                const { at, washed, off, third } = await press(page);
                const way = await page.evaluate<Way>("window.__way");
                const marks = way.map(([at]) => at);
                seen.push([
                  marks.filter((at, i) => at !== marks[i - 1]),
                  [at, washed, off, third !== short],
                ]);
                await context.close();
              }
              const [first] = entriesOf("geofeed-format", language);
              same(
                `${format(language)}: a double click, Enter held down and Shift on the way: nothing but the entry pressed is marked until the page rests, and it still is then`,
                seen,
                presses.map(() => [
                  [first, short],
                  [short, true, 0, true],
                ]),
              );
              // Tab is the reader's own: it takes the page on to the next link.
              // Now and then WebKit's glide has the last word instead, and the
              // page rests at the section pressed after all: then once more.
              const tabOnTheWay = async () => {
                const { page, context } = await openArticle(format(language));
                await entry(page, "lines").focus();
                await page.keyboard.press("Enter");
                await until(async () => (await reading(page)).scrolled > 150);
                await page.keyboard.press("Tab");
                const there = await atRest(page);
                await context.close();
                return there;
              };
              let on = await tabOnTheWay();
              for (let i = 0; on.third === "lines" && i < 4; i++)
                on = await tabOnTheWay();
              same(
                `${format(language)}: Tab on the way takes the page to the next link, and the list goes along`,
                [on.at, on.washed, on.at !== "lines"],
                [on.read, true, true],
              );
            }),
          () =>
            step(`${path}, Back and Forward`, async () => {
              const { page, context } = await openArticle(path);
              const shown = ({ at, washed, hash, scrolled, kept }: Reading) => [
                ...[at, washed, hash, scrolled, kept],
              ];
              const go = async (way: "goBack" | "goForward", to: Reading) => {
                await page[way]();
                await until(
                  async () => (await reading(page)).scrolled === to.scrolled,
                );
                return shown(await atRest(page));
              };
              const start = await wheel(page, 700);
              const limits = await pressEntry(page, "limits");
              const fix = await pressEntry(page, "fix");
              const on = await wheel(page, 300);
              same(
                `${path}: Back and Forward bring back the place, the URL and the marked section, in the same document`,
                [
                  await go("goBack", limits),
                  await go("goBack", start),
                  await go("goForward", limits),
                  await go("goForward", on),
                  await go("goBack", limits),
                  await go("goBack", start),
                ],
                [limits, start, limits, on, limits, start].map(shown),
              );
              check(
                `${path}: the reader was somewhere in the text, and the places were not the same`,
                start.scrolled > 0 &&
                  start.hash === "" &&
                  new Set(
                    [start, limits, fix, on].map(({ scrolled }) => scrolled),
                  ).size === 4,
                [start, limits, fix, on],
              );
              await context.close();
            }),
          () =>
            step(`${path}, opened at a section`, async () => {
              const seen = [];
              for (const id of ["wait", "sources", "x"]) {
                const { page, context } = await open(`${path}#${id}`, {
                  before: wayTrace,
                });
                await until(async () => (await reading(page)).at !== "");
                const first = await atRest(page);
                await page.reload();
                await until(async () => (await reading(page)).at !== "");
                const again = await atRest(page);
                const way = await page.evaluate<Way>("window.__way");
                const marks = new Set(way.map(([at]) => at).filter(Boolean));
                seen.push([
                  ...[first, again].map(({ at, washed, off }) =>
                    [at, washed, id === "x" ? first.scrolled : off].join(),
                  ),
                  [...marks].join(),
                ]);
                await context.close();
              }
              same(
                `${path} opened with a section in its URL: there from the start and marked, also after a reload; with one it does not have, at the top`,
                seen,
                [
                  ["wait,true,0", "wait,true,0", "wait"],
                  ["sources,true,0", "sources,true,0", "sources"],
                  ["who,true,0", "who,true,0", "who"],
                ],
              );
              // The landing page's own link to it.
              const { page, context } = await open(
                pageVersion("home", language).path,
              );
              await page
                .getByRole("link", {
                  name: wordsIn(language).home.rows.decide.wait,
                  exact: true,
                })
                .click();
              await page.waitForURL(`${origin}${path}#wait`);
              await until(async () => (await reading(page)).at === "wait");
              const { at, off } = await atRest(page);
              same(
                `${path}: the same for whoever comes from the landing page`,
                [at, off],
                ["wait", 0],
              );
              await context.close();
            }),
          () =>
            step(`${path}, translated`, async () => {
              const { page, context } = await openArticle(path, {
                still: true,
              });
              await page.evaluate(translated);
              const all = entriesOf("ip-wrong-country", language);
              const read = await readThrough(page);
              const pressed = await pressEntry(page, "limits");
              same(
                `${path}, translated by the browser: the contents follow as before, and the wash fits the new words`,
                [
                  read,
                  [pressed.at, pressed.washed, pressed.off],
                  await page.evaluate<boolean>(
                    `[...document.querySelectorAll("main nav > ol a")].every((a) => a.querySelector("font font")?.textContent.startsWith("«"))`,
                  ),
                ],
                [
                  { down: all, up: [...all].reverse(), amiss: [] },
                  ["limits", true, 0],
                  true,
                ],
              );
              await context.close();
            }),
        ];
      }),

      () =>
        step("contents in a low window", async () => {
          const seen = [];
          for (const { path } of articles)
            for (const height of [619, 620]) {
              const { page, context } = await openArticle(path, {
                ...{ width: 1024, height, still: true },
              });
              await page.evaluate<number>(otherFonts);
              const before = await atRest(page);
              await page.evaluate("scrollTo(0, 900)");
              const after = await atRest(page);
              seen.push([
                path,
                height,
                after.list === before.list - 900
                  ? "goes along"
                  : after.list > 0 && after.foot <= height
                    ? "stays, whole"
                    : after,
              ]);
              await context.close();
            }
          same(
            "a window under 620px high lets the contents scroll away; from there up they stay, and the longest fit",
            seen,
            articles.flatMap(({ path }) => [
              [path, 619, "goes along"],
              [path, 620, "stays, whole"],
            ]),
          );
        }),
      () =>
        step("contents with larger letters", async () => {
          const { page, context } = await open(`${format("en")}#postal-code`, {
            before: largerLetters,
          });
          await until(async () => (await reading(page)).at !== "");
          const opened = await atRest(page);
          await page.evaluate(
            "scrollTo(0, document.documentElement.scrollHeight)",
          );
          const end = await atRest(page);
          const pressed = await pressEntry(page, "postal-code");
          same(
            "with letters of 20px a heading still comes to rest 32px under the window's top, opened with its section or pressed from the end, and its entry is marked",
            [
              await page.evaluate<string>(
                "getComputedStyle(document.documentElement).fontSize",
              ),
              [opened.at, opened.washed, opened.off],
              end.at,
              [pressed.at, pressed.washed, pressed.off],
            ],
            [
              "20px",
              ["postal-code", true, 0],
              "sources",
              ["postal-code", true, 0],
            ],
          );
          await context.close();
        }),
      () =>
        step("contents with less motion", async () => {
          const { page, context } = await openArticle(wrongCountry("en"), {
            still: true,
          });
          const seen = await page.evaluate<unknown[]>(`(async () => {
            const seen = [];
            for (const id of ["wait", "who"]) {
              document.querySelector('main nav > ol a[href="#' + id + '"]').click();
              await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
              seen.push([
                document.querySelector("main nav [aria-current]").hash,
                Math.abs(document.getElementById(id).getBoundingClientRect().y - 32) < 1,
                document.getAnimations().some((animation) => animation.effect.getComputedTiming().endTime > 1),
              ]);
            }
            return seen;
          })()`);
          same(
            "with less motion the section is there at once, and so is the wash",
            seen,
            [
              ["#wait", true, false],
              ["#who", true, false],
            ],
          );
          await context.close();
        }),
      () =>
        step("contents in a window that changes", async () => {
          const { page, context } = await openArticle(wrongCountry("en"), {
            still: true,
          });
          await page.setViewportSize({ width: 900, height: 900 });
          await page.evaluate("scrollTo(0, 2200)");
          await atRest(page);
          await page.setViewportSize({ width: 1280, height: 900 });
          await until(async () => (await reading(page)).washed);
          const wide = await atRest(page);
          same(
            "made narrow and wide again, the contents know where the reader is",
            [wide.at === wide.third, wide.at !== "who", wide.washed],
            [true, true, true],
          );
          await context.close();
        }),
      () =>
        step("contents opened elsewhere", async () => {
          const { page, context } = await openArticle(wrongCountry("en"));
          await entry(page, "wait").click({ modifiers: ["ControlOrMeta"] });
          await until(async () => context.pages().length === 2);
          const [, other] = context.pages();
          await other.waitForURL(`${origin}${wrongCountry("en")}#wait`);
          const { at, hash, scrolled } = await atRest(page);
          same(
            "an entry opened in a new tab leaves this one as it was",
            [context.pages().length, at, hash, scrolled],
            [2, "who", "", 0],
          );
          await context.close();
        }),
      ...articles.flatMap(({ id, path, language }) =>
        [900, 390].map((width) => () => {
          const label = `${path} at ${width}px, folded contents`;
          return step(label, async () => {
            const { page, context } = await open(path, { width });
            const all = entriesOf(id, language);
            const summary = page.locator("main summary");
            const shown = () =>
              page.evaluate<number>(
                `[...document.querySelectorAll("main details a")].filter((a) => a.checkVisibility()).length`,
              );
            const closedAt = await shown();
            await summary.click();
            const seen: unknown[] = [];
            for (const [i, id] of all.entries()) {
              if (i > 0) await page.evaluate("scrollTo(0, 0)");
              await page.locator(`main details a[href="#${id}"]`).click();
              await until(
                async () =>
                  page.url().endsWith(`#${id}`) &&
                  (await page.evaluate<boolean>(arrivedProbe)),
              );
              seen.push([
                page.url().replace(origin + path, ""),
                await page.evaluate<boolean>(arrivedProbe),
                ((await summary.boundingBox())?.y ?? 0) < 0,
              ]);
            }
            await page.goBack();
            const back = await until(async () =>
              page.url().endsWith(`#${all.at(-2)}`),
            );
            same(
              `${label}: one line that unfolds, each entry leads to its section, nothing is marked and nothing stays in view`,
              [
                closedAt,
                await shown(),
                seen,
                back,
                await page.evaluate<number>(
                  `document.querySelectorAll("main [aria-current], main nav > span").length`,
                ),
              ],
              [0, all.length, all.map((id) => [`#${id}`, true, true]), true, 0],
            );
            await summary.click();
            same(`${label}: and folds up again`, await shown(), 0);
            await context.close();
          });
        }),
      ),
    ]);

    if (!only)
      check(
        "some of the sections pressed are so short that only the press marks them",
        held.length > 0,
        held,
      );

    /* ---- Beside the application ---- */

    await step("the register page", async () => {
      const { says, links } = noteWanted(origin);
      const strange = { host: "somebody-elses.example" };
      const register = [
        await read(registerPath),
        await read(registerPath, strange),
      ];
      same(
        "the register page says what an account accepts, in its first HTML, with links to this site's own pages under any Host",
        register.map(({ status, body }) => [
          status,
          textOf(body).includes(says),
          linksOf(body),
        ]),
        register.map(() => [200, true, links]),
      );
      const others = [
        "/identity/login",
        "/identity/login?mode=request-reset",
        "/identity/login?mode=resend-verification",
        "/identity/login?mode=reset-password",
        "/identity/login?mode=verify-email",
        "/identity/mfa",
      ];
      same(
        "no other of these sentences has that line",
        await Promise.all(
          others.map(async (path) => {
            const { status, body } = await read(
              path,
              path.endsWith("/mfa") ? cookie(halfway) : {},
            );
            return [path, status, textOf(body).includes(says)];
          }),
        ),
        others.map((path) => [path, 200, false]),
      );

      // Until React has taken a page over, a press does nothing, and a text that
      // is translated meanwhile makes it draw all of the page again. The two
      // flags are those of `translated.cjs`: not there yet, not taken over yet.
      const usable = (page: Page, field: string) =>
        until(() =>
          page.evaluate<boolean>(`(() => {
            const el = document.querySelector("${field}");
            const mark = Object.keys(el).find((key) => key.startsWith("__reactFiber$"));
            for (let at = el[mark]; at && !at.alternate; at = at.return)
              if (at.flags & (2 | 4096)) return false;
            return Boolean(mark);
          })()`),
        );
      const note = (page: Page) => page.evaluate<Note | null>(noteProbe);
      const press = (page: Page, name: string) =>
        page.getByRole("button", { name, exact: true }).click();
      const newcomer = "somebody.new@example.test";
      const { page, context } = await open("/identity/login");
      await usable(page, "#login-email");
      await page.evaluate("void (window.__document = true)");
      const atSignIn = await note(page);
      await press(page, "Create account");
      await page.locator("#auth-email").fill(newcomer);
      await page.locator("#auth-password").fill(password);
      const here = await note(page);
      same(
        "from sign-in Create account brings it, too, as the last line of all",
        [atSignIn, here?.says, here?.links, here?.last],
        [null, says, links, true],
      );
      const opened = [];
      for (const [name, href] of links) {
        await page.getByRole("link", { name, exact: true }).click();
        await until(async () => context.pages().length === 2);
        const [, beside] = context.pages();
        await beside.waitForURL(href);
        opened.push([
          await beside.locator("h1").innerText(),
          await page.locator("#auth-email").inputValue(),
          await page.locator("#auth-password").inputValue(),
          await page.evaluate("window.__document === true"),
        ]);
        await beside.close();
      }
      same(
        "each link opens beside the form, in a new tab, and what has been typed stays",
        opened,
        (["terms", "privacy"] as const).map((id) => [
          pageVersion(id, "en").heading,
          ...[newcomer, password, true],
        ]),
      );
      await page.locator("#auth-password").focus();
      await page.keyboard.press("Enter");
      await until(async () => (await page.locator("main form").count()) === 0);
      const sent = await note(page);
      const { rows } = await db.query(
        "SELECT status FROM users WHERE email = $1",
        [newcomer],
      );
      await press(page, "Back to sign in");
      await page.locator("#login-email").waitFor();
      same(
        "it is still there once the form has been sent, and gone again at sign-in",
        [rows.length, sent?.says, sent?.last, await note(page)],
        [1, says, true, null],
      );
      await context.close();

      await sideBySide(
        [1280, 390].map((width) => async () => {
          const { page, context } = await open(registerPath, { width });
          await usable(page, "#auth-email");
          await page
            .getByRole("button", { name: "Back to sign in", exact: true })
            .focus();
          const stops: string[] = [];
          for (const [name] of links) {
            await page.keyboard.press("Tab");
            const wanted = `${name}, ring, in sight`;
            const stop = () => page.evaluate<string>(stopProbe);
            await until(async () => (await stop()) === wanted, 600);
            stops.push(await stop());
          }
          same(
            `the register page at ${width}px by Tab: its links are the last two stops, each with the ring`,
            stops,
            links.map(([name]) => `${name}, ring, in sight`),
          );
          await context.close();
        }),
      );
      await sideBySide(
        everyLook([{ path: registerPath }]).map(
          ({ path, width, dark }) =>
            async () => {
              const { page, context } = await open(path, { width, dark });
              const own = await note(page);
              const { written, faint } = await paint(page, "main p:has(> a)");
              assert.equal(await page.evaluate<number>(otherFonts), 1);
              const wider = await note(page);
              const phone = width < 768;
              const wanted = {
                ...{ says, links, last: true, gap: phone ? 22 : 14, size: 13 },
                ...{ set: phone ? "start" : "center", torn: 0, sideways: 0 },
              };
              same(
                `the register page at ${width}px ${dark ? "dark" : "light"}: the line as the design has it, in wider letters too`,
                [own, wider, written.length, faint],
                [wanted, wanted, 5, []],
              );
              await context.close();
            },
        ),
      );
      await sideBySide(
        [320, 390, 768, 800].map((width) => async () => {
          const { page, context } = await open(registerPath, { width });
          await usable(page, "#auth-password");
          await page.locator("#auth-password").fill("x".repeat(40));
          same(
            `the register page at ${width}px with 40 characters in the password: it does not scroll sideways, and the arrow is inside its margin`,
            await page.evaluate<unknown[]>(`(() => {
              window.scrollTo({ left: 9999, behavior: "instant" });
              const arrow = document.querySelector('main button[type="submit"]');
              const line = arrow.closest("p").getBoundingClientRect();
              return [scrollX, arrow.getBoundingClientRect().right <= line.right + 0.5];
            })()`),
            [0, true],
          );
          await context.close();
        }),
      );
      const phone = await open(registerPath, { width: 767 });
      const seen = [
        await phone.page.evaluate<{ lines: number[]; amiss: unknown[] }>(
          noteOnPhones,
        ),
      ];
      await phone.page.evaluate<number>(otherFonts);
      seen.push(await phone.page.evaluate(noteOnPhones));
      check(
        "in a window of any width from 320 to 767px, in wider letters too, both links are 44px to a finger and neither is in the other's way",
        seen.every(
          ({ lines, amiss }) => lines.length > 1 && amiss.length === 0,
        ),
        seen,
      );
      await phone.context.close();

      const abroad = await open("/identity/login");
      await usable(abroad.page, "#login-email");
      await abroad.page.evaluate(translated);
      await press(abroad.page, "«Create account»");
      const whole = await until(() =>
        abroad.page.evaluate<boolean>(`(() => {
          const pieces = document.createTreeWalker(document.querySelector('${noteLinks}').closest("p"), NodeFilter.SHOW_TEXT);
          let count = 0;
          while (pieces.nextNode()) {
            const { data } = pieces.currentNode;
            if (!data.trim()) continue;
            if (!data.startsWith("«")) return false;
            count += 1;
          }
          return count === 7;
        })()`),
      );
      await press(abroad.page, "«Back to sign in»");
      await abroad.page.locator("#login-email").waitFor();
      same(
        "translated by the browser, all of the line is, and it comes and goes as before",
        [whole, await note(abroad.page)],
        [true, null],
      );
      await abroad.context.close();
    });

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
        .getByRole("link", { name: frames.en.signIn, exact: true })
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
      check(
        "the second step of signing in has nothing to accept either",
        (await page.locator(noteLinks).count()) === 0,
      );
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
      const [robots, sitemap, register] = [
        await read("/robots.txt"),
        await read("/sitemap.xml"),
        await read(registerPath),
      ];
      same(
        "the same build under another origin writes that one in every URL, and changes nothing else",
        [
          seen,
          robots.body.match(/https:\/\/\S+/g),
          sitemap.body.match(/(?<=<loc>)[^<]+/g),
          linksOf(register.body),
        ],
        [
          pages.map(() => true),
          [`${moved}/sitemap.xml`],
          pages.map(({ path }) => siteUrl(moved, path)),
          noteWanted(moved).links,
        ],
      );
    });

    // Both come from the steps in which the switch cannot be written or read.
    if (!only)
      same(
        "the site logged its faults by their class, and nothing else",
        [...new Set(logLines())].sort(),
        ["[public pages settings] request failed (42P01)", unreadableLine],
      );
    same(
      "no page asked another site for anything, but for the links followed above",
      [...elsewhere].sort(),
      [...left].sort(),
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
