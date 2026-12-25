import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { FeedVersions } from "@/components/catalog/feed-versions";
import { RecordHeader } from "@/components/app/record-header";
import { loadOverview } from "@/server/overview";
import { parseAsnId } from "@/modules/catalog/domain/prefix";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";

export const metadata: Metadata = {
  title: "Versions · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// Page gate only. The list and the restore re-check the session inside their own
// authorized transaction; this check never becomes durable authority.
export default async function Page({
  params,
}: {
  params: Promise<{ asnId: string }>;
}) {
  try {
    await requirePageIdentity("private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
  const { asnId } = await params;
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
  // Red-team E3-F1: a foreign or unknown well-formed id answers 404 here too,
  // never an empty shell that renders as if the record existed.
  if (!record) notFound();
  return (
    <section>
      <RecordHeader
        asnId={asnId}
        record={record}
        page="versions"
        note="Keeps the current version and four older ones. Restoring changes only what the public link serves."
      />
      <div className="ledger-panel">
        <FeedVersions asnId={asnId} />
      </div>
    </section>
  );
}
