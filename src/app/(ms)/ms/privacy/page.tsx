import "server-only";
import { notFound } from "next/navigation";
import { LegalPage } from "@/components/public/legal";
import { privacy } from "@/content/privacy.ms";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("privacy", "ms");

// The privacy notice in Malay.
export default async function MalayPrivacyNotice() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return (
    <LegalPage
      id="privacy"
      language="ms"
      origin={site.origin}
      words={privacy}
    />
  );
}
