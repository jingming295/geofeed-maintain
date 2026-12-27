import "server-only";
import { notFound } from "next/navigation";
import { LegalPage } from "@/components/public/legal";
import { privacy } from "@/content/privacy.en";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("privacy", "en");

// What the site stores about its visitors and account holders, in English.
export default async function EnglishPrivacyNotice() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return (
    <LegalPage
      id="privacy"
      language="en"
      origin={site.origin}
      words={privacy}
    />
  );
}
