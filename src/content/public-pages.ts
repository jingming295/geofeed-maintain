import { head as malayNotice } from "./privacy-head.ms";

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

export const publicLanguages = ["en", "zh", "ms"] as const;
export type PublicLanguage = (typeof publicLanguages)[number];

export const siteName = "Geofeed Maintain";

const englishPreview = {
  path: "/preview/en.png",
  alt: "“Put every address block in the right place.” above a row of address blocks in three grays on a paper-colored background.",
};

/** What each language is called in HTML, and what it calls itself. */
export const languages = {
  en: {
    tag: "en",
    name: "English",
    /** The picture a shared link shows, 1200 × 630, and its words. */
    preview: englishPreview,
  },
  zh: {
    tag: "zh-Hans",
    name: "中文",
    preview: {
      path: "/preview/zh.png",
      alt: "纸色背景上，大标题“把每一段 IP，标到对的地方。”下方是一排三种灰度的地址段。",
    },
  },
  // The picture shows the landing page's heading, and there is none in Malay.
  ms: { tag: "ms", name: "Bahasa Melayu", preview: englishPreview },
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
  /**
   * How it is drawn. The landing page lists the guides and every footer the
   * legal pages, both in this list's order.
   */
  kind: "home" | "guide" | "legal";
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
        title: "Geofeed Maintain: geofeed generator and hosting",
        description:
          "Websites get your network’s country wrong? Say where each address block is, publish a file, and get one HTTPS link. For networks with their own AS number.",
        heading: "Put every address block in the right place.",
      },
      zh: {
        path: "/zh",
        title: "Geofeed Maintain：写好并托管 geofeed 的工具",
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
        title: "IP 定位不准，被认成别国怎么办：怎么改、要等多久",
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
        title: "Geofeed CSV format (RFC 8805) and common mistakes",
        description:
          "The five columns of a geofeed, a complete example with IPv4 and IPv6, and the mistakes that make readers skip a line.",
        heading: "Geofeed format and common mistakes",
      },
      zh: {
        path: "/zh/guides/geofeed-format",
        title: "geofeed CSV 格式（RFC 8805）和常见错误",
        description:
          "geofeed 一行五列，各写什么；一份 IPv4 和 IPv6 都有的完整例子；哪些写法会让别人跳过那一行。",
        heading: "geofeed 格式和常见错误",
      },
    },
  },
  {
    id: "privacy",
    kind: "legal",
    versions: {
      en: {
        path: "/privacy",
        title: "Privacy notice · Geofeed Maintain",
        description:
          "What Geofeed Maintain stores about you and why, how long it keeps it, who can see it and what you can ask for.",
        heading: "Privacy notice",
      },
      zh: {
        path: "/zh/privacy",
        title: "隐私说明 · Geofeed Maintain",
        description:
          "Geofeed Maintain 保存你的哪些资料、用来做什么、留多久、谁看得到，还有你可以要求什么。",
        heading: "隐私说明",
      },
      ms: { path: "/ms/privacy", ...malayNotice },
    },
  },
  {
    id: "terms",
    kind: "legal",
    versions: {
      en: {
        path: "/terms",
        title: "Terms of use · Geofeed Maintain",
        description:
          "What you accept when you create an account, what the site does for you, and what it doesn’t promise.",
        heading: "Terms of use",
      },
      zh: {
        path: "/zh/terms",
        title: "使用条款 · Geofeed Maintain",
        description:
          "注册账号就是同意这些：你要做到什么，网站替你做什么，不保证什么。",
        heading: "使用条款",
      },
    },
  },
] as const satisfies readonly PublicPage[];

type Listed = (typeof publicPages)[number];
export type PublicPageId = Listed["id"];
export type GuideId = Extract<Listed, { kind: "guide" }>["id"];
export type LegalId = Extract<Listed, { kind: "legal" }>["id"];

/** The languages this page exists in; of several pages, those they all do. */
export type LanguageOf<Id extends PublicPageId> = keyof Extract<
  Listed,
  { id: Id }
>["versions"];

/** The guides, in the order they are listed in. */
export const guideIds: readonly GuideId[] = publicPages.flatMap((page) =>
  page.kind === "guide" ? [page.id] : [],
);

/** The privacy notice and the terms, in the order they are listed in. */
export const legalIds: readonly LegalId[] = publicPages.flatMap((page) =>
  page.kind === "legal" ? [page.id] : [],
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

/** The languages every page exists in. */
const common: readonly PublicLanguage[] = publicLanguages.filter((language) =>
  publicPages.every(({ versions }) => language in versions),
);

/**
 * A page's other versions, by the place that offers them: the header and the
 * footer in the languages every page exists in, and the line under the date in
 * a language only some pages have.
 */
export function otherVersions(id: PublicPageId, language: PublicLanguage) {
  const others = pageVersions(id).filter(
    (version) => version.language !== language,
  );
  return {
    around: others.filter((version) => common.includes(version.language)),
    underDate: others.filter((version) => !common.includes(version.language)),
  };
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
