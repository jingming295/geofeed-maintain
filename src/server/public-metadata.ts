import type { Metadata } from "next";
import {
  languages,
  pageVersion,
  pageVersions,
  siteName,
  siteUrl,
  type PublicLanguage,
  type PublicPageId,
} from "@/content/public-pages";

/*
 * What <head> says about one public page: its title and description, its own
 * URL, the same page in the other languages (`x-default` is the English one),
 * and what a shared link shows. Every URL is written whole on the given origin,
 * so no `metadataBase` is needed and none is set.
 */
export function pageMetadata(
  origin: string,
  id: PublicPageId,
  language: PublicLanguage,
): Metadata {
  const page = pageVersion(id, language);
  const url = siteUrl(origin, page.path);
  const { preview } = languages[page.language];
  return {
    title: page.title,
    description: page.description,
    alternates: {
      canonical: url,
      languages: {
        ...Object.fromEntries(
          pageVersions(id).map((version) => [
            languages[version.language].tag,
            siteUrl(origin, version.path),
          ]),
        ),
        "x-default": siteUrl(origin, pageVersion(id, "en").path),
      },
    },
    openGraph: {
      type: "website",
      siteName,
      title: page.title,
      description: page.description,
      url,
      images: [
        {
          url: siteUrl(origin, preview.path),
          width: 1200,
          height: 630,
          type: "image/png",
          alt: preview.alt,
        },
      ],
    },
  };
}
