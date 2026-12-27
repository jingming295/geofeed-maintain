import "server-only";
import { notFound } from "next/navigation";
import { LegalPage } from "@/components/public/legal";
import { terms } from "@/content/terms.zh";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("terms", "zh");

// The terms of use in Simplified Chinese.
export default async function ChineseTerms() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return (
    <LegalPage id="terms" language="zh" origin={site.origin} words={terms} />
  );
}
