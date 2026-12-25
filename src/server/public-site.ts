import "server-only";
import { cache } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import type { PublicLanguage, PublicPageId } from "@/content/public-pages";
import { readPublicPages } from "@/infra/db/public-pages-settings";
import { faultCode, logLine } from "@/infra/logging/redact";
import { readIdentityRuntimeConfig } from "@/server/identity/config";
import { getPool } from "@/server/identity/runtime";
import { pageMetadata } from "@/server/public-metadata";

export type PublicSite = { open: false } | { open: true; origin: string };

// The requests that have their line in the log. When `/` sends a visitor on,
// Next.js draws its head once more, in a render where `cache` starts empty: still
// one request, and worth one line.
const reported = new WeakSet<object>();

/**
 * Whether the public pages are open to everyone, and the origin their URLs are
 * written with (epic 11, AD-22 and AD-23). Every public page, robots.txt and the
 * sitemap ask this and nothing else, once per request, so a page's head and
 * body never disagree and a flip of the switch shows on the next request. A
 * switch that cannot be read is off: visitors get what they get without the
 * public pages.
 */
export const loadPublicSite = cache(async (): Promise<PublicSite> => {
  // Not in the `try`: this throws to tell Next.js that the answer belongs to
  // the request. Without it a build that knows the origin would settle these
  // pages as 404 for good.
  await connection();
  try {
    const { origin } = readIdentityRuntimeConfig();
    return (await readPublicPages(getPool()))
      ? { open: true, origin }
      : { open: false };
  } catch (error) {
    // Next.js hands out one such object per request; nothing in it is read.
    const request = await headers();
    if (!reported.has(request)) {
      reported.add(request);
      console.error(
        logLine("public", "switch_unreadable", { error: faultCode(error) }),
      );
    }
    return { open: false };
  }
});

/** The head of one public page; nothing while the pages are closed. */
export async function publicMetadata(
  id: PublicPageId,
  language: PublicLanguage,
): Promise<Metadata> {
  const site = await loadPublicSite();
  return site.open ? pageMetadata(site.origin, id, language) : {};
}
