import "server-only";
import { notFound } from "next/navigation";
import { HomePage } from "@/components/public/home";
import { home } from "@/content/home.zh";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("home", "zh");

// The landing page in Simplified Chinese. The same for everyone who opens it:
// whether they are signed in is never asked, here or on any other public page.
export default async function ChineseHome() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return <HomePage language="zh" origin={site.origin} words={home} />;
}
