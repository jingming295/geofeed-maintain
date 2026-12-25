/*
 * The public pages (epic 11): every page anybody can read without signing in,
 * and nothing else. Titles, language links, the sitemap, the header and the
 * footer all come from this one list, so a page that is in it is in all of
 * them. A page goes in once it exists; docs/public-pages.md says how to add one.
 *
 * Plain data, for the server, the browser and the tests alike: no React, no
 * Next.js, no database, and no domain name. The site's own address is the
 * configured origin, and `siteUrl` puts the two together.
 */

export const publicLanguages = ["en", "zh"] as const;
export type PublicLanguage = (typeof publicLanguages)[number];

export const siteName = "Geofeed Maintain";

/** What each language is called in HTML, and what it calls itself. */
export const languages = {
  en: {
    tag: "en",
    name: "English",
    /** The picture a shared link shows, 1200 × 630, and its words. */
    preview: {
      path: "/preview/en.png",
      alt: "“Put every address block in the right place.” above a row of address blocks in three grays on a paper-colored background.",
    },
  },
  zh: {
    tag: "zh-Hans",
    name: "中文",
    preview: {
      path: "/preview/zh.png",
      alt: "纸色背景上，大标题“把每一段 IP，标到对的地方。”下方是一排三种灰度的地址段。",
    },
  },
} as const satisfies Record<
  PublicLanguage,
  { tag: string; name: string; preview: { path: string; alt: string } }
>;

/** One language's version of a page. */
export type PublicPageVersion = {
  path: `/${string}`;
  title: string;
  description: string;
  /** The page's one H1. */
  heading: string;
};

type PublicPage = {
  id: string;
  kind: "home";
  /** English always; another language where the page exists in it. */
  versions: { en: PublicPageVersion } & Partial<
    Record<PublicLanguage, PublicPageVersion>
  >;
};

export const publicPages = [
  {
    id: "home",
    kind: "home",
    versions: {
      en: {
        path: "/",
        title: "Geofeed Maintain: write and publish your network’s geofeed",
        description:
          "Websites get your network’s country wrong? Say where each address block is, publish a file, and get one HTTPS link. For networks with their own AS number.",
        heading: "Put every address block in the right place.",
      },
      zh: {
        path: "/zh",
        title: "Geofeed Maintain：写好并公布你的 geofeed",
        description:
          "网站把你的网络认成别的国家了吗？标明每个地址段在哪里，发布文件，得到一个 HTTPS 链接。给有自己 AS 号的网络用。",
        heading: "把每一段 IP，标到对的地方。",
      },
    },
  },
] as const satisfies readonly PublicPage[];

export type PublicPageId = (typeof publicPages)[number]["id"];

/** The languages a page exists in, in the list's order, with each version. */
export function pageVersions(
  id: PublicPageId,
): (PublicPageVersion & { language: PublicLanguage })[] {
  const { versions }: PublicPage = publicPages.find((page) => page.id === id)!;
  return publicLanguages.flatMap((language) => {
    const version = versions[language];
    return version ? [{ language, ...version }] : [];
  });
}

/** The page in this language, or in English where it has no such version. */
export function pageVersion(
  id: PublicPageId,
  language: PublicLanguage,
): PublicPageVersion & { language: PublicLanguage } {
  const versions = pageVersions(id);
  return (
    versions.find((version) => version.language === language) ?? versions[0]
  );
}

/** One of the site's own URLs, whole. The home page has no slash at its end. */
export const siteUrl = (origin: string, path: string): string =>
  path === "/" ? origin : `${origin}${path}`;
