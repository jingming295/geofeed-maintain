import { RecordTabs } from "@/components/app/record-tabs";
import type { OverviewAsn } from "@/infra/db/overview";
import { DraftTail } from "@/components/app/draft-waiting-link";
import { PageHeader } from "@/components/app/page-header";
import { unlocatedClause } from "@/components/app/record-hints";
import { Words } from "@/components/ui/words";

/*
 * The head of one ASN record: the trail back to My ASNs, the record's sentence,
 * and the switch between its two pages. `record` comes from the same aggregate
 * the sidebar reads; `null` (a failed read, or a record this account cannot see
 * and whose manager below says so) falls back to the page's plain name.
 */

const count = (value: number): string => value.toLocaleString("en-US");

function sentence(
  record: OverviewAsn,
  page: "prefixes" | "versions",
): React.ReactNode {
  const name = `AS${record.asNumber}`;
  // The aggregate's `prefixCount` is the located side of the CSV mouth and
  // `unlocated` the other side; what the record announces is both.
  const announced = record.prefixCount + record.unlocated;
  // The prefixes on a code ISO 3166 no longer lists are counted at the top of
  // the list below, beside their marks, not here: with this clause and the
  // draft tail they could push the masthead to a third line (record-hints.ts).
  const quiet = page === "prefixes" ? unlocatedClause(record.unlocated) : null;
  return (
    <Words className="block">
      {page === "prefixes"
        ? `${name} announces ${count(announced)} ${
            announced === 1 ? "prefix" : "prefixes"
          }.`
        : record.version !== null
          ? `${name} serves v${record.version}.`
          : `${name} has not been published.`}{" "}
      {quiet ? (
        <span className="text-muted-foreground">{quiet}</span>
      ) : null}{" "}
      {record.pending && !record.blocked ? (
        <DraftTail
          href={`/app?draft=${record.asNumber}#pending`}
          text="A draft is waiting."
        />
      ) : null}
    </Words>
  );
}

export function RecordHeader({
  asnId,
  record,
  page,
  note,
}: {
  asnId: string;
  record: OverviewAsn | null;
  page: "prefixes" | "versions";
  note?: string;
}) {
  const tabs = [
    { key: "prefixes", label: "Prefixes", href: `/manage/asns/${asnId}` },
    {
      key: "versions",
      label: "Versions",
      href: `/manage/asns/${asnId}/versions`,
    },
  ] as const;
  return (
    <>
      <PageHeader
        crumbs={[{ href: "/manage/asns", label: "My ASNs" }]}
        current={record ? `AS${record.asNumber}` : undefined}
        title={
          record
            ? sentence(record, page)
            : page === "prefixes"
              ? "Prefixes"
              : "Published versions"
        }
        note={note}
      />
      <RecordTabs tabs={tabs} current={page} />
    </>
  );
}
