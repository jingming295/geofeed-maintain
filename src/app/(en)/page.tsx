import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { HomePage } from "@/components/public/home";
import { SiteNameMarkup } from "@/components/public/site-name-markup";
import { home } from "@/content/home.en";
import { homeSessionTarget } from "@/server/home-session";
import { identityCookieName } from "@/server/identity/http";
import { getIdentityStore } from "@/server/identity/runtime";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const dynamic = "force-dynamic";

export const generateMetadata = () => publicMetadata("home", "en");

// The site's front door. Whoever is signed in goes on into the application, or
// to finish email or two-step verification first; a session cookie that cannot
// be checked fails closed to sign in. Everybody else gets the landing page
// while the public pages are open, and is sent to sign in while they are not.
// This page alone also tells search engines what the site is called.
export default async function Home() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  const target = await homeSessionTarget(getIdentityStore, token);
  if (target) redirect(target);
  const site = await loadPublicSite();
  if (!site.open) redirect("/identity/login");
  return (
    <>
      <SiteNameMarkup origin={site.origin} />
      <HomePage language="en" origin={site.origin} words={home} />
    </>
  );
}
