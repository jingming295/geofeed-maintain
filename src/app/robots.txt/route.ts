import { siteUrl } from "@/content/public-pages";
import { noStoreHeaders } from "@/server/identity/http";
import { loadPublicSite } from "@/server/public-site";

// Nothing is off limits, and the sitemap is named (epic 11, AD-25). Written per
// request and never stored: a proxy that kept the 404 of a closed site would
// hide the pages for a while after they open.
export async function GET(): Promise<Response> {
  const site = await loadPublicSite();
  if (!site.open)
    return new Response("Not found.\n", {
      status: 404,
      headers: noStoreHeaders,
    });
  return new Response(
    `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl(site.origin, "/sitemap.xml")}\n`,
    { headers: noStoreHeaders },
  );
}
