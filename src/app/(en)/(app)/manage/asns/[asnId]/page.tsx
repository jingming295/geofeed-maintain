import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PrefixManager } from "@/components/catalog/prefix-manager";
import { RecordHeader } from "@/components/app/record-header";
import { loadOverview } from "@/server/overview";
import { pageSort, parseAsnId } from "@/modules/catalog/domain/prefix";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";

export const metadata: Metadata = {
  title: "Prefixes · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// Page gate only. The list actions re-check the session inside their
// own authorized transaction; this check never becomes durable authority.
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ asnId: string }>;
  searchParams: Promise<{ sort?: string | string[] }>;
}) {
  try {
    await requirePageIdentity("private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
  const { asnId } = await params;
  // The list's order lives in the address; one the page cannot read opens the
  // default network order rather than an error.
  const { sort } = await searchParams;
  // A malformed path id renders 404 here instead of a working-looking page
  // whose first fetch fails with unrelated validation copy. A well-formed id
  // is also what makes the client's URL interpolation safe.
  try {
    parseAsnId(asnId);
  } catch {
    notFound();
  }
  const record = await loadOverview()
    .then((overview) => overview.asns.find((asn) => asn.id === asnId) ?? null)
    .catch(() => null);
  // Red-team E3-F1: a well-formed id the account does not own answers 404,
  // the same way a malformed one does — this page is one record's page, and an
  // empty shell must not render as if the record existed. Foreign and unknown
  // stay indistinguishable at the page layer, exactly like the API layer.
  if (!record) notFound();
  return (
    <section>
      <RecordHeader
        asnId={asnId}
        record={record}
        page="prefixes"
        note="Saving never publishes: the public link keeps its last published version until you publish a new one."
      />
      <div className="ledger-panel">
        {/* The retired count heads the list, above the rows it marks; a save's
            refresh reads it again with the sentence. */}
        <PrefixManager
          asnId={asnId}
          asNumber={record?.asNumber}
          retired={record?.retired ?? 0}
          initialSort={pageSort(sort)}
        />
      </div>
    </section>
  );
}
