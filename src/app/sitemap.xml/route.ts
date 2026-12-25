import { pageVersions, publicPages, siteUrl } from "@/content/public-pages";
import { noStoreHeaders } from "@/server/identity/http";
import { loadPublicSite } from "@/server/public-site";

// Every public page in every language it exists in, one URL each (epic 11,
// AD-25). Which pages are each other's translation is said in their <head>.
export async function GET(): Promise<Response> {
  const site = await loadPublicSite();
  if (!site.open)
    return new Response("Not found.\n", {
      status: 404,
      headers: noStoreHeaders,
    });
  const urls = publicPages
    .flatMap(({ id }) => pageVersions(id))
    .map(({ path }) => `  <url><loc>${siteUrl(site.origin, path)}</loc></url>`);
  return new Response(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls,
      "</urlset>",
      "",
    ].join("\n"),
    {
      headers: {
        ...noStoreHeaders,
        "Content-Type": "application/xml; charset=utf-8",
      },
    },
  );
}
