import "server-only";
import { notFound } from "next/navigation";
import { LegalPage } from "@/components/public/legal";
import { terms } from "@/content/terms.en";
import { loadPublicSite, publicMetadata } from "@/server/public-site";

export const generateMetadata = () => publicMetadata("terms", "en");

// What somebody accepts by creating an account, in English.
export default async function EnglishTerms() {
  const site = await loadPublicSite();
  if (!site.open) notFound();
  return (
    <LegalPage id="terms" language="en" origin={site.origin} words={terms} />
  );
}
