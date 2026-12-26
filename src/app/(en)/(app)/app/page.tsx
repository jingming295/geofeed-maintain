import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { Suspense, ViewTransition } from "react";
import {
  AddressLegend,
  AddressStrip,
  type CountryCount,
} from "@/components/app/address-strip";
import { DraftWaitingLink } from "@/components/app/draft-waiting-link";
import {
  ledgerFocus,
  masthead,
  sentenceSize,
} from "@/components/app/page-header";
import { PendingDiffCard } from "@/components/app/pending-diff-card";
import { OperatorLog } from "@/components/app/operator-log";
import { overviewHint } from "@/components/app/record-hints";
import { RowSync } from "@/components/app/row-sync";
import {
  StripOrderRenewal,
  StripOrderToggle,
} from "@/components/app/strip-order";
import { Words } from "@/components/ui/words";
import {
  parseStripOrder,
  stripOrderCookie,
  stripOrderMatters,
  type StripOrder,
} from "@/lib/client/strip";
import { cn } from "@/lib/utils";
import { publicFeedPath } from "@/modules/publication/domain/feed";
import { requireAppPage } from "@/server/identity/app-page";
import { readIdentityRuntimeConfig } from "@/server/identity/config";
import { loadOperatorLog, loadOverviewWithStrips } from "@/server/overview";

export const metadata: Metadata = {
  title: "Overview · Geofeed Maintain",
  robots: { index: false, follow: false },
};

// The date a published version was registered, in UTC. Two formatters because
// the row's 96px column reads it on two lines: "v6 · 4 Nov" over "07:45 UTC".
const utcDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});
const utcTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "short",
});

// The line under a record's strip, in the words `record-hints.ts` holds;
// nothing at all when the record has neither fact.
function StripHint({ asn }: { asn: { unlocated: number; retired: number } }) {
  const hint = overviewHint(asn);
  return hint ? (
    <p className="mt-1.5 text-[12px] text-muted-foreground">{hint}</p>
  ) : null;
}

function plural(
  count: number,
  noun: "network" | "prefix" | "location",
): string {
  // English only has one irregular here, but it is the most-read number
  // on the page: "prefix" pluralizes with -es.
  const pluralNoun =
    count === 1 ? noun : noun === "prefix" ? "prefixes" : `${noun}s`;
  return `${count.toLocaleString("en-US")} ${pluralNoun}`;
}

/*
 * How long the page holds for its data before letting the loading line stream.
 * Within it the page arrives whole, in one turn; past it the shell and a readable
 * loading state go first (story 8.3: "Loading overview…", never 0, never fake).
 */
const WHOLE_PAGE_WAIT_MS = 250;

/*
 * The page gate redirects before anything renders. Ready in time, the body renders
 * outside any Suspense boundary, because a new boundary always commits its
 * fallback first, however ready its content is. Both reads are cached per request
 * and the body reports their failures: here a failed read only ends the wait.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ draft?: string }>;
}) {
  await requireAppPage();
  const { draft } = await searchParams;
  // The strip order this browser remembered (DESIGN.md "Components · Strip
  // order"): the strips render in it here, so the other order never flashes.
  const order = parseStripOrder((await cookies()).get(stripOrderCookie)?.value);
  const ready = await Promise.race([
    Promise.allSettled([loadOverviewWithStrips(draft), loadOperatorLog()]).then(
      () => true,
    ),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), WHOLE_PAGE_WAIT_MS),
    ),
  ]);
  return (
    <section className="space-y-12">
      {/* Once per view, toggle or not: a remembered Location lives on. */}
      <StripOrderRenewal />
      {ready ? (
        <OverviewBody draft={draft} order={order} />
      ) : (
        <Suspense
          fallback={
            <p aria-busy="true" className="text-[13px] text-muted-foreground">
              Loading overview…
            </p>
          }
        >
          <ViewTransition enter="ledger-reveal" default="none">
            <OverviewBody draft={draft} order={order} />
          </ViewTransition>
        </Suspense>
      )}
    </section>
  );
}

async function OverviewBody({
  draft,
  order,
}: {
  draft?: string;
  order: StripOrder;
}) {
  let overview;
  try {
    overview = await loadOverviewWithStrips(draft);
  } catch {
    // Sanitized on purpose: the page never names SQL, paths or configuration.
    return (
      <p className="text-[13px] text-muted-foreground">
        The overview could not be loaded. Try again in a moment.
      </p>
    );
  }

  const { networks, prefixes, locations } = overview.totals;
  if (networks === 0)
    return (
      <div className="@container">
        <h1
          className={cn(
            sentenceSize,
            "font-medium leading-[1.3] tracking-[-0.022em]",
          )}
        >
          No networks yet.
        </h1>
        <p className="mt-2 text-[13px] text-muted-foreground">
          {/* The padding takes the ring below the low underline. */}
          <Link
            href="/manage/asns"
            className={cn(
              "rounded-sm pb-[3px] text-primary underline underline-offset-[6px] decoration-primary/30 decoration-2 hover:decoration-primary/70",
              ledgerFocus,
            )}
          >
            Add your first ASN
          </Link>{" "}
          to start maintaining prefixes and publish its geofeed.
        </p>
      </div>
    );

  // The log column reads beside the aggregate, after the empty-account return:
  // an account with no records shows no log at all, exactly like the spine's
  // minimal empty state (EXPERIENCE · State Patterns · 无任何 ASN).
  const operatorLog = await loadOperatorLog();

  // Raw country totals for the legend and the strips' tone ranking — the
  // Top3+Other mapping itself is computed on the client, never assigned here.
  // Every run of a country comes from one statement, so they agree on whether
  // it is retired.
  const countriesByCode = new Map<string, CountryCount>();
  for (const asn of overview.asns) {
    if (!asn.strips) continue;
    for (const run of asn.strips.runs) {
      const entry = countriesByCode.get(run.country) ?? {
        code: run.country,
        name: run.countryName,
        retired: run.countryRetired,
        prefixes: 0,
      };
      entry.prefixes += run.length;
      countriesByCode.set(run.country, entry);
    }
  }
  const countries = [...countriesByCode.values()];

  // The order toggle is offered only when the two orders draw some strip on
  // the page differently; otherwise both draw every strip the same.
  const orderMatters = overview.asns.some(
    (asn) =>
      asn.strips !== null && stripOrderMatters(asn.strips.runs, countries),
  );

  // The public link's authority is the configured origin (Design Notes), read
  // once per page — never reassembled from `window.location` on the client.
  const origin = readIdentityRuntimeConfig().origin;

  // The public link (FR-L12) lives in the Pending diff card's bottom line
  // now, for the one record the card answers: a published target renders it,
  // a never-published one hides it (its address 404s), while a blocked
  // record keeps the line with the copy control inert (EXPERIENCE · State
  // Patterns) — the same rule the row used.
  const linkTarget =
    overview.asns.find((asn) => asn.id === overview.pending.asnId) ?? null;
  const publicUrl =
    linkTarget && linkTarget.version !== null
      ? `${origin}${publicFeedPath(linkTarget.publicId)}`
      : null;

  /*
   * Strip-level draft marks (story 8.6 wiring): only the card's current target
   * is marked; the `?draft=` switcher is a fresh navigation, so the marks come
   * back with the new target. The legend names the mark only when a block on
   * the page actually wears it.
   */
  const stripChanges = overview.pending.diff?.stripMarks ?? {};
  const hasMarkedBlock =
    linkTarget?.strips?.runs.some((run) =>
      run.cidrs?.some((cidr) => stripChanges[cidr] !== undefined),
    ) ?? false;

  return (
    <div className="@container space-y-12">
      <Words
        as="h1"
        className={cn(
          sentenceSize,
          "max-w-[760px] font-medium leading-[1.3] tracking-[-0.022em] text-foreground md:mb-8",
          masthead,
        )}
      >
        {plural(networks, "network")}{" "}
        {networks === 1 ? "announces" : "announce"}{" "}
        <span className="tabular-nums">{plural(prefixes, "prefix")}</span>{" "}
        across{" "}
        <span className="tabular-nums">{plural(locations, "location")}</span>.{" "}
        {/* The sentence tail (story 8.6): a waiting draft is a link that jumps
            to the Pending diff card; a quiet account closes with the plain
            word. Blocked records never wait here — they show no card and no
            Publish, so they cannot be "waiting". */}
        {overview.pending.drafts > 0 ? (
          <DraftWaitingLink count={overview.pending.drafts} />
        ) : (
          <span className="text-muted-foreground">
            {overview.asns.some((asn) => asn.version !== null)
              ? "Everything is published."
              : "Nothing to publish yet."}
          </span>
        )}
      </Words>

      <div>
        {/* Heading, toggle and legend share one wrapping line. The toggle sits
            12px from the heading (the 24px gap less the heading's margin), and
            its auto margin keeps the legend at the right of the line; a legend
            that does not fit wraps under them, from the left. */}
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
          <h2
            className={cn("text-[13px] font-semibold", orderMatters && "-mr-3")}
          >
            Address space
          </h2>
          {orderMatters ? (
            <StripOrderToggle initial={order} className="mr-auto" />
          ) : null}
          <AddressLegend countries={countries} showDraft={hasMarkedBlock} />
        </div>
        <div className="mt-3 border-b border-border">
          {overview.asns.map((asn) => (
            <div
              key={asn.id}
              // Three columns need `lg`: beside an open sidebar the md range
              // leaves the strip under 200px, so there it takes its own line.
              className="grid grid-cols-1 gap-x-8 gap-y-3 border-t border-border py-6 md:grid-cols-[minmax(0,1fr)_96px] lg:grid-cols-[180px_minmax(0,1fr)_96px]"
            >
              <div className="min-w-0">
                <Words
                  as="p"
                  className="truncate text-[14px] font-semibold tracking-[-0.01em]"
                >
                  AS{asn.asNumber}
                  {/* A takedown is a state of the record itself: the badge
                      travels with the name, and the row's link goes inert
                      below (EXPERIENCE · State Patterns). */}
                  {asn.blocked ? (
                    <span className="ml-1.5 align-middle font-sans text-[10.5px] font-normal leading-none text-muted-foreground">
                      <span className="rounded-[4px] border border-border px-1 py-px leading-[1.4]">
                        Blocked
                      </span>
                    </span>
                  ) : null}
                </Words>
                <Words
                  as="p"
                  className="mt-0.5 font-mono text-[11.5px] text-muted-foreground"
                >
                  as{asn.asNumber}.csv
                </Words>
                {/* The row's own sync entry (story 8.7): under the name,
                    independent of every other row. */}
                <RowSync
                  asnId={asn.id}
                  asNumber={asn.asNumber}
                  blocked={asn.blocked}
                  hasCandidate={asn.hasCandidate}
                />
              </div>
              <div className="min-w-0 md:col-span-2 md:row-start-2 lg:col-span-1 lg:row-start-auto">
                {asn.strips === null ? (
                  // The strips read failed after the aggregate answered: this
                  // row keeps its sentence and metadata, only the strip area
                  // degrades — sanitized, like every other failure surface.
                  <p className="flex h-8 items-center text-[12px] text-muted-foreground">
                    Could not load the address space.
                  </p>
                ) : asn.strips.runs.length > 0 ? (
                  <AddressStrip
                    asn={`AS${asn.asNumber}`}
                    asnId={asn.id}
                    strip={asn.strips}
                    countries={countries}
                    initialOrder={order}
                    changes={
                      asn.id === overview.pending.asnId
                        ? stripChanges
                        : undefined
                    }
                  />
                ) : (
                  // Zero prefixes: an honest empty bar, no error (8.3).
                  <div
                    aria-hidden="true"
                    className="h-8 rounded-sm border border-dashed border-border"
                  />
                )}
                {/* The strip can only draw located prefixes; the same mouth's
                    other side — active but country-less — is named here so it
                    stays visible instead of silently vanishing from the row.
                    Beside it, the located prefixes on a code ISO 3166 no
                    longer lists (epic 10, story 3): a state to fix, so
                    ink-secondary like its neighbour, gone at zero. */}
                <StripHint asn={asn} />
              </div>
              <div className="flex items-baseline justify-between gap-3 md:block md:text-right">
                <p className="text-[20px] font-semibold leading-none tabular-nums tracking-[-0.02em]">
                  {asn.prefixCount.toLocaleString("en-US")}
                </p>
                {/* One fact per line in the narrow column, one dotted line
                    where the row runs full width. A blocked record cannot be
                    published, so it never reads as a waiting draft. */}
                <Words
                  as="p"
                  className="mt-1 min-w-0 text-right font-mono text-[11.5px] leading-[1.45] text-muted-foreground"
                >
                  {[
                    ...(asn.version !== null && asn.publishedAt !== null
                      ? [
                          `v${asn.version} · ${utcDate.format(asn.publishedAt)}`,
                          utcTime.format(asn.publishedAt),
                        ]
                      : ["Not published"]),
                    ...(asn.pending && !asn.blocked ? ["draft"] : []),
                  ].map((part, index) => (
                    <span
                      key={part}
                      className={
                        part === "draft"
                          ? "whitespace-nowrap text-draft-ink md:block"
                          : "whitespace-nowrap md:block"
                      }
                    >
                      {index > 0 ? (
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground md:hidden"
                        >
                          {" · "}
                        </span>
                      ) : null}
                      {part}
                    </span>
                  ))}
                </Words>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Story 8.8: the log column beside the card. The log reads in its own
          authorized transaction, so a failure there degrades only this column
          (a sanitized line inside OperatorLog), never the sentence or card. */}
      <div className="grid gap-10 lg:grid-cols-[1.35fr_1fr]">
        <PendingDiffCard
          asnId={overview.pending.asnId}
          diff={overview.pending.diff}
          drafts={overview.pending.drafts}
          draftList={overview.waitingDrafts}
          failed={overview.pending.failed}
          publicUrl={publicUrl}
          publicUrlDisabled={linkTarget?.blocked ?? false}
        />
        <OperatorLog {...operatorLog} />
      </div>
    </div>
  );
}
