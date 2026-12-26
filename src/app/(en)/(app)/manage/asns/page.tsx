import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AsnManager, type FeedState } from "@/components/catalog/asn-manager";
import { DraftTail } from "@/components/app/draft-waiting-link";
import { Words } from "@/components/ui/words";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { readIdentityRuntimeConfig } from "@/server/identity/config";
import { requirePageIdentity } from "@/server/identity/page";
import { loadAsnList } from "@/server/catalog/page-data";
import { loadOverview } from "@/server/overview";

export const metadata: Metadata = {
  title: "Your ASNs · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// The page's sentence, from the aggregate the sidebar already read. A failed
// read leaves the plain name: the list below reports its own state.
async function title(): Promise<React.ReactNode> {
  const overview = await loadOverview().catch(() => null);
  if (!overview) return "Your ASNs";
  const { asns } = overview;
  if (asns.length === 0) return "No networks yet.";
  const published = asns.filter((asn) => asn.version !== null).length;
  const drafts = asns.filter((asn) => asn.pending && !asn.blocked).length;
  return (
    <Words className="block">
      {asns.length === 1 ? "1 network" : `${asns.length} networks`}, {published}{" "}
      published.{" "}
      {drafts > 0 ? (
        <DraftTail
          href="/app#pending"
          text={
            drafts === 1
              ? "One draft is waiting."
              : `${drafts} drafts are waiting.`
          }
        />
      ) : null}
    </Words>
  );
}

// Page gate only. The list and add actions re-check the session inside their own
// authorized transaction; this check never becomes durable authority.
export default async function Page() {
  try {
    await requirePageIdentity("private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
  const [heading, initial, overview] = await Promise.all([
    title(),
    loadAsnList(),
    loadOverview().catch(() => null),
  ]);
  const feedHints: Record<string, FeedState> = Object.fromEntries(
    (overview?.asns ?? []).map((asn) => [
      asn.publicId,
      asn.version !== null && !asn.blocked ? "published" : "missing",
    ]),
  );
  return (
    <AsnManager
      title={heading}
      initial={initial}
      feedOrigin={readIdentityRuntimeConfig().origin}
      feedHints={feedHints}
    />
  );
}
