import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  publicPagesName,
  publicPagesNote,
  publicPagesRow,
  readSwitchReply,
  switchFailed,
  switchUnknown,
} from "../../src/components/app/public-pages-settings-view";
import { HomePage } from "../../src/components/public/home";
import {
  announcedBlocks,
  legend,
  movingBlock,
  publicFile,
  stripRuns,
} from "../../src/content/demo";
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
import type { HomeWords } from "../../src/content/words";
import { pageMetadata } from "../../src/server/public-metadata";

/*
 * Epic 11, ticket 1: what holds for every public page before a browser opens
 * it. The list of pages is exactly the pages there are, all languages of a page
 * have the same headings, and what a page writes about itself comes from the
 * list and the configured origin alone. The sentences themselves are not
 * repeated here: they are `src/content/`, and may change there alone. The
 * demonstration's other states are `public-demo.test.ts`.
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
// list does not compile until it is here in each of its languages.
const homeWords: Record<PublicLanguage, HomeWords> = {
  en: englishHome,
  zh: chineseHome,
};
const drawn: Record<
  PublicPageId,
  Record<PublicLanguage, (from: string) => string>
> = {
  home: Object.fromEntries(
    publicLanguages.map((language) => [
      language,
      (from: string) =>
        renderToStaticMarkup(
          React.createElement(HomePage, {
            language,
            origin: from,
            words: homeWords[language],
          }),
        ),
    ]),
  ) as Record<PublicLanguage, (from: string) => string>,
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
const headings = (html: string) =>
  [...html.matchAll(/<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/g)].map(
    ([, level, attributes, inside]) => ({
      level: Number(level),
      id: /\bid="([^"]*)"/.exec(attributes)?.[1] ?? null,
      text: inside.replace(/<[^>]+>/g, ""),
    }),
  );

// The application and the sign-in pages are not public pages; every other page
// under `src/app` is one.
const publicRoutes = under("src/app").filter(
  (file) =>
    /(^|\/)page\.tsx$/.test(file) &&
    !/^\(en\)\/(\(app\)|identity)\//.test(file),
);
/** The file behind a page of the list, under its own language's root layout. */
const fileOf = ({ language, path }: { language: string; path: string }) =>
  `(${language})${path === "/" ? "" : path}/page.tsx`;

test("the list is exactly the public pages there are, each under its own language", () => {
  assert.deepEqual([...publicRoutes].sort(), everyPage.map(fileOf).sort());
  const paths = new Set(everyPage.map(({ path }) => path));
  assert.equal(paths.size, everyPage.length);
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
    const head = `generateMetadata = () => publicMetadata("${page.id}", "${page.language}");`;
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

test("a page's links: whole addresses on the configured origin, nothing in a new tab, and only pages that exist", () => {
  const { owner, issuesUrl, email, sourceUrl } = siteFacts();
  for (const { id, language, html } of everyPage) {
    const label = `${id} in ${language}`;
    const hrefs = [...new Set(tags(html, "a").map(({ href }) => href))].sort();
    assert.deepEqual(
      hrefs,
      [
        "#main",
        ...pageVersions(id).map(({ path }) => siteUrl(origin, path)),
        siteUrl(origin, pageVersion("home", language).path),
        `${origin}/app`,
        `${origin}/identity/register`,
        owner.url,
        issuesUrl,
        sourceUrl,
        `mailto:${email}`,
      ]
        .filter((href, i, all) => all.indexOf(href) === i)
        // A page does not link to itself, except the home page by its logo.
        .filter(
          (href) =>
            href !== siteUrl(origin, pageVersion(id, language).path) ||
            href === siteUrl(origin, pageVersion("home", language).path),
        )
        .sort(),
      label,
    );
    assert.doesNotMatch(html, /target="_blank"/, label);
    assert.ok(html.includes('id="main"'), label);
    // Under another address every one of its own links is the new one.
    const moved = drawn[id][language]("https://two.example");
    assert.equal(moved, html.replaceAll(origin, "https://two.example"), label);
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
            en: from,
            "zh-Hans": `${from}/zh`,
            "x-default": from,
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
  const titles = everyPage.map(({ title }) => title);
  assert.equal(new Set(titles).size, titles.length);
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

test("examples use only the numbers, blocks and names kept for examples", () => {
  // RFC 5398, RFC 5737, RFC 3849 and RFC 2606.
  const text = everyPage
    .map(({ html }) => html.replace(/<[^>]+>/g, " "))
    .join(" ");
  assert.deepEqual([...new Set(text.match(/\bAS\d+/g))], ["AS64496"]);
  for (const [address] of text.matchAll(/\b\d+\.\d+\.\d+\.\d+/g))
    assert.match(address, /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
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
      "Show the home page to everyone.",
      "Visitors to the home page go straight to sign in.",
    ],
  );
  assert.equal(
    publicPagesNote(true),
    "Anyone can read it, and search engines can list it. You’re signed in, so the home page sends you to the app; use a private window to see it.",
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
