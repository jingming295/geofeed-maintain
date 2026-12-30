import { siteName, siteUrl } from "@/content/public-pages";

/*
 * A note for search engines, in schema.org's words: what the site is called.
 * Google reads it on a site's home page alone, so only `/` draws it. The
 * address is written as in that page's canonical and in the sitemap. `<` is
 * escaped, so that no value can close the script it stands in.
 */
export function SiteNameMarkup({ origin }: { origin: string }) {
  const site = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: siteName,
    url: siteUrl(origin, "/"),
  };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify(site).replace(/</g, "\\u003c"),
      }}
    />
  );
}
