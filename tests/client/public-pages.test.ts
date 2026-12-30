import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createSwitchGate,
  isSwitchChoiceKey,
  publicPagesName,
  publicPagesNote,
  publicPagesRow,
  readSwitchReply,
  switchFailed,
  switchUnknown,
  syncLoadedSwitch,
} from "../../src/components/app/public-pages-settings-view";
import { RegisterNote } from "../../src/components/identity/register-note";
import type { Article, Source } from "../../src/components/public/article";
import { factIn } from "../../src/components/public/fact";
import { GuidePage } from "../../src/components/public/guides";
import { HomePage } from "../../src/components/public/home";
import { LegalPage } from "../../src/components/public/legal";
import {
  encodeMailtoAddress,
  escapeHtml,
  MailAddress,
  mailAddressHtml,
} from "../../src/components/public/mail-address";
import { SiteNameMarkup } from "../../src/components/public/site-name-markup";
import {
  announcedBlocks,
  legend,
  movingBlock,
  publicFile,
  stripRuns,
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
  guideAt,
  guideIds,
  languages,
  legalIds,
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
import {
  siteFacts,
  type OpenFact,
  type SiteFacts,
} from "../../src/content/site-facts";
import { terms as englishTerms } from "../../src/content/terms.en";
import { terms as chineseTerms } from "../../src/content/terms.zh";
import type {
  FrameWords,
  GuideFrameWords,
  GuideWords,
  HomeWords,
  LegalWords,
} from "../../src/content/words";
import { pageMetadata } from "../../src/server/public-metadata";

/*
 * Epic 11, tickets 1, 3, 4, 5: what holds for every public page before a browser
 * opens it. The list of pages is exactly the pages there are, all languages of a
 * page are built alike, every link leads to something that is there, and what a
 * page writes about itself comes from the list and the configured origin alone.
 * The sentences themselves are not repeated here: they are `src/content/`, and
 * may change there alone, as long as they keep the words people search with
 * (backlog ticket 24). The demonstration's other states are
 * `public-demo.test.ts`, which entry of an article's contents is marked is
 * `public-contents.test.ts`, and whether the privacy notice is true is
 * `privacy-notice.test.ts`.
 */

const root = fileURLToPath(new URL("../../", import.meta.url));
const at = (path: string) => join(root, path);
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
const under = (dir: string) =>
  walk(at(dir)).map((file) => relative(at(dir), file).replaceAll("\\", "/"));

const origin = "https://one.example";

// The words of every page, in each language the list has it in and no other: a
// page or a language added there does not compile until its words are here.
const frames: Record<PublicLanguage, FrameWords> = {
  en: englishFrame,
  zh: chineseFrame,
  ms: malayFrame,
};
const guideFrames: Record<LanguageOf<GuideId>, GuideFrameWords> = {
  en: englishGuideFrame,
  zh: chineseGuideFrame,
};
const homeWords: Record<LanguageOf<"home">, HomeWords> = {
  en: englishHome,
  zh: chineseHome,
};
const guideWords: Record<LanguageOf<GuideId>, Record<GuideId, GuideWords>> = {
  en: englishGuides,
  zh: chineseGuides,
};
const legalWords: { [Id in LegalId]: Record<LanguageOf<Id>, LegalWords> } = {
  privacy: { en: englishPrivacy, zh: chinesePrivacy, ms: malayPrivacy },
  terms: { en: englishTerms, zh: chineseTerms },
};
const isGuide = (id: PublicPageId): id is GuideId =>
  guideIds.some((guide) => guide === id);
const isLegal = (id: PublicPageId): id is LegalId =>
  legalIds.some((legal) => legal === id);

type Drawn = Partial<Record<PublicLanguage, (from: string) => string>>;
const inEach = <Language extends PublicLanguage, Words>(
  words: Record<Language, Words>,
  page: (language: Language, words: Words, origin: string) => ReactElement,
): Drawn =>
  Object.fromEntries(
    Object.entries<Words>(words).map(([language, each]) => [
      language,
      (from: string) =>
        renderToStaticMarkup(page(language as Language, each, from)),
    ]),
  );
const legalPage = (
  id: LegalId,
  language: PublicLanguage,
  words: LegalWords,
  origin: string,
  facts?: SiteFacts,
) => React.createElement(LegalPage, { id, language, origin, words, facts });
const drawn: Record<PublicPageId, Drawn> = {
  home: inEach(homeWords, (language, words, origin) =>
    React.createElement(HomePage, { language, origin, words }),
  ),
  ...(Object.fromEntries(
    guideIds.map((id) => [
      id,
      inEach(guideWords, (language, _, origin) =>
        React.createElement(GuidePage, { id, language, origin }),
      ),
    ]),
  ) as Record<GuideId, Drawn>),
  privacy: inEach(legalWords.privacy, (...page) =>
    legalPage("privacy", ...page),
  ),
  terms: inEach(legalWords.terms, (...page) => legalPage("terms", ...page)),
};
/** A page of the list, drawn as the server draws it. */
const draw = (id: PublicPageId, language: PublicLanguage, from = origin) =>
  drawn[id][language]!(from);

/** An article's own words, without the page around them. */
function articleOf(id: GuideId | LegalId, language: PublicLanguage) {
  const article: Article & { sources?: readonly Source[] } = isGuide(id)
    ? guideWords[language as LanguageOf<GuideId>][id].article({
        guide: (to, section) => pageUrl(origin, to, language, section),
        register: { label: "Create", href: `${origin}/identity/register` },
      })
    : (legalWords[id] as Partial<typeof legalWords.privacy>)[language]!({
        // A fact by its name, whether anybody knows it yet or not.
        Fact: ({ name }) => React.createElement("data", { value: name }),
        privacy: pageUrl(origin, "privacy", language),
      });
  return {
    date: renderToStaticMarkup(article.date),
    sections: article.sections.map(({ body, ...section }) => ({
      ...section,
      html: renderToStaticMarkup(body),
    })),
    sources: article.sources ?? [],
  };
}
const everyPage = publicPages.flatMap(({ id }) =>
  pageVersions(id).map((version) => ({
    id,
    ...version,
    html: draw(id, version.language),
  })),
);
const everyArticle = everyPage.flatMap(({ id, language, html }) =>
  id === "home" ? [] : [{ id, language, html, ...articleOf(id, language) }],
);

const tags = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "g"))].map(
    ([, attributes]) =>
      Object.fromEntries(
        [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(
          ([, key, value]) => [key, value],
        ),
      ),
  );
const textOf = (html: string) => html.replace(/<[^>]+>/g, "");
const decodeEntities = (text: string) =>
  text
    .replace(/&#x([\da-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(
      /&(quot|apos|lt|gt|amp);/g,
      (_, name: string) =>
        ({ quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" })[name]!,
    );
const plain = (html: string) => decodeEntities(textOf(html));
const numberSet = (text: string) =>
  [
    ...new Set(
      [...text.matchAll(/(?<![A-Za-z0-9_])\d+(?![A-Za-z0-9_])/g)].map(([n]) =>
        Number(n),
      ),
    ),
  ].sort((a, b) => a - b);

const monthsByLanguage: Record<"en" | "ms", readonly string[]> = {
  en: [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ],
  ms: [
    "Januari",
    "Februari",
    "Mac",
    "April",
    "Mei",
    "Jun",
    "Julai",
    "Ogos",
    "September",
    "Oktober",
    "November",
    "Disember",
  ],
};

/**
 * Extracts and validates a real calendar day in `en`, `zh`, or `ms`, returning
 * `YYYY-MM-DD`. Rejects invalid dates (such as 31 February) and wrong-language
 * month names.
 */
function parseDay(language: PublicLanguage, text: string): string {
  let year: number;
  let month: number;
  let day: number;
  if (language === "zh") {
    const match = /(\d{4}) 年 (\d{1,2}) 月 (\d{1,2}) 日/.exec(text);
    assert.ok(match, `unrecognized zh calendar date: ${text}`);
    [, year, month, day] = [match[0], +match[1], +match[2], +match[3]];
  } else {
    const match = /\b(\d{1,2}) ([A-Z][a-z]+) (\d{4})\b/.exec(text);
    assert.ok(match, `unrecognized ${language} calendar date: ${text}`);
    const index = monthsByLanguage[language].indexOf(match[2]);
    assert.ok(
      index !== -1,
      `unknown ${language} month "${match[2]}" in: ${text}`,
    );
    day = +match[1];
    month = index + 1;
    year = +match[3];
  }
  assert.ok(
    month >= 1 && month <= 12 && day >= 1 && day <= 31,
    `out-of-range ${language} calendar date: ${text}`,
  );
  const parsed = new Date(Date.UTC(year, month - 1, day));
  assert.ok(
    parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day,
    `invalid ${language} calendar date: ${text}`,
  );
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function sectionBlocks(label: string, html: string) {
  const blocks = [
    ...html.matchAll(
      /<(p|li)\b[^>]*>([\s\S]*?)<\/\1>|<dt\b[^>]*>([\s\S]*?)<\/dt><dd\b[^>]*>([\s\S]*?)<\/dd>/g,
    ),
  ].map(([, tag, alone, term, desc]) =>
    term === undefined
      ? { kind: tag, name: "", text: plain(alone) }
      : { kind: "dt+dd", name: plain(term), text: plain(desc) },
  );
  // No words in the section sit outside p, li, or dt+dd blocks.
  assert.equal(
    blocks.map(({ name, text }) => name + text).join(""),
    plain(html),
    label,
  );
  return blocks;
}
const headings = (html: string) =>
  [...html.matchAll(/<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/g)].map(
    ([, level, attributes, inside]) => ({
      level: Number(level),
      id: /\bid="([^"]*)"/.exec(attributes)?.[1] ?? null,
      text: textOf(inside),
    }),
  );

// The application and the sign-in pages are not public pages; every other page
// under `src/app` is one.
const publicRoutes = under("src/app").filter(
  (file) =>
    /(^|\/)page\.tsx$/.test(file) &&
    !/^\(en\)\/(\(app\)|identity)\//.test(file),
);
/**
 * The file behind a page of the list, under its own language's root layout. The
 * guides of a language share one, which asks the list which guide it is.
 */
const fileOf = ({
  id,
  language,
  path,
}: {
  id: PublicPageId;
  language: string;
  path: string;
}) =>
  `(${language})${path === "/" ? "" : isGuide(id) ? path.replace(/[^/]+$/, "[slug]") : path}/page.tsx`;

test("the list is exactly the public pages there are, each under its own language", () => {
  assert.deepEqual(
    [...publicRoutes].sort(),
    [...new Set(everyPage.map(fileOf))].sort(),
  );
  const paths = new Set(everyPage.map(({ path }) => path));
  assert.equal(paths.size, everyPage.length);
  // An article's address ends in its name, the same in every language, and only
  // the name letter for letter finds it.
  for (const { id, language, path } of everyPage)
    if (id !== "home")
      assert.equal(
        path,
        `${language === "en" ? "" : `/${language}`}/${isGuide(id) ? "guides/" : ""}${id}`,
      );
  // The notice is there in Malay too, as the law of Malaysia asks; the terms
  // and everything else are not.
  assert.deepEqual(
    everyPage.filter(({ language }) => language === "ms").map(({ id }) => id),
    ["privacy"],
  );
  for (const id of guideIds) assert.equal(guideAt(id), id);
  for (const slug of ["", "x", "home", "constructor", "What-Is-A-Geofeed"])
    assert.equal(guideAt(slug), undefined, slug);
  // Every language has its root layout and its page for what is not there.
  for (const language of publicLanguages)
    for (const file of ["layout.tsx", "not-found.tsx"])
      assert.ok(existsSync(at(`src/app/(${language})/${file}`)), file);
});

test("a public page asks for the switch and its own head, and nothing makes it late or fixed", () => {
  for (const page of everyPage) {
    const file = fileOf(page);
    const source = readFileSync(at(`src/app/${file}`), "utf8");
    assert.match(source, /await loadPublicSite\(\)/, file);
    // Its own title and links, not those of the page it was copied from.
    const head = isGuide(page.id)
      ? `const id = guideAt((await params).slug);\n  return id ? publicMetadata(id, "${page.language}") : {};`
      : `generateMetadata = () => publicMetadata("${page.id}", "${page.language}");`;
    assert.ok(source.includes(head), `${file}: ${head}`);
    // Only the front door may ask who is reading.
    assert.equal(
      /cookies\(/.test(source),
      file === "(en)/page.tsx",
      `${file} reads cookies`,
    );
  }
  const publicCode = [
    ...publicRoutes.map((file) => `src/app/${file}`),
    ...under("src/components/public").map(
      (file) => `src/components/public/${file}`,
    ),
    ...under("src/content").map((file) => `src/content/${file}`),
    "src/server/public-site.ts",
    "src/server/public-metadata.ts",
  ];
  assert.ok(publicCode.length > 15);
  for (const file of publicCode) {
    const source = readFileSync(at(file), "utf8");
    for (const banned of [
      /from "next\/link"/,
      /intent-link/,
      /<Suspense/,
      /export const revalidate/,
      /["']use cache["']/,
      /generateStaticParams/,
    ])
      assert.doesNotMatch(source, banned, file);
    // The site's own address is configured, never written.
    assert.doesNotMatch(source, /mcyuans|edcl\.io/, file);
  }
  // A loading page above a public one would send its words after its head.
  assert.deepEqual(
    under("src/app").filter(
      (file) =>
        /(^|\/)loading\.tsx$/.test(file) &&
        !/^\(en\)\/(\(app\)|identity)\//.test(file),
    ),
    [],
  );
});

test("a page has the same headings in every language: one H1, no level skipped, each section named", () => {
  for (const { id } of publicPages) {
    const outlines = pageVersions(id).map(({ language, heading }) => {
      const outline = headings(draw(id, language));
      const label = `${id} in ${language}`;
      assert.deepEqual(
        outline.filter(({ level }) => level === 1).map(({ text }) => text),
        [heading],
        label,
      );
      assert.equal(outline[0].level, 1, label);
      outline.slice(1).forEach(({ level }, i) => {
        assert.ok(level <= outline[i].level + 1, `${label}: heading ${i + 2}`);
      });
      for (const each of outline) {
        assert.ok(each.text.trim(), label);
        // What a link can point at, and what a section is called.
        if (each.level === 2) assert.ok(each.id, `${label}: ${each.text}`);
      }
      return outline.map(({ level, id }) => [level, id]);
    });
    for (const outline of outlines) assert.deepEqual(outline, outlines[0], id);
  }
});

test("a page's links: whole addresses on the configured origin, nothing in a new tab, and only what is there", () => {
  const { owner, issuesUrl, email, sourceUrl } = siteFacts();
  const inTheApp = [`${origin}/app`, `${origin}/identity/register`];
  for (const page of everyPage) {
    const { id, language, html } = page;
    const label = `${id} in ${language}`;
    const url = pageUrl(origin, id, language);
    const home = pageUrl(origin, "home", language);
    // What only this page links to.
    const own =
      id === "home" ? { sections: [], sources: [] } : articleOf(id, language);
    const hrefs = [...new Set(tags(html, "a").map(({ href }) => href))].sort();
    assert.deepEqual(
      hrefs,
      [
        "#main",
        ...pageVersions(id).map(({ path }) => siteUrl(origin, path)),
        home,
        pageUrl(origin, "home", language, "guides"),
        ...legalIds.map((legal) => pageUrl(origin, legal, language)),
        // The landing page lists every guide, and each guide the others.
        ...(isLegal(id)
          ? []
          : guideIds.map((guide) => pageUrl(origin, guide, language))),
        ...inTheApp,
        owner.url,
        issuesUrl,
        sourceUrl,
        `mailto:${email}`,
        ...(isGuide(id) ? ["#sources"] : []),
        ...(id === "home"
          ? [pageUrl(origin, "ip-wrong-country", language, "wait")]
          : []),
        ...own.sections.flatMap(({ id, html }) => [
          `#${id}`,
          ...tags(html, "a").map(({ href }) => href),
        ]),
        ...own.sources.map(({ href }) => href),
      ]
        .filter((href, i, all) => all.indexOf(href) === i)
        // A page links to itself only by its logo or in the footer.
        .filter((href) => href !== url || href === home || isLegal(id))
        .sort(),
      label,
    );
    // Whatever stays on the site is there, down to the section.
    for (const href of hrefs) {
      const [address, section] = href.split("#");
      if (address && !`${address}/`.startsWith(`${origin}/`)) continue;
      if (inTheApp.includes(href)) continue;
      const to = address
        ? everyPage.find(
            ({ path }) => new URL(path, origin).href === new URL(address).href,
          )
        : page;
      assert.ok(to, `${label}: ${href}`);
      if (section !== undefined)
        assert.ok(to.html.includes(` id="${section}"`), `${label}: ${href}`);
    }
    assert.doesNotMatch(html, /target="_blank"/, label);
    // Under another address every one of its own links is the new one.
    const moved = draw(id, language, "https://two.example");
    assert.equal(moved, html.replaceAll(origin, "https://two.example"), label);
    // On a phone a link in a sentence is higher than its line, so two of them
    // in one paragraph, item or cell would take each other's presses.
    for (const [, , inside] of html.matchAll(
      /<(p|li|dd)\b[^>]*>([\s\S]*?)<\/\1>/g,
    ))
      assert.ok(tags(inside, "a").length <= 1, `${label}: ${textOf(inside)}`);
  }
});

test("the words are all there: no slot left open, and every other language says its own name in its own tongue", () => {
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    assert.doesNotMatch(html, /[{}]|undefined|\[object/, label);
    const around = html.split(/<main\b|<\/main>/);
    assert.equal(around.length, 3, label);
    for (const other of pageVersions(id).filter(
      (version) => version.language !== language,
    )) {
      const { tag, name } = languages[other.language];
      const links = around.map((part) =>
        [...part.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].filter(
          ([, , text]) => text === name,
        ),
      );
      // In the header and the footer; Malay, which only the notice is in, is
      // offered under its date.
      assert.deepEqual(
        links.map(({ length }) => length),
        other.language === "ms" ? [0, 1, 0] : [1, 0, 1],
        `${label}: ${name}`,
      );
      for (const [, attributes] of links.flat()) {
        assert.ok(attributes.includes(`lang="${tag}"`), label);
        assert.ok(attributes.includes(`hrefLang="${tag}"`), label);
      }
      if (other.language === "ms")
        assert.match(
          around[1].slice(0, around[1].indexOf("<h2")),
          /<\/span><br\/><a [^>]*>Bahasa Melayu<\/a><\/p>/,
          label,
        );
    }
  }
});

test("a link out of the reader's language says which one it leads to", () => {
  for (const { id, language, html } of everyPage)
    for (const { href, hrefLang } of tags(html, "a")) {
      const label = `${id} in ${language}: ${href}`;
      const to = everyPage.find(
        ({ path }) => siteUrl(origin, path) === href.split("#")[0],
      );
      if (to)
        assert.equal(
          hrefLang,
          to.language === language ? undefined : languages[to.language].tag,
          label,
        );
      // Signing up and in is in English. The Chinese pages say so in words.
      else if (href.startsWith(`${origin}/`))
        assert.equal(hrefLang, language === "ms" ? "en" : undefined, label);
      else assert.equal(hrefLang, undefined, label);
    }
});

test("every footer ends with the notice, the terms, the source and the other languages, by the names the pages have", () => {
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    const { footer } = frames[language];
    const list = html.slice(html.lastIndexOf("<nav "));
    assert.deepEqual(
      [...list.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(
        ([, href, text]) => [text, href],
      ),
      [
        ...legalIds.map((legal) => [
          footer.legal[legal],
          pageUrl(origin, legal, language),
        ]),
        [footer.code, siteFacts().sourceUrl],
        ...pageVersions(id)
          .filter((other) => ![language, "ms"].includes(other.language))
          .map((other) => [
            languages[other.language].name,
            siteUrl(origin, other.path),
          ]),
      ],
      label,
    );
    for (const legal of legalIds) {
      const page = pageVersion(legal, language);
      if (page.language === language)
        assert.equal(footer.legal[legal], page.heading, label);
    }
  }
});

test("the address is always a link, where Cloudflare leaves it alone: once in the footer, and where a legal page's text gives it", () => {
  const { email } = siteFacts();
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    const kept = [
      ...html.matchAll(/<!--email_off-->([\s\S]*?)<!--\/email_off-->/g),
    ].map(([, inside]) => inside);
    const inText = isLegal(id)
      ? articleOf(id, language).sections.flatMap(({ html }) =>
          tags(html, "a").filter(({ href }) => href === `mailto:${email}`),
        ).length
      : 0;
    assert.equal(kept.length, 1 + inText, label);
    assert.equal(isLegal(id), inText > 0, label);
    for (const each of kept) {
      assert.match(each, /^<a href="mailto:[^"]+" class="[^"]+">[^<]+<\/a>$/);
      assert.equal(each.split(email).length, 3, label);
    }
    // Nothing else in the page looks like one (`@container` is a class).
    assert.doesNotMatch(
      html.replace(/<!--email_off-->[\s\S]*?<!--\/email_off-->/g, ""),
      /[\w.+-]@[\w-]+\.|mailto:/,
      label,
    );
  }
});

test("the head: title, description, address, languages and share data, all on the configured origin", () => {
  // Under its tag, every language the page exists in; whoever reads none of
  // them is sent to the English one.
  const tagged = (id: PublicPageId) => ({
    en: "en",
    "zh-Hans": "zh",
    ...(id === "privacy" ? { ms: "ms" } : {}),
    "x-default": "en",
  });
  for (const from of [origin, "https://two.example"])
    for (const { id, language, path, title, description } of everyPage) {
      const url = siteUrl(from, path);
      const { preview } = languages[language];
      assert.deepEqual(pageMetadata(from, id, language), {
        title,
        description,
        alternates: {
          canonical: url,
          languages: Object.fromEntries(
            Object.entries(tagged(id)).map(([tag, to]) => [
              tag,
              pageUrl(from, id, to as PublicLanguage),
            ]),
          ),
        },
        openGraph: {
          type: "website",
          siteName,
          title,
          description,
          url,
          images: [
            {
              url: `${from}${preview.path}`,
              width: 1200,
              height: 630,
              type: "image/png",
              alt: preview.alt,
            },
          ],
        },
      });
    }
  assert.equal(siteUrl(origin, "/"), origin);
  assert.equal(siteUrl(origin, "/zh"), `${origin}/zh`);
  assert.equal(
    pageUrl(origin, "ip-wrong-country", "zh", "wait"),
    `${origin}/zh/guides/ip-wrong-country#wait`,
  );
  // In English where there is no such page in the reader's language.
  assert.equal(pageUrl(origin, "privacy", "ms"), `${origin}/ms/privacy`);
  assert.equal(pageUrl(origin, "terms", "ms"), `${origin}/terms`);
  for (const each of ["title", "description", "heading"] as const) {
    const said = everyPage.map((page) => page[each]);
    assert.equal(new Set(said).size, said.length, each);
  }
});

/*
 * What people type into a search engine, by the page that answers it: the words
 * that stand together in one sentence of its opening, and those in its title.
 * docs/public-pages.md has the same table.
 */
const searchedFor: [PublicPageId, PublicLanguage, string[], string[]][] = [
  ["home", "en", ["geofeed", "generator"], ["geofeed", "generator"]],
  ["home", "zh", ["geofeed", "工具"], ["geofeed", "工具"]],
  ["ip-wrong-country", "en", ["IP geolocation"], []],
  ["ip-wrong-country", "zh", ["IP 归属地"], ["IP 定位"]],
  ["geofeed-format", "en", ["geofeed", "CSV"], ["geofeed", "CSV"]],
  ["geofeed-format", "zh", ["geofeed", "CSV"], ["geofeed", "CSV"]],
];

test("the words people search with: in one sentence of the opening, and in the title", () => {
  // The site's own name has "geofeed" in it, and does not count.
  const says = (text: string, words: string[]) => {
    const rest = text.replaceAll(siteName, "").toLowerCase();
    return words.every((word) => rest.includes(word.toLowerCase()));
  };
  const missing = searchedFor.flatMap(([id, language, inOpening, inTitle]) => {
    const { html, title } = everyPage.find(
      (page) => page.id === id && page.language === language,
    )!;
    // The paragraph under the H1, or beside it on the landing page.
    const opening = /<\/h1><p\b[^>]*>([\s\S]*?)<\/p>/.exec(html);
    assert.ok(opening, `${id} in ${language}`);
    const sentences = plain(opening[1]).split(/(?<=[.?!])\s+|(?<=[。？！])/);
    return [
      ...(sentences.some((sentence) => says(sentence, inOpening))
        ? []
        : [`${id} in ${language}, opening: ${inOpening.join(" + ")}`]),
      ...(says(title, inTitle)
        ? []
        : [`${id} in ${language}, title: ${inTitle.join(" + ")}`]),
    ];
  });
  assert.deepEqual(missing, []);
  for (const { language, title } of pageVersions("home"))
    assert.ok(title.startsWith(siteName), `home in ${language}: ${title}`);
});

test("what the site is called, for search engines: the front door says it alone, on the configured origin", () => {
  const inScript = (from: string) => {
    const html = renderToStaticMarkup(
      React.createElement(SiteNameMarkup, { origin: from }),
    );
    // One script, and no "<" in it that could close it.
    const script = /^<script type="application\/ld\+json">([^<]*)<\/script>$/;
    assert.match(html, script);
    return script.exec(html)![1];
  };
  for (const from of [origin, "https://two.example"]) {
    assert.deepEqual(JSON.parse(inScript(from)), {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: "Geofeed Maintain",
      url: from,
    });
    // The page's own address, to the letter.
    assert.equal(pageMetadata(from, "home", "en").alternates?.canonical, from);
  }
  const hostile = `${origin}/</script><script>alert(1)</script><!--`;
  assert.ok(inScript(hostile).includes("\\u003c/script>"));
  assert.equal(JSON.parse(inScript(hostile)).url, hostile);
  // Nothing else draws it, and no page has it among its words.
  assert.deepEqual(
    under("src")
      .filter((file) =>
        /SiteNameMarkup|ld\+json/.test(readFileSync(at(`src/${file}`), "utf8")),
      )
      .sort(),
    ["app/(en)/page.tsx", "components/public/site-name-markup.tsx"],
  );
  // While the pages are open, the front door draws it in front of its page.
  assert.match(
    readFileSync(at("src/app/(en)/page.tsx"), "utf8"),
    /if \(!site\.open\) redirect\("\/identity\/login"\);\s*return \(\s*<>\s*<SiteNameMarkup origin=\{site\.origin\} \/>\s*<HomePage\b/,
  );
  for (const { id, language, html } of everyPage)
    assert.doesNotMatch(html, /ld\+json/, `${id} in ${language}`);
});

test("the pictures a shared link shows are there, 1200 by 630", () => {
  for (const language of publicLanguages) {
    const { path, alt } = languages[language].preview;
    const file = readFileSync(at(`public${path}`));
    assert.equal(file.subarray(1, 4).toString(), "PNG", path);
    assert.deepEqual(
      [file.readUInt32BE(16), file.readUInt32BE(20)],
      [1200, 630],
      path,
    );
    assert.ok(alt.includes(pageVersion("home", language).heading), path);
  }
});

test("the demonstration adds up: its strip, its legend, its file and the counts in the words", () => {
  const blocks = stripRuns.reduce((sum, run) => sum + run.blocks, 0);
  assert.equal(blocks, 28);
  for (const tone of [1, 2, 3] as const)
    assert.equal(
      legend
        .filter((each) => each.tone === tone)
        .reduce((sum, each) => sum + each.blocks, 0),
      stripRuns
        .filter((run) => run.tone === tone)
        .reduce((sum, run) => sum + run.blocks, 0),
      `tone ${tone}`,
    );
  assert.deepEqual(
    stripRuns.filter((run) => run.moving).map((run) => run.blocks),
    [1],
  );
  assert.equal(
    publicFile.lines.filter((line) => line.startsWith(`${movingBlock},`))
      .length,
    1,
  );
  // Five columns, as RFC 8805 has them, and the last one empty.
  for (const line of publicFile.lines)
    assert.match(line, /^[\da-f.:]+\/\d+,[A-Z]{2},[A-Z]{2}-[A-Z\d]+,[^,]+,$/);
  for (const [language, { steps }] of Object.entries(homeWords)) {
    const { count, rest } = steps.first;
    assert.equal(/\d+/.exec(count)?.[0], String(blocks), language);
    assert.equal(
      /\d+/.exec(rest)?.[0],
      String(blocks - announcedBlocks.length),
      language,
    );
  }
});

test("without scripts the demonstration only tells: nothing to press, and a sentence where each button will be", () => {
  for (const [language, { demo }] of Object.entries(homeWords)) {
    const html = draw("home", language as PublicLanguage);
    const band = /<section aria-labelledby="try"[\s\S]*?<\/section>/.exec(html);
    assert.ok(band, language);
    assert.doesNotMatch(
      band[0],
      /<(a|button|input|select)\b|\brole=|tabindex|aria-(pressed|disabled|live)=/i,
      language,
    );
    const { cities, step2, step3, publish, wait, buttons } = demo;
    const told = band[0].split(/<[^>]*>/);
    for (const each of [
      ...Object.values(cities),
      step2.idle,
      publish,
      step3.idle,
      wait,
    ])
      assert.ok(told.includes(each), `${language}: ${each}`);
    for (const label of Object.values(buttons))
      assert.ok(!told.includes(label), `${language}: ${label}`);
  }
});

test("an article is built alike in every language: its parts, its examples, its links, its facts and its sources", () => {
  // Some of the pages it links to have a version in each language.
  const target = (href: string) => {
    if (href.startsWith("#")) return href;
    const page = everyPage.find(
      ({ path }) => siteUrl(origin, path) === href.split("#")[0],
    );
    if (page) return [page.id, href.split("#")[1]];
    const { host, pathname } = new URL(href);
    return host + pathname.replace(/^\/(en|zh-cn)\//, "/");
  };
  const partsOf = (html: string) => [
    ...tags(html, "a").map(({ href }) => target(href)),
    // Each block of text, and in its place each fact about the site.
    ...[
      ...html.matchAll(/<(p|ul|ol|li|dl|dt|dd|data value="\w+")(?=[\s>])/g),
    ].map(([, name]) => name),
    // The lines of a file or a record, sign and all.
    ...[...html.matchAll(/<li class="grid [^>]*>[\s\S]*?<\/li>/g)].map(
      ([line]) => textOf(line),
    ),
    // A cookie's name, a file's or a line's is the same word everywhere.
    ...[...html.matchAll(/<dt [^>]*>(<[\s\S]*?)<\/dt>/g)].map(([, name]) =>
      textOf(name),
    ),
  ];
  for (const id of [...guideIds, ...legalIds]) {
    const [first, ...others] = everyArticle
      .filter((article) => article.id === id)
      .map(({ date, sections, sources }) => ({
        date: partsOf(date),
        sections: sections.map(({ id, html }) => [id, ...partsOf(html)]),
        sources: sources.map(({ href }) => target(href)),
      }));
    assert.ok(first.sections.length > 4 && others.length, id);
    assert.equal(first.sources.length > 4, isGuide(id), id);
    for (const other of others) assert.deepEqual(other, first, id);
  }
});

test("an article's contents name every section, beside the text and folded up", () => {
  for (const { id, language, html, sections } of everyArticle) {
    const label = `${id} in ${language}`;
    const name = isGuide(id)
      ? guideFrames[language as LanguageOf<GuideId>].inThisGuide
      : frames[language].legal.onThisPage;
    // A guide ends with its sources and the other guides; the notice and the
    // terms end with their own last section.
    const under = headings(html).filter(({ level }) => level === 2);
    assert.deepEqual(
      under.map(({ id }) => id),
      [
        ...sections.map(({ id }) => id),
        ...(isGuide(id) ? ["sources", "next"] : []),
      ],
      label,
    );
    const contents = [
      ...html.matchAll(/<nav aria-label="([^"]*)"[^>]*>([\s\S]*?)<\/nav>/g),
    ].filter(([, called]) => called === name);
    assert.equal(contents.length, 2, label);
    for (const [, , list] of contents)
      assert.deepEqual(
        [...list.matchAll(/<a href="#([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(
          ([, id, text]) => [id, text],
        ),
        under
          .filter(({ id }) => id !== "next")
          .map(({ id, text }) => [id, text]),
        label,
      );
    assert.match(html, /<details class/, `${label}: folded until pressed`);
    // Which section is being read is for the script to say.
    assert.doesNotMatch(html, /aria-current/, label);
  }
});

test("a guide has one way to sign up, after its first section, and in Chinese it says that comes in English", () => {
  for (const { id, language, sections } of everyArticle) {
    const label = `${id} in ${language}`;
    const boxes = sections.map(({ html }) =>
      [
        ...html.matchAll(
          /<p\b[^>]*>([^<]*)<\/p><a href="[^"]*\/identity\/register"/g,
        ),
      ].map(([, words]) => words),
    );
    // The notice and the terms are read before signing up, not to get there.
    assert.equal(boxes.flat().length, isGuide(id) ? 1 : 0, label);
    assert.equal(boxes[0].length, 0, label);
    if (isGuide(id) && language === "zh")
      assert.match(boxes.flat()[0], /注册.*英文/, label);
  }
});

test("a guide's facts: from the organizations themselves, and compared with them on one day", () => {
  // Whoever adds a source from anywhere else has to say here why it counts.
  const official =
    /(^|\.)(rfc-editor\.org|iana\.org|ripe\.net|apnic\.net|arin\.net|lacnic\.net|registro\.br|afrinic\.net|cloudflare\.com|google\.com|maxmind\.com|ipinfo\.io|shopify\.com|netflix\.com|stripe\.com|gov\.uk)$/;
  for (const id of guideIds) {
    const versions = everyArticle.filter((article) => article.id === id);
    const days = versions.map(({ language, date, sections, sources }) => {
      const label = `${id} in ${language}`;
      assert.equal(
        new Set(sources.map(({ href }) => href)).size,
        sources.length,
        label,
      );
      for (const { name, covers } of sources) assert.ok(name && covers, label);
      for (const href of [
        ...sources.map(({ href }) => href),
        ...sections.flatMap(({ html }) =>
          tags(html, "a").map(({ href }) => href),
        ),
      ].filter((href) => !href.startsWith(origin))) {
        const { protocol, host } = new URL(href);
        assert.equal(protocol, "https:", `${label}: ${href}`);
        assert.match(host, official, label);
      }
      return parseDay(language, plain(date));
    });
    assert.match(days[0], /^\d{4}-\d{2}-\d{2}$/, id);
    assert.equal(new Set(days).size, 1, `${id}: ${days.join(", ")}`);
  }

  // Parser validation: leap days work; impossible dates and wrong-language
  // month names are rejected.
  assert.equal(parseDay("en", "29 February 2028"), "2028-02-29");
  assert.equal(parseDay("zh", "2028 年 2 月 29 日"), "2028-02-29");
  assert.equal(parseDay("ms", "29 Februari 2028"), "2028-02-29");
  for (const [language, bad] of [
    ["en", "29 February 2026"],
    ["en", "31 April 2026"],
    ["en", "28 Disember 2026"],
    ["zh", "2026 年 2 月 31 日"],
    ["zh", "2026 年 13 月 1 日"],
    ["ms", "28 December 2026"],
    ["ms", "30 Februari 2026"],
  ] as const)
    assert.throws(
      () => parseDay(language, bad),
      `expected parseDay(${language}, "${bad}") to fail`,
    );
});

test("examples use only the numbers, blocks and names kept for examples", () => {
  // RFC 5398, RFC 5737, RFC 3849 and RFC 2606.
  const text = everyPage
    .map(({ html }) => html.replace(/<[^>]+>/g, " "))
    .join(" ");
  assert.deepEqual([...new Set(text.match(/\bAS\d+/g))], ["AS64496"]);
  // RFC 1918's is named as what does not belong in a geofeed.
  for (const [address] of text.matchAll(/\b\d+\.\d+\.\d+\.\d+/g))
    assert.match(
      address,
      /^((192\.0\.2|198\.51\.100|203\.0\.113)\.\d+|10\.0\.0\.0)$/,
    );
  for (const [address] of text.matchAll(/\b[\da-f]{4}:[\da-f:]+/g))
    assert.match(address, /^2001:db8:/);
  for (const [host] of text.matchAll(/\b[\w-]+\.example\b/g))
    assert.match(host, /^(geofeed|shop)\.example$/);
});

// Which page tells each fact that may be unknown: one more of them does not
// compile until it has its page here.
const pageOf: Record<OpenFact, LegalId> = {
  noticeFrom: "privacy",
  termsFrom: "terms",
  mailCompany: "privacy",
  mailKeeps: "privacy",
  serverCompany: "privacy",
  serverCountry: "privacy",
  leavesMalaysia: "privacy",
  proxyLogs: "privacy",
  proxyKeeps: "privacy",
};
const openFacts = Object.keys(pageOf) as OpenFact[];
const dateFacts = new Set<OpenFact>(["noticeFrom", "termsFrom"]);
/** The site's facts where nobody knows any of those. */
const nobodyKnows: SiteFacts = {
  ...siteFacts(),
  ...Object.fromEntries(openFacts.map((name) => [name, null])),
};
/** A synthetic fixture where every open fact is filled in every language of its page. */
const allKnown: SiteFacts = {
  ...siteFacts(),
  ...(Object.fromEntries(
    openFacts.map((name) => [
      name,
      Object.fromEntries(
        pageVersions(pageOf[name]).map(({ language }) => [
          language,
          `${name} in ${language}`,
        ]),
      ),
    ]),
  ) as Pick<SiteFacts, OpenFact>),
};
/** The names of what is `null`, `undefined`, or blank whitespace in there. */
const missing = (value: unknown, name = ""): string[] =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "")
    ? [name]
    : typeof value === "object"
      ? Object.entries(value as object).flatMap(([key, each]) =>
          missing(each, name ? `${name}.${key}` : key),
        )
      : [];
const sameMissingList = (
  actual: readonly string[],
  expected: readonly string[],
) => assert.deepEqual([...actual].sort(), [...expected].sort());
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const missingMarkPattern = (missingText: string) =>
  new RegExp(
    `<span\\b(?=[^>]*\\bdata-missing-fact="([^"]+)")(?=[^>]*\\bborder-dashed\\b)[^>]*>${escapeRegExp(missingText)}</span>`,
    "g",
  );
const spacedDoublePeriod = /.{0,40}[.。]\s*[.。]/g;

function factPunctuationIssues(facts: SiteFacts): string[] {
  const issues: string[] = [];
  for (const name of openFacts) {
    const known: Partial<Record<PublicLanguage, string>> | null = facts[name];
    if (!known) continue;
    for (const [language, value] of Object.entries(known)) {
      if (value === undefined || value.trim() === "") continue;
      const where = `${name}.${language}`;
      if (value !== value.trim())
        issues.push(`${where}: has leading or trailing whitespace`);
      const trimmed = value.trim();
      if (name === "leavesMalaysia") {
        const stop = language === "zh" ? "。" : ".";
        if (!trimmed.endsWith(stop))
          issues.push(`${where}: whole paragraph must end with "${stop}"`);
        else if (/[.。]\s*[.。]$/.test(trimmed))
          issues.push(`${where}: ends with a double period`);
      } else if (/[.。]$/.test(trimmed)) {
        issues.push(
          `${where}: must not end with a period (the surrounding sentence ends it)`,
        );
      }
    }
  }
  return issues;
}

function checkLegalCrossLanguageParity(
  id: LegalId,
  wordsByLang: Partial<Record<PublicLanguage, LegalWords>>,
  facts: SiteFacts,
) {
  const rendered = pageVersions(id).map(({ language }) => {
    const article = wordsByLang[language]!({
      Fact: factIn(facts, language),
      privacy: pageUrl(origin, "privacy", language),
    });
    return {
      language,
      lead: article.lead,
      date: plain(renderToStaticMarkup(article.date)),
      sections: article.sections.map(({ id: sectionId, heading, body }) => ({
        id: sectionId,
        heading,
        blocks: sectionBlocks(
          `${id}.${sectionId} (${language})`,
          renderToStaticMarkup(body),
        ),
      })),
    };
  });
  const base = rendered[0];
  const dateFact = id === "privacy" ? "noticeFrom" : "termsFrom";
  const dateKnown =
    facts[dateFact] !== null && missing(facts[dateFact]).length === 0;
  const baseDay = dateKnown ? parseDay(base.language, base.date) : null;

  for (const other of rendered.slice(1)) {
    if (baseDay !== null) {
      const otherDay = parseDay(other.language, other.date);
      assert.equal(
        otherDay,
        baseDay,
        `${id}: effective date in ${other.language} (${otherDay}) differs from ${base.language} (${baseDay})`,
      );
    }
    assert.deepEqual(
      numberSet(other.lead),
      numberSet(base.lead),
      `${id}.lead: numbers in ${other.language} differ from ${base.language}`,
    );
    assert.equal(
      other.sections.length,
      base.sections.length,
      `${id}: section count in ${other.language} differs from ${base.language}`,
    );
    other.sections.forEach((section, s) => {
      const baseSection = base.sections[s];
      assert.equal(section.id, baseSection.id, `${id} (${other.language})`);
      assert.deepEqual(
        numberSet(section.heading),
        numberSet(baseSection.heading),
        `${id}.${section.id} heading: numbers in ${other.language} differ from ${base.language}`,
      );
      assert.equal(
        section.blocks.length,
        baseSection.blocks.length,
        `${id}.${section.id}: block count in ${other.language} differs from ${base.language}`,
      );
      section.blocks.forEach((block, b) => {
        const baseBlock = baseSection.blocks[b];
        assert.deepEqual(
          numberSet(`${block.name} ${block.text}`),
          numberSet(`${baseBlock.name} ${baseBlock.text}`),
          `${id}.${section.id} block #${b + 1} (${block.kind}, ${other.language}): numbers differ from ${base.language}`,
        );
      });
    });
  }
}

function checkSiteFactParity(facts: SiteFacts) {
  for (const name of openFacts) {
    const known: Partial<Record<PublicLanguage, string>> | null = facts[name];
    if (!known || missing(known).length > 0) continue;
    const versions = pageVersions(pageOf[name]).map(({ language }) => ({
      language,
      value: known[language]!,
    }));
    const base = versions[0];
    if (dateFacts.has(name)) {
      const baseDay = parseDay(base.language, base.value);
      for (const other of versions.slice(1)) {
        const otherDay = parseDay(other.language, other.value);
        assert.equal(
          otherDay,
          baseDay,
          `${name}.${other.language}: date (${otherDay}) differs from ${name}.${base.language} (${baseDay})`,
        );
      }
    } else {
      const baseNumbers = numberSet(base.value);
      for (const other of versions.slice(1))
        assert.deepEqual(
          numberSet(other.value),
          baseNumbers,
          `${name}.${other.language}: numbers differ from ${name}.${base.language}`,
        );
    }
  }
}
// Every legal page with the site's own facts, the names of the facts it tells in
// the order it tells them, and the same page with other facts.
const legalPages = everyArticle.flatMap(
  ({ id, language, html, date, sections }) => {
    if (!isLegal(id)) return [];
    const words: Partial<Record<PublicLanguage, LegalWords>> = legalWords[id];
    return [
      {
        label: `${id} in ${language}`,
        id,
        language,
        html,
        told: [date, ...sections.map(({ html }) => html)].flatMap((part) =>
          tags(part, "data").map(({ value }) => value as OpenFact),
        ),
        page: (facts: SiteFacts) =>
          renderToStaticMarkup(
            legalPage(id, language, words[language]!, origin, facts),
          ),
      },
    ];
  },
);
/** A fact as its page shows it, or nothing while the page has to mark it. */
const shown = (name: OpenFact, language: PublicLanguage) => {
  const known: Partial<Record<PublicLanguage, string>> | null =
    siteFacts()[name];
  const fact = known?.[language];
  return fact?.trim()
    ? renderToStaticMarkup(React.createElement("span", null, fact))
    : null;
};

test("legal pages and site facts keep effective dates and numbers in lockstep across every language", () => {
  const consoleErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(" "));
  };
  try {
    const live = siteFacts();
    checkSiteFactParity(live);
    for (const id of legalIds)
      checkLegalCrossLanguageParity(id, legalWords[id], live);

    // Verify parity guards catch single-language date drift, third-party
    // retention drift, and same-section block number swaps.
    assert.throws(
      () =>
        checkSiteFactParity({
          ...live,
          noticeFrom: {
            ...live.noticeFrom!,
            ms: live.noticeFrom!.ms.replace(/^\d+/, (d) =>
              d === "1" ? "2" : "1",
            ),
          },
        }),
      /noticeFrom\.ms/,
    );
    assert.throws(
      () =>
        checkSiteFactParity({
          ...live,
          termsFrom: {
            ...live.termsFrom!,
            zh: live.termsFrom!.zh.replace(/\d+(?= 日)/, (d) =>
              d === "1" ? "2" : "1",
            ),
          },
        }),
      /termsFrom\.zh/,
    );
    assert.throws(
      () =>
        checkSiteFactParity({
          ...live,
          mailKeeps: {
            ...live.mailKeeps!,
            ms: live.mailKeeps!.ms.replace("1", "2"),
          },
        }),
      /mailKeeps\.ms/,
    );
    assert.throws(
      () =>
        checkSiteFactParity({
          ...live,
          proxyKeeps: {
            ...live.proxyKeeps!,
            ms: live.proxyKeeps!.ms.replace("31", "30"),
          },
        }),
      /proxyKeeps\.ms/,
    );
    const replaceFirstText = (
      node: React.ReactNode,
      pattern: RegExp,
      replacement: string,
      done = { hit: false },
    ): React.ReactNode => {
      if (done.hit) return node;
      if (typeof node === "string") {
        if (!pattern.test(node)) return node;
        done.hit = true;
        return node.replace(pattern, replacement);
      }
      if (Array.isArray(node))
        return node.map((child) =>
          replaceFirstText(child, pattern, replacement, done),
        );
      if (
        React.isValidElement<{ children?: React.ReactNode }>(node) &&
        node.props.children !== undefined
      ) {
        const next = replaceFirstText(
          node.props.children,
          pattern,
          replacement,
          done,
        );
        return Array.isArray(next)
          ? React.cloneElement(node, undefined, ...next)
          : React.cloneElement(node, undefined, next);
      }
      return node;
    };
    const replaceFirstInElement = (
      element: ReactElement,
      pattern: RegExp,
      replacement: string,
      done = { hit: false },
    ): ReactElement =>
      replaceFirstText(element, pattern, replacement, done) as ReactElement;
    // Same-section number swap (30 -> 14 inside `keep`, where 14 already appears
    // in Backups) keeps block counts identical and must still fail per-block.
    assert.throws(
      () =>
        checkLegalCrossLanguageParity(
          "privacy",
          {
            ...legalWords.privacy,
            zh: (props) => {
              const article = chinesePrivacy(props);
              const done = { hit: false };
              const sections = article.sections.map((section) =>
                section.id === "keep"
                  ? {
                      ...section,
                      body: replaceFirstInElement(
                        section.body as ReactElement,
                        /注册满 30/,
                        "注册满 14",
                        done,
                      ),
                    }
                  : section,
              );
              assert.ok(
                done.hit,
                "expected test fixture to mutate zh keep 30->14",
              );
              return { ...article, sections };
            },
          },
          live,
        ),
      /privacy\.keep block #\d+ \(dt\+dd, zh\): numbers differ/,
    );
    // Single-language server-log week drift (5 -> 6 in zh) fails per-block.
    assert.throws(
      () =>
        checkLegalCrossLanguageParity(
          "privacy",
          {
            ...legalWords.privacy,
            zh: (props) => {
              const article = chinesePrivacy(props);
              const done = { hit: false };
              const sections = article.sections.map((section) =>
                section.id === "keep"
                  ? {
                      ...section,
                      body: replaceFirstInElement(
                        section.body as ReactElement,
                        /大约留 5 周/,
                        "大约留 6 周",
                        done,
                      ),
                    }
                  : section,
              );
              assert.ok(
                done.hit,
                "expected test fixture to mutate zh log 5->6",
              );
              return { ...article, sections };
            },
          },
          live,
        ),
      /privacy\.keep block #\d+ \(dt\+dd, zh\): numbers differ/,
    );
    // Heading and lead number drift fail with clear labels.
    assert.throws(
      () =>
        checkLegalCrossLanguageParity(
          "privacy",
          {
            ...legalWords.privacy,
            ms: (props) => {
              const article = malayPrivacy(props);
              return {
                ...article,
                sections: article.sections.map((section) =>
                  section.id === "age"
                    ? {
                        ...section,
                        heading: section.heading.replace("18", "21"),
                      }
                    : section,
                ),
              };
            },
          },
          live,
        ),
      /privacy\.age heading: numbers in ms differ/,
    );
    assert.throws(
      () =>
        checkLegalCrossLanguageParity(
          "terms",
          {
            ...legalWords.terms,
            zh: (props) => ({
              ...chineseTerms(props),
              lead: `${chineseTerms(props).lead}（99）`,
            }),
          },
          live,
        ),
      /terms\.lead: numbers in zh differ/,
    );
    assert.deepEqual(
      consoleErrors,
      [],
      "expected zero React warnings while cloning Pairs fixtures",
    );
  } finally {
    console.error = originalConsoleError;
  }
});

test("who runs the site: every fact is known, well-punctuated, and its page says it once in each of its languages", () => {
  // A fact that is `null` is named here until somebody fills it in: what is
  // still to find out before strangers may read the pages (docs/public-pages.md).
  const unknown: string[] = [];
  const live = siteFacts();
  sameMissingList(missing(live), unknown);
  assert.deepEqual(factPunctuationIssues(live), []);
  for (const { label, id, language, html, told } of legalPages) {
    assert.deepEqual(
      [...told].sort(),
      openFacts.filter((name) => pageOf[name] === id).sort(),
      label,
    );
    for (const name of told)
      assert.ok(
        unknown.includes(name) || html.includes(shown(name, language)!),
        `${label}: ${name}`,
      );
    const mark = missingMarkPattern(frames[language].legal.missing);
    assert.equal(
      [...html.matchAll(mark)].length,
      told.filter((name) => unknown.includes(name)).length,
      label,
    );
    if (unknown.length === 0)
      assert.doesNotMatch(html, /\bdata-missing-fact=/, label);
    // The sentence around a fact ends it, so no adjacent or spaced double stop appears.
    assert.deepEqual(plain(html).match(spacedDoublePeriod), null, label);
  }
  // Nothing else has missing-fact marks (decorative border-dashed is ignored).
  for (const { id, language, html } of everyPage)
    if (!isLegal(id))
      assert.doesNotMatch(html, /\bdata-missing-fact=/, `${id} in ${language}`);
});

test("blank facts, punctuation mistakes, decorative dashed borders, regex metacharacters and reordered unknown lists are handled safely", () => {
  const live = siteFacts();
  // Whitespace-only strings are flagged by missing() and rendered as marked gaps.
  for (const blank of ["", "   ", "\t\n"]) {
    const withBlank: SiteFacts = {
      ...live,
      serverCompany: { en: blank, zh: "UpCloud", ms: "UpCloud" },
    };
    assert.deepEqual(missing(withBlank), ["serverCompany.en"]);
    const rendered = renderToStaticMarkup(
      React.createElement(factIn(withBlank, "en"), { name: "serverCompany" }),
    );
    const mark = missingMarkPattern(frames.en.legal.missing);
    assert.deepEqual(
      [...rendered.matchAll(mark)].map(([, name]) => name),
      ["serverCompany"],
    );
  }
  // Non-blank text with outer whitespace renders verbatim and is caught by trim/punctuation rules.
  const padded: SiteFacts = {
    ...live,
    serverCompany: { en: "UpCloud. ", zh: "UpCloud", ms: "UpCloud" },
  };
  assert.equal(
    renderToStaticMarkup(
      React.createElement(factIn(padded, "en"), { name: "serverCompany" }),
    ),
    "<span>UpCloud. </span>",
  );
  assert.ok(
    factPunctuationIssues(padded).some((msg) =>
      msg.startsWith("serverCompany.en: has leading or trailing whitespace"),
    ),
  );
  assert.ok(
    factPunctuationIssues(padded).some((msg) =>
      msg.startsWith("serverCompany.en: must not end with a period"),
    ),
  );
  const paddedPrivacy = legalPages
    .find(({ label }) => label === "privacy in en")!
    .page(padded);
  assert.notEqual(plain(paddedPrivacy).match(spacedDoublePeriod), null);

  // Missing trailing period on leavesMalaysia or extra period on non-paragraph facts are caught.
  assert.equal(
    factPunctuationIssues({
      ...live,
      leavesMalaysia: { en: "Yes", zh: "会", ms: "Ya" },
    }).length,
    3,
  );
  assert.equal(
    factPunctuationIssues({
      ...live,
      serverCountry: { en: "Singapore.", zh: "新加坡。", ms: "Singapura." },
    }).length,
    3,
  );

  // Order-independent comparison of unknown lists.
  const partial: SiteFacts = { ...live, proxyKeeps: null, mailCompany: null };
  assert.doesNotThrow(() =>
    sameMissingList(missing(partial), ["mailCompany", "proxyKeeps"]),
  );
  assert.doesNotThrow(() =>
    sameMissingList(missing(partial), ["proxyKeeps", "mailCompany"]),
  );

  // Decorative border-dashed elements without data-missing-fact are never matched.
  const decorative =
    '<div class="border border-dashed">box</div><span class="border-dashed">To be added</span>';
  assert.deepEqual(
    [...decorative.matchAll(missingMarkPattern("To be added"))],
    [],
  );

  // Placeholder text containing regex metacharacters is matched literally.
  const meta = "[TBD] (pending) $1.00 + ?*";
  const metaPattern = missingMarkPattern(meta);
  assert.deepEqual(
    [
      ...`<span data-missing-fact="proxyLogs" class="border-dashed">${meta}</span>`.matchAll(
        metaPattern,
      ),
    ].map(([, name]) => name),
    ["proxyLogs"],
  );
  assert.deepEqual(
    [
      ...'<span data-missing-fact="proxyLogs" class="border-dashed">T pending 100</span>'.matchAll(
        metaPattern,
      ),
    ],
    [],
  );
});

test("every legal page renders identically slot-for-slot across all-unknown, all-known and live facts", () => {
  // The list above would have to name each of them; allKnown leaves none missing.
  sameMissingList(missing(nobodyKnows), openFacts);
  assert.deepEqual(missing(allKnown), []);
  for (const { label, language, html, told, page } of legalPages) {
    const mark = missingMarkPattern(frames[language].legal.missing);
    const bare = page(nobodyKnows);
    assert.deepEqual(
      [...bare.matchAll(mark)].map(([, name]) => name),
      told,
      label,
    );
    // Synthetic allKnown fixture verifies every slot is replaced with zero marks left.
    const known = page(allKnown);
    assert.doesNotMatch(known, /\bdata-missing-fact=/, label);
    assert.equal(
      bare.replace(
        mark,
        (_, name: string) => `<span>${name} in ${language}</span>`,
      ),
      known,
      label,
    );
    // With live facts put in place of each mark, it matches the page there is.
    assert.equal(
      bare.replace(
        mark,
        (gap, name: string) => shown(name as OpenFact, language) ?? gap,
      ),
      html,
      label,
    );
  }
});

test("every open fact with a language left out does not compile, and that language marks it", () => {
  const half: SiteFacts = {
    ...nobodyKnows,
    // @ts-expect-error -- noticeFrom is also shown on the Malay notice
    noticeFrom: { en: "One", zh: "One" },
    // @ts-expect-error -- termsFrom is also shown on the Chinese terms
    termsFrom: { en: "One" },
    // @ts-expect-error -- mailCompany is also shown on the Malay notice
    mailCompany: { en: "One", zh: "One" },
    // @ts-expect-error -- mailKeeps is also shown on the Malay notice
    mailKeeps: { en: "One", zh: "One" },
    // @ts-expect-error -- serverCompany is also shown on the Malay notice
    serverCompany: { en: "One", zh: "One" },
    // @ts-expect-error -- serverCountry is also shown on the Malay notice
    serverCountry: { en: "One", zh: "One" },
    // @ts-expect-error -- leavesMalaysia is also shown on the Malay notice
    leavesMalaysia: { en: "One", zh: "One" },
    // @ts-expect-error -- proxyLogs is also shown on the Malay notice
    proxyLogs: { en: "One", zh: "One" },
    // @ts-expect-error -- proxyKeeps is also shown on the Malay notice
    proxyKeeps: { en: "One", zh: "One" },
  };
  assert.deepEqual(
    legalPages
      .filter(({ page }) => page(half) === page(nobodyKnows))
      .map(({ label }) => label),
    ["privacy in ms", "terms in zh"],
  );
  // Missing English or Chinese is also rejected by the type checker.
  const otherMissing: SiteFacts = {
    ...nobodyKnows,
    // @ts-expect-error -- privacy facts require English too
    noticeFrom: { zh: "One", ms: "One" },
    // @ts-expect-error -- privacy facts require Chinese too
    mailCompany: { en: "One", ms: "One" },
    // @ts-expect-error -- termsFrom requires English too
    termsFrom: { zh: "One" },
  };
  assert.match(
    legalPages
      .find(({ label }) => label === "privacy in en")!
      .page(otherMissing),
    /\bdata-missing-fact="noticeFrom"/,
  );
  assert.match(
    legalPages
      .find(({ label }) => label === "privacy in zh")!
      .page(otherMissing),
    /\bdata-missing-fact="mailCompany"/,
  );
  assert.match(
    legalPages.find(({ label }) => label === "terms in en")!.page(otherMissing),
    /\bdata-missing-fact="termsFrom"/,
  );
});

test("the register page's line: the terms and the notice, whole addresses, each heard to open a new tab", () => {
  const to = {
    terms: pageUrl(origin, "terms", "en"),
    privacy: pageUrl(origin, "privacy", "en"),
  };
  const html = renderToStaticMarkup(React.createElement(RegisterNote, to));
  assert.equal(
    textOf(html),
    "By creating an account you accept the Terms of use (opens in a new tab). The Privacy notice (opens in a new tab) says what we store and why.",
  );
  assert.deepEqual(
    tags(html, "a").map(({ href, target, rel }) => [href, target, rel]),
    [
      [to.terms, "_blank", "noopener noreferrer"],
      [to.privacy, "_blank", "noopener noreferrer"],
    ],
  );
});

test("MailAddress preserves Cloudflare email_off comments and escapes special URI/HTML characters", () => {
  assert.equal(
    encodeMailtoAddress("ops&\"'><?#test@example.com"),
    "ops%26%22%27%3E%3C%3F%23test@example.com",
  );
  assert.equal(encodeMailtoAddress("a@b@ex&ample.com"), "a%40b@ex%26ample.com");
  assert.equal(escapeHtml(`a&b"c'd<e>f`), "a&amp;b&quot;c&#x27;d&lt;e&gt;f");

  const trickyEmail = `ops&"'><?#<!--/email_off--><img src=x>@example.com`;
  const trickyLook = `link " onclick="alert(1)`;
  const raw = mailAddressHtml(trickyEmail, trickyLook);
  assert.ok(raw.startsWith("<!--email_off--><a "));
  assert.ok(raw.endsWith("</a><!--/email_off-->"));
  // Outer comments appear once each; injected comment/tag never breaks out.
  assert.equal(raw.split("<!--email_off-->").length, 2);
  assert.equal(raw.split("<!--/email_off-->").length, 2);
  assert.doesNotMatch(raw, /<img\b/i);
  const inner = raw
    .replace(/^<!--email_off-->/, "")
    .replace(/<!--\/email_off-->$/, "");
  const [anchor, ...extra] = tags(inner, "a");
  assert.equal(extra.length, 0);
  assert.deepEqual(Object.keys(anchor).sort(), ["class", "href"]);
  assert.equal(anchor.href, `mailto:${encodeMailtoAddress(trickyEmail)}`);
  assert.equal(anchor.class, escapeHtml(trickyLook));
  assert.equal(plain(inner), trickyEmail);

  const rendered = renderToStaticMarkup(
    React.createElement(MailAddress, { email: trickyEmail, inText: true }),
  );
  assert.ok(rendered.startsWith("<span><!--email_off--><a "));
  assert.ok(rendered.endsWith("</a><!--/email_off--></span>"));
  assert.doesNotMatch(rendered, /<img\b/i);
});

test("home page uses fail-closed homeSessionTarget and guide routes reject unknown slugs before loadPublicSite", () => {
  const homeSource = readFileSync(at("src/app/(en)/page.tsx"), "utf8");
  assert.match(homeSource, /homeSessionTarget\(getIdentityStore,\s*token\)/);
  assert.doesNotMatch(homeSource, /getIdentityStore\(\)\.currentSession/);
  assert.match(homeSource, /if\s*\(target\)\s*redirect\(target\);/);
  assert.doesNotMatch(homeSource, /try\s*\{[\s\S]*redirect\(/);

  for (const file of [
    "src/app/(en)/guides/[slug]/page.tsx",
    "src/app/(zh)/zh/guides/[slug]/page.tsx",
  ]) {
    const source = readFileSync(at(file), "utf8");
    const bodyStart = source.indexOf("export default async function");
    assert.ok(bodyStart >= 0, file);
    const body = source.slice(bodyStart);
    const checkPos = body.indexOf("const id = guideAt((await params).slug);");
    const notFoundPos = body.indexOf("if (!id) notFound();");
    const loadPos = body.indexOf("await loadPublicSite()");
    assert.ok(checkPos >= 0 && notFoundPos > checkPos, file);
    assert.ok(loadPos > notFoundPos, `${file}: loadPublicSite after guideAt`);
  }
});

test("public-pages ADRs cite existing test files and document the same-document anchor exception", () => {
  const adrs = [
    "docs/decisions/adr-public-pages-per-language-root-layouts.md",
    "docs/decisions/adr-public-site-dynamic-fail-closed-single-origin.md",
    "docs/decisions/adr-public-content-in-code-with-schema-locked-privacy-test.md",
  ];
  let citedTestFiles = 0;
  for (const adr of adrs) {
    const text = readFileSync(at(adr), "utf8");
    for (const [, path] of text.matchAll(/`(tests\/[^`\s]+)`/g)) {
      citedTestFiles += 1;
      assert.ok(
        existsSync(at(path)),
        `${adr} cites nonexistent test file: ${path}`,
      );
    }
  }
  assert.ok(citedTestFiles >= 4);
  const singleOriginAdr = readFileSync(
    at("docs/decisions/adr-public-site-dynamic-fail-closed-single-origin.md"),
    "utf8",
  );
  assert.match(singleOriginAdr, /same-document `#…` anchors[\s\S]*#see/);
  assert.match(singleOriginAdr, /relative fragment links/);
});

test("Settings: the row, what the switch does each way, and what became of a click", async () => {
  assert.deepEqual(
    [publicPagesName, publicPagesRow, publicPagesNote(false)],
    [
      "Public pages",
      "Show the home page, guides, privacy notice and terms to everyone.",
      "Visitors to the home page go straight to sign in.",
    ],
  );
  assert.equal(
    publicPagesNote(true),
    "Anyone can read them, and search engines can list them. You’re signed in, so the home page sends you to the app; use a private window to see it.",
  );
  assert.equal(switchFailed, "Couldn’t change it. Nothing changed.");
  assert.equal(
    switchUnknown,
    "Couldn’t tell whether it changed. Reload to check.",
  );

  const answer = (status: number, result: unknown) =>
    readSwitchReply({ status, result: result as never });
  const ok = (data: unknown) => ({ code: 0, message: "", data });
  // Only the server's own word counts.
  assert.deepEqual(answer(200, ok({ enabled: true })), {
    kind: "saved",
    enabled: true,
  });
  assert.deepEqual(answer(200, ok({ enabled: false })), {
    kind: "saved",
    enabled: false,
  });
  // A refusal wrote nothing.
  for (const status of [400, 401, 403, 413, 503])
    assert.deepEqual(answer(status, { code: "x", message: "" }), {
      kind: "failed",
    });
  // A 429 never ran, whoever sent it and in whatever form.
  assert.deepEqual(answer(429, null), { kind: "failed" });
  // An answer that is lost or cannot be read may hide a change.
  assert.deepEqual(readSwitchReply(null), { kind: "unknown" });
  for (const status of [200, 502, 503])
    assert.deepEqual(answer(status, null), { kind: "unknown" });
  for (const result of [
    ok(null),
    ok({}),
    ok({ enabled: "true" }),
    { code: "x", data: { enabled: true } },
  ])
    assert.deepEqual(answer(200, result), { kind: "unknown" });

  // Choice keys include Home/End alongside Space/Enter/Arrows; Tab stays free.
  for (const key of [
    " ",
    "Enter",
    "Home",
    "End",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
  ])
    assert.equal(isSwitchChoiceKey(key), true, key);
  for (const key of ["Tab", "Escape", "Shift", "a", "PageDown"])
    assert.equal(isSwitchChoiceKey(key), false, key);

  // Refreshed state clears stale errors only when the server value changed.
  assert.deepEqual(
    syncLoadedSwitch({ saved: true, status: switchFailed }, { enabled: false }),
    { saved: false, status: "" },
  );
  assert.deepEqual(
    syncLoadedSwitch(
      { saved: false, status: switchUnknown },
      { enabled: true },
    ),
    { saved: true, status: "" },
  );
  assert.deepEqual(
    syncLoadedSwitch({ saved: true, status: switchFailed }, { enabled: true }),
    { saved: true, status: switchFailed },
  );
  assert.deepEqual(
    syncLoadedSwitch(
      { saved: false, status: switchUnknown },
      { enabled: false },
    ),
    { saved: false, status: switchUnknown },
  );

  // Switch mutex drops overlapping runs and always unlocks in finally.
  const gate = createSwitchGate();
  assert.equal(gate.isBusy(), false);
  let finishFirst!: () => void;
  let calls = 0;
  const first = gate.run(async () => {
    calls += 1;
    await new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
  });
  assert.equal(gate.isBusy(), true);
  assert.equal(
    await gate.run(async () => {
      calls += 1;
    }),
    false,
  );
  assert.equal(calls, 1);
  finishFirst();
  assert.equal(await first, true);
  assert.equal(gate.isBusy(), false);

  // Async rejection unlocks the gate.
  await assert.rejects(
    gate.run(async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(gate.isBusy(), false);

  // Synchronous throw unlocks the gate too.
  await assert.rejects(
    gate.run(() => {
      throw new Error("sync-boom");
    }),
    /sync-boom/,
  );
  assert.equal(gate.isBusy(), false);

  // Subsequent run succeeds once unlocked.
  assert.equal(
    await gate.run(async () => {
      calls += 1;
    }),
    true,
  );
  assert.equal(calls, 2);
});
