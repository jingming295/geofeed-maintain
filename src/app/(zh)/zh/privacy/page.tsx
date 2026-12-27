import "server-only";
import { notFound } from "next/navigation";
import { LegalPage } from "@/components/public/legal";
import { privacy } from "@/content/privacy.zh";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("privacy", "zh");

// The privacy notice in Simplified Chinese.
export default async function ChinesePrivacyNotice() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return (
    <LegalPage
      id="privacy"
      language="zh"
      origin={site.origin}
      words={privacy}
    />
  );
}
