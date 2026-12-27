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
  /** How it is drawn. The landing page lists the guides, in this list's order. */
  kind: "home" | "guide";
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
  {
    id: "what-is-a-geofeed",
    kind: "guide",
    versions: {
      en: {
        path: "/guides/what-is-a-geofeed",
        title: "What is a geofeed? · Geofeed Maintain",
        description:
          "A geofeed is a public text file that says where a network’s address blocks are. What it looks like, what it does, who reads it and what it can’t do.",
        heading: "What is a geofeed?",
      },
      zh: {
        path: "/zh/guides/what-is-a-geofeed",
        title: "geofeed 是什么？· Geofeed Maintain",
        description:
          "geofeed 是一个公开的文本文件，写明一个网络的每一段 IP 地址在哪里。长什么样、有什么用、谁会来读、做不到什么。",
        heading: "geofeed 是什么？",
      },
    },
  },
  {
    id: "ip-wrong-country",
    kind: "guide",
    versions: {
      en: {
        path: "/guides/ip-wrong-country",
        title: "When your IP addresses show the wrong country: what to do",
        description:
          "Why websites put your IP addresses in the wrong country, how a geofeed corrects it, how long MaxMind and Google take, and when it can’t be fixed.",
        heading: "When your IP addresses show the wrong country",
      },
      zh: {
        path: "/zh/guides/ip-wrong-country",
        title: "IP 被认成别国怎么办：怎么改、要等多久",
        description:
          "网站为什么把你的 IP 认成别的国家，怎么用 geofeed 改正，MaxMind 和谷歌各要等多久，哪些情况改不了。",
        heading: "IP 被认成别国怎么办",
      },
    },
  },
  {
    id: "register-geofeed",
    kind: "guide",
    versions: {
      en: {
        path: "/guides/register-geofeed",
        title: "How to add your geofeed at RIPE, APNIC, ARIN and the others",
        description:
          "Websites find your geofeed through your registry. What to add at RIPE, APNIC, ARIN, LACNIC and AFRINIC, where it goes, and how to check it yourself.",
        heading: "Put your geofeed where others find it",
      },
      zh: {
        path: "/zh/guides/register-geofeed",
        title: "geofeed 怎么登记：RIPE、APNIC、ARIN 等五家",
        description:
          "网站从登记机构找到你的 geofeed。RIPE、APNIC、ARIN、LACNIC、AFRINIC 各填什么、填在哪里，填好以后怎么自己查。",
        heading: "怎么登记你的 geofeed",
      },
    },
  },
  {
    id: "geofeed-format",
    kind: "guide",
    versions: {
      en: {
        path: "/guides/geofeed-format",
        title: "Geofeed format (RFC 8805) and common mistakes",
        description:
          "The five columns of a geofeed, a complete example with IPv4 and IPv6, and the mistakes that make readers skip a line.",
        heading: "Geofeed format and common mistakes",
      },
      zh: {
        path: "/zh/guides/geofeed-format",
        title: "geofeed 格式（RFC 8805）和常见错误",
        description:
          "geofeed 一行五列，各写什么；一份 IPv4 和 IPv6 都有的完整例子；哪些写法会让别人跳过那一行。",
        heading: "geofeed 格式和常见错误",
      },
    },
  },
] as const satisfies readonly PublicPage[];

export type PublicPageId = (typeof publicPages)[number]["id"];
export type GuideId = Extract<
  (typeof publicPages)[number],
  { kind: "guide" }
>["id"];

/** The guides, in the order they are listed in. */
export const guideIds: readonly GuideId[] = publicPages.flatMap((page) =>
  page.kind === "guide" ? [page.id] : [],
);

/** The guide an address asks for, letter for letter; none for any other. */
export const guideAt = (slug: string): GuideId | undefined =>
  guideIds.find((id) => id === slug);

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

/** The URL of a page of the list, or of one of its sections. */
export const pageUrl = (
  origin: string,
  id: PublicPageId,
  language: PublicLanguage,
  section?: string,
): string =>
  siteUrl(
    origin,
    pageVersion(id, language).path + (section ? `#${section}` : ""),
  );
