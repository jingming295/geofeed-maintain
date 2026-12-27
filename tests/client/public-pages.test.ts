import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  publicPagesName,
  publicPagesNote,
  publicPagesRow,
  readSwitchReply,
  switchFailed,
  switchUnknown,
} from "../../src/components/app/public-pages-settings-view";
import { GuidePage } from "../../src/components/public/guides";
import { HomePage } from "../../src/components/public/home";
import {
  announcedBlocks,
  legend,
  movingBlock,
  publicFile,
  stripRuns,
} from "../../src/content/demo";
import { frame as englishFrame } from "../../src/content/frame.en";
import { frame as chineseFrame } from "../../src/content/frame.zh";
import { guides as englishGuides } from "../../src/content/guides.en";
import { guides as chineseGuides } from "../../src/content/guides.zh";
import { home as englishHome } from "../../src/content/home.en";
import { home as chineseHome } from "../../src/content/home.zh";
import {
  guideAt,
  guideIds,
  languages,
  pageUrl,
  pageVersion,
  pageVersions,
  publicLanguages,
  publicPages,
  siteName,
  siteUrl,
  type GuideId,
  type PublicLanguage,
  type PublicPageId,
} from "../../src/content/public-pages";
import { siteFacts } from "../../src/content/site-facts";
import type { GuideWords, HomeWords } from "../../src/content/words";
import { pageMetadata } from "../../src/server/public-metadata";

/*
 * Epic 11, tickets 1 and 3: what holds for every public page before a browser
 * opens it. The list of pages is exactly the pages there are, all languages of a
 * page are built alike, every link leads to something that is there, and what a
 * page writes about itself comes from the list and the configured origin alone.
 * The sentences themselves are not repeated here: they are `src/content/`, and
 * may change there alone. The demonstration's other states are
 * `public-demo.test.ts`, and which entry of an article's contents is marked is
 * `public-contents.test.ts`.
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

// Every page of the list, drawn as the server draws it. A page added to the
// list does not compile until it is here in each of its languages; a guide
// comes by itself, and does not compile until both languages have its words.
const homeWords: Record<PublicLanguage, HomeWords> = {
  en: englishHome,
  zh: chineseHome,
};
type Drawn = Record<PublicLanguage, (from: string) => string>;
const inEach = (
  draw: (language: PublicLanguage, origin: string) => ReactElement,
) =>
  Object.fromEntries(
    publicLanguages.map((language) => [
      language,
      (from: string) => renderToStaticMarkup(draw(language, from)),
    ]),
  ) as Drawn;
const drawn: Record<PublicPageId, Drawn> = {
  home: inEach((language, origin) =>
    React.createElement(HomePage, {
      language,
      origin,
      words: homeWords[language],
    }),
  ),
  ...(Object.fromEntries(
    guideIds.map((id) => [
      id,
      inEach((language, origin) =>
        React.createElement(GuidePage, { id, language, origin }),
      ),
    ]),
  ) as Record<GuideId, Drawn>),
};
const isGuide = (id: PublicPageId): id is GuideId =>
  guideIds.some((guide) => guide === id);
const guideWords: Record<PublicLanguage, Record<GuideId, GuideWords>> = {
  en: englishGuides,
  zh: chineseGuides,
};
/** A guide's own words, without the page around them. */
const articleOf = (id: GuideId, language: PublicLanguage) => {
  const { sections, sources, ...rest } = guideWords[language][id].article({
    guide: (to, section) => pageUrl(origin, to, language, section),
    register: { label: "Create", href: `${origin}/identity/register` },
  });
  assert.ok(sources, `${id} in ${language} names no sources`);
  return {
    ...rest,
    sources,
    sections: sections.map(({ body, ...section }) => ({
      ...section,
      html: renderToStaticMarkup(body),
    })),
  };
};
const everyPage = publicPages.flatMap(({ id }) =>
  pageVersions(id).map((version) => ({
    id,
    ...version,
    html: drawn[id][version.language](origin),
  })),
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
  // A guide's address ends in its name, the same in every language, and only the
  // name letter for letter finds it.
  for (const { id, language, path } of everyPage.filter(({ id }) =>
    isGuide(id),
  ))
    assert.equal(
      path,
      `${language === "en" ? "" : `/${language}`}/guides/${id}`,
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
      const outline = headings(drawn[id][language](origin));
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
    // What only this page links to, besides the other guides.
    const own = isGuide(id)
      ? articleOf(id, language)
      : { sections: [], sources: [] };
    const hrefs = [...new Set(tags(html, "a").map(({ href }) => href))].sort();
    assert.deepEqual(
      hrefs,
      [
        "#main",
        ...pageVersions(id).map(({ path }) => siteUrl(origin, path)),
        home,
        pageUrl(origin, "home", language, "guides"),
        ...guideIds.map((guide) => pageUrl(origin, guide, language)),
        ...inTheApp,
        owner.url,
        issuesUrl,
        sourceUrl,
        `mailto:${email}`,
        ...(isGuide(id)
          ? ["#sources"]
          : [pageUrl(origin, "ip-wrong-country", language, "wait")]),
        ...own.sections.flatMap(({ id, html }) => [
          `#${id}`,
          ...tags(html, "a").map(({ href }) => href),
        ]),
        ...own.sources.map(({ href }) => href),
      ]
        .filter((href, i, all) => all.indexOf(href) === i)
        // A page does not link to itself, except the home page by its logo.
        .filter((href) => href !== url || href === home)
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
    const moved = drawn[id][language]("https://two.example");
    assert.equal(moved, html.replaceAll(origin, "https://two.example"), label);
    // On a phone a link in a sentence is higher than its line, so two of them
    // in one paragraph, item or cell would take each other's presses.
    for (const [, , inside] of html.matchAll(
      /<(p|li|dd)\b[^>]*>([\s\S]*?)<\/\1>/g,
    ))
      assert.ok(tags(inside, "a").length <= 1, `${label}: ${textOf(inside)}`);
  }
});

test("the words are all there: no slot left open, and the other language says its own name in its own tongue", () => {
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    assert.doesNotMatch(html, /[{}]|undefined|\[object/, label);
    for (const other of pageVersions(id).filter(
      (version) => version.language !== language,
    )) {
      const { tag, name } = languages[other.language];
      const links = [...html.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].filter(
        ([, , text]) => text === name,
      );
      assert.equal(links.length, 2, `${label}: header and footer`);
      for (const [, attributes] of links) {
        assert.ok(attributes.includes(`lang="${tag}"`), label);
        assert.ok(attributes.includes(`hrefLang="${tag}"`), label);
      }
    }
  }
});

test("the address is written once, as a link, where Cloudflare leaves it alone", () => {
  const { email } = siteFacts();
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    const kept = [
      ...html.matchAll(/<!--email_off-->([\s\S]*?)<!--\/email_off-->/g),
    ].map(([, inside]) => inside);
    assert.equal(kept.length, 1, label);
    assert.match(kept[0], /^<a href="mailto:[^"]+" class="[^"]+">[^<]+<\/a>$/);
    assert.equal(kept[0].split(email).length, 3, label);
    // Nothing else in the page looks like one (`@container` is a class).
    assert.doesNotMatch(
      html.replace(/<!--email_off-->[\s\S]*?<!--\/email_off-->/g, ""),
      /[\w.+-]@[\w-]+\.|mailto:/,
      label,
    );
  }
});

test("the head: title, description, address, languages and share data, all on the configured origin", () => {
  for (const from of [origin, "https://two.example"])
    for (const { id, language, path, title, description } of everyPage) {
      const url = siteUrl(from, path);
      const { preview } = languages[language];
      assert.deepEqual(pageMetadata(from, id, language), {
        title,
        description,
        alternates: {
          canonical: url,
          languages: {
            en: pageUrl(from, id, "en"),
            "zh-Hans": pageUrl(from, id, "zh"),
            "x-default": pageUrl(from, id, "en"),
          },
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
  for (const each of ["title", "description", "heading"] as const) {
    const said = everyPage.map((page) => page[each]);
    assert.equal(new Set(said).size, said.length, each);
  }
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
  for (const language of publicLanguages) {
    const { count, rest } = homeWords[language].steps.first;
    assert.equal(/\d+/.exec(count)?.[0], String(blocks), language);
    assert.equal(
      /\d+/.exec(rest)?.[0],
      String(blocks - announcedBlocks.length),
      language,
    );
  }
});

test("without scripts the demonstration only tells: nothing to press, and a sentence where each button will be", () => {
  for (const language of publicLanguages) {
    const html = drawn.home[language](origin);
    const band = /<section aria-labelledby="try"[\s\S]*?<\/section>/.exec(html);
    assert.ok(band, language);
    assert.doesNotMatch(
      band[0],
      /<(a|button|input|select)\b|\brole=|tabindex|aria-(pressed|disabled|live)=/i,
      language,
    );
    const { cities, step2, step3, publish, wait, buttons } =
      homeWords[language].demo;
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

test("a guide is built alike in every language: its parts, its examples, its links and its sources", () => {
  // Some of the pages it links to have a version in each language.
  const target = (href: string) => {
    const page = everyPage.find(
      ({ path }) => siteUrl(origin, path) === href.split("#")[0],
    );
    if (page) return [page.id, href.split("#")[1]];
    const { host, pathname } = new URL(href);
    return host + pathname.replace(/^\/(en|zh-cn)\//, "/");
  };
  const partsOf = (html: string) => [
    ...tags(html, "a").map(({ href }) => target(href)),
    ...[...html.matchAll(/<(p|ul|ol|li|dl|dt|dd)\b/g)].map(([, name]) => name),
    // The lines of a file or a record, sign and all.
    ...[...html.matchAll(/<li class="grid [^>]*>[\s\S]*?<\/li>/g)].map(
      ([line]) => textOf(line),
    ),
  ];
  for (const id of guideIds) {
    const [first, ...others] = publicLanguages.map((language) => {
      const { sections, sources } = articleOf(id, language);
      return {
        sections: sections.map(({ id, html }) => [id, ...partsOf(html)]),
        sources: sources.map(({ href }) => target(href)),
      };
    });
    assert.ok(first.sections.length > 4 && first.sources.length > 4, id);
    for (const other of others) assert.deepEqual(other, first, id);
  }
});

test("a guide's contents name every section and the sources, beside the text and folded up", () => {
  const frames = { en: englishFrame, zh: chineseFrame };
  for (const { id, language, html } of everyPage.filter(({ id }) =>
    isGuide(id),
  )) {
    const label = `${id} in ${language}`;
    const { inThisGuide } = frames[language].article;
    const sections = headings(html).filter(
      ({ level, id }) => level === 2 && id !== "next",
    );
    assert.equal(sections.at(-1)?.id, "sources", label);
    const contents = [
      ...html.matchAll(/<nav aria-label="([^"]*)"[^>]*>([\s\S]*?)<\/nav>/g),
    ].filter(([, name]) => name === inThisGuide);
    assert.equal(contents.length, 2, label);
    for (const [, , list] of contents)
      assert.deepEqual(
        [...list.matchAll(/<a href="#([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(
          ([, id, text]) => [id, text],
        ),
        sections.map(({ id, text }) => [id, text]),
        label,
      );
    assert.match(html, /<details class/, `${label}: folded until pressed`);
    // Which section is being read is for the script to say.
    assert.doesNotMatch(html, /aria-current/, label);
  }
});

test("a guide has one way to sign up, after its first section, and in Chinese it says that comes in English", () => {
  for (const id of guideIds)
    for (const language of publicLanguages) {
      const label = `${id} in ${language}`;
      const { sections } = articleOf(id, language);
      const boxes = sections.map(({ html }) =>
        [
          ...html.matchAll(
            /<p\b[^>]*>([^<]*)<\/p><a href="[^"]*\/identity\/register"/g,
          ),
        ].map(([, words]) => words),
      );
      assert.equal(boxes.flat().length, 1, label);
      assert.equal(boxes[0].length, 0, label);
      if (language === "zh") assert.match(boxes.flat()[0], /注册.*英文/, label);
    }
});

test("a guide's facts: from the organizations themselves, and compared with them on one day", () => {
  // Whoever adds a source from anywhere else has to say here why it counts.
  const official =
    /(^|\.)(rfc-editor\.org|iana\.org|ripe\.net|apnic\.net|arin\.net|lacnic\.net|registro\.br|afrinic\.net|cloudflare\.com|google\.com|maxmind\.com|ipinfo\.io|shopify\.com|netflix\.com|stripe\.com|gov\.uk)$/;
  const day: Record<PublicLanguage, (date: string) => string> = {
    en: (date) => /\d+ [A-Z][a-z]+ \d{4}/.exec(date)?.[0] ?? date,
    zh: (date) => {
      const [, year, month, day] =
        /(\d+) 年 (\d+) 月 (\d+) 日/.exec(date) ?? [];
      return new Date(Date.UTC(+year, +month - 1, +day)).toLocaleDateString(
        "en-GB",
        { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" },
      );
    },
  };
  for (const id of guideIds) {
    const days = publicLanguages.map((language) => {
      const label = `${id} in ${language}`;
      const { date, sections, sources } = articleOf(id, language);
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
      assert.equal(typeof date, "string", label);
      return day[language](date as string);
    });
    assert.match(days[0], /^\d+ [A-Z][a-z]+ \d{4}$/, id);
    assert.equal(new Set(days).size, 1, `${id}: ${days.join(", ")}`);
  }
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

test("who runs the site: every fact is known, so no page shows one as missing", () => {
  const missing = (value: unknown, name: string): string[] =>
    value === null
      ? [name]
      : typeof value === "object"
        ? Object.entries(value as object).flatMap(([key, each]) =>
            missing(each, name ? `${name}.${key}` : key),
          )
        : [];
  // A fact that is `null` is named here until somebody fills it in.
  assert.deepEqual(missing(siteFacts(), ""), []);
});

test("Settings: the row, what the switch does each way, and what became of a click", () => {
  assert.deepEqual(
    [publicPagesName, publicPagesRow, publicPagesNote(false)],
    [
      "Public pages",
      "Show the home page and guides to everyone.",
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
});
