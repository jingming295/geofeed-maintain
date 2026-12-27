import Link from "next/link";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import type { PendingDiffView } from "@/infra/db/pending-diff";
import { FeedUrlCopy } from "@/components/app/feed-url-copy";
import { LinkWaiting } from "@/components/app/link-waiting";
import { PendingDiffActions } from "@/components/app/pending-diff-actions";
import { Name, Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * Pending diff card (story 8.6; EXPERIENCE · Component Patterns, DESIGN.md
 * "Components · Pending diff card"). The card answers "what will the next
 * publish change?" with the RFC 8805 lines themselves: `−` rows (struck
 * through on minus-wash) first, `+` rows (plus-wash) after, six rows plus a
 * "… more" line whose counts are the diff's real totals. The column-name row
 * is a UI comment only — the real file has no header line. The bottom status
 * strip carries the state (the green check of a quiet record, the diff
 * counts, the first-publish count, or the honest degradations) beside the
 * actions (story 8.7: Publish / Restore, a client child); below it, the
 * published record's public link line with the mono URL and its copy control
 * (story 8.5's FeedUrlCopy, moved here from the page row).
 *
 * Everything the card itself renders is server-computed; only the jump link,
 * the copy control and the action area carry script.
 */

/** Preview rows before the "… more" line (UX spine: 6 + 汇总). */
const previewRows = 6;

/*
 * The quiet-seam rule (story 8.6 follow-up), as a pure function so it can be
 * unit-tested: the cheap mark says the account waits, but the precise diff
 * answered the post-publish quiet state — zero counts, no first publish, no
 * missing file, a readable served preview. That shape (plus the vacuum diff,
 * which `get` answers identically) renders the served lines, never a
 * "+0 −0" diff with a version arrow — but it still offers Publish (see
 * `publishOffer`).
 */
export function seamQuiet(
  waiting: boolean,
  diff: PendingDiffView | null,
): boolean {
  return (
    waiting &&
    diff !== null &&
    !diff.firstPublish &&
    !diff.fileMissing &&
    diff.totalAdded + diff.totalRemoved === 0 &&
    diff.publishedPreview !== null
  );
}

/*
 * What the action area offers (2026-12-10, the owner's report: "One draft is
 * waiting." with nowhere to publish it). A write that prints no different line
 * — Replace… onto No subdivision from a retired one, which already printed
 * empty, or an edit and its undo — still moves the cheap mark, so the sentence,
 * the sidebar and the row say a draft waits while the precise diff is empty.
 * Publish stays the way out: a generation whose bytes equal the served file
 * opens no version and only catches the served version up to the record
 * (`completeUnchanged`), which clears the mark. On that seam the button
 * carries no version number (`nextVersion` null), since none is expected.
 */
export function publishOffer(
  waiting: boolean,
  diff: PendingDiffView,
): { publishable: boolean; nextVersion: number | null } {
  return {
    publishable: diff.firstPublish || waiting,
    nextVersion: seamQuiet(waiting, diff) ? null : diff.nextVersion,
  };
}

/*
 * The white card. While another draft is on its way the old one stays, and dims
 * the way a sheet does that is being left (`app-shell.tsx`), but only once a
 * quarter of a second has passed since the press, as long as the page itself
 * waits before it says "Loading overview…". That is a wait and not a motion, so
 * it holds under reduced motion too (`!`). The line above the card never dims:
 * the focus is there, on the arrow, and its ring has to stay as strong as it is.
 */
const cardFrame =
  "relative mt-3 overflow-hidden rounded-[12px] bg-card shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_rgba(0,0,0,0.04)] transition-opacity duration-[80ms] ease-[cubic-bezier(0.2,0,0,1)] group-has-[[data-waiting]]/pending:opacity-60 group-has-[[data-waiting]]/pending:delay-[250ms]!";

const number = (value: number): string => value.toLocaleString("en-US");

// An icon button at the small size, with the qualified focus indicator.
const switcherLink =
  "inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

/** One preview row: sign column, then the truncated CSV line. */
function DiffRow({
  sign,
  line,
  tone,
}: {
  sign: "+" | "−" | "";
  line: string;
  tone: "addition" | "removal" | "quiet";
}) {
  return (
    <li
      className={cn(
        "flex gap-3 px-4",
        tone === "addition" && "bg-plus-wash",
        tone === "removal" &&
          "bg-minus-wash text-muted-foreground line-through decoration-foreground/25",
        tone === "quiet" && "text-muted-foreground",
      )}
    >
      <span
        className={cn(
          "w-2 shrink-0 select-none",
          tone === "addition" && "text-draft-ink",
        )}
      >
        {sign}
      </span>
      <span className="truncate">{line}</span>
    </li>
  );
}

/*
 * The "n of K drafts" switcher (story 8.6 follow-up): plain links that ask the
 * server for another record's diff (`?draft=<asn>#pending`, wrap-around). A
 * real navigation, so it works without script and keeps one diff per page. Their
 * names change while the links stay, so they are texts and not attributes.
 */
function DraftSwitcher({
  draftList,
  current,
}: {
  draftList: { asNumbers: number[]; selected: number | null };
  current: number | null;
}) {
  const list = draftList.asNumbers;
  const index = Math.max(
    0,
    list.findIndex((asn) => asn === (current ?? draftList.selected)),
  );
  const href = (asn: number) => `?draft=${asn}#pending`;
  const prev = list[(index - 1 + list.length) % list.length];
  const next = list[(index + 1) % list.length];
  return (
    <>
      <Link
        href={href(prev)}
        aria-labelledby="previous-draft"
        className={switcherLink}
        prefetch={false}
      >
        <Name id="previous-draft">{`Previous draft: AS${prev}`}</Name>
        <ChevronLeft aria-hidden="true" className="size-3.5" />
        <LinkWaiting />
      </Link>
      <Words className="tabular-nums">
        {index + 1} of {list.length} drafts
      </Words>
      <Link
        href={href(next)}
        aria-labelledby="next-draft"
        className={switcherLink}
        prefetch={false}
      >
        <Name id="next-draft">{`Next draft: AS${next}`}</Name>
        <ChevronRight aria-hidden="true" className="size-3.5" />
        <LinkWaiting />
      </Link>
    </>
  );
}

export function PendingDiffCard({
  asnId,
  diff,
  draftList,
  drafts,
  failed,
  publicUrl,
  publicUrlDisabled = false,
}: {
  /**
   * The card target's record id: the action area's publish/restore calls are
   * made against it. `null` (a failed diff read) renders no actions.
   */
  asnId: string | null;
  diff: PendingDiffView | null;
  /** Waiting drafts behind this card; >1 adds the switchable "n of K". */
  draftList?: { asNumbers: number[]; selected: number | null };
  drafts: number;
  /** The diff read itself failed: a sanitized line, never fake numbers. */
  failed: boolean;
  /**
   * The target record's public link (FR-L12), built from the configured
   * origin on the page. `null` hides the line — a never-published record's
   * address 404s — while a blocked record keeps the line with the copy
   * control inert (EXPERIENCE · State Patterns: blocked disables, never
   * hides), the same rule the row used.
   */
  publicUrl: string | null;
  /** The blocked-record stand-in for the link line's disable rule. */
  publicUrlDisabled?: boolean;
}) {
  if (!diff && !failed) return null;

  const waiting = drafts > 0;

  // Two reads, one seam — plus the vacuum diff (story 8.6), both decided by
  // `seamQuiet` above. The drafts mark rides the aggregate's snapshot while
  // the precise diff read runs in a later transaction, so a publish landing
  // in between makes the diff answer the post-publish quiet state (zero
  // counts, no first publish). A vacuum diff — the cheap mark hit but the
  // byte-level comparison is empty, typical for a migration provenance
  // record, or a write that prints no different line — answers the same
  // shape, because `get` previews the served bytes for it too. Neither is a
  // "+0 −0" diff with a version arrow: both show the served lines, and the
  // status line says a publish changes none of them instead of faking a
  // change. The card still waits, though, and still offers Publish
  // (`publishOffer`): the sentence's "One draft is waiting." jumps here, and
  // publishing is the one way the mark clears.
  const seam = seamQuiet(waiting, diff);
  const cardWaiting = waiting && !seam;

  // The header's version note: what the link serves, and what a publish
  // would make of it (display only — the finish transaction assigns numbers).
  const versionText = !diff
    ? ""
    : diff.firstPublish
      ? `v${diff.nextVersion}`
      : cardWaiting
        ? `v${diff.currentVersion} → v${diff.nextVersion}`
        : `v${diff.currentVersion}`;

  // Which rows the preview holds. Removals come first, additions fill the
  // rest of the budget, and the totals carry whatever the six rows cannot.
  let rows: Array<{
    sign: "+" | "−" | "";
    line: string;
    tone: "addition" | "removal" | "quiet";
  }> = [];
  let moreAdded = 0;
  let moreRemoved = 0;
  let status: string | null = null;
  let statusCheck = false;

  if (failed) {
    // The card's mode decides the honest noun: a waiting draft could not be
    // diffed, a quiet card could not be shown from the served version.
    status = cardWaiting
      ? "The pending change could not be loaded. Try again in a moment."
      : "The published version could not be loaded. Try again in a moment.";
  } else if (diff && diff.fileMissing) {
    // A pointer whose file cannot be read: no diff, and no quiet "Published"
    // either — the strip says exactly what is missing.
    status = "Could not read the published version";
  } else if (diff && diff.firstPublish) {
    const shown = diff.additions.slice(0, previewRows);
    rows = shown.map((line) => ({ sign: "+", line, tone: "addition" }));
    moreAdded = diff.totalAdded - shown.length;
    status =
      diff.totalAdded === 0
        ? "Publishing now would produce an empty feed"
        : `First publish will contain ${number(diff.totalAdded)} lines · preview`;
  } else if (diff && cardWaiting) {
    const shownRemovals = diff.removals.slice(0, previewRows);
    const shownAdditions = diff.additions.slice(
      0,
      Math.max(0, previewRows - shownRemovals.length),
    );
    rows = [
      ...shownRemovals.map((line) => ({
        sign: "−" as const,
        line,
        tone: "removal" as const,
      })),
      ...shownAdditions.map((line) => ({
        sign: "+" as const,
        line,
        tone: "addition" as const,
      })),
    ];
    moreRemoved = diff.totalRemoved - shownRemovals.length;
    moreAdded = diff.totalAdded - shownAdditions.length;
    const nextLineCount =
      diff.currentLineCount === null
        ? null
        : diff.currentLineCount - diff.totalRemoved + diff.totalAdded;
    status =
      nextLineCount === 0
        ? "Publishing now would produce an empty feed"
        : `Valid RFC 8805 · +${number(diff.totalAdded)} −${number(diff.totalRemoved)} lines · preview`;
  } else if (diff && diff.publishedPreview) {
    rows = diff.publishedPreview.map((line) => ({
      sign: "",
      line,
      tone: "quiet" as const,
    }));
    statusCheck = true;
    status = seam
      ? "Publishing changes no lines — the live version already matches your annotations."
      : diff.currentLineCount === null
        ? "Published"
        : `Published · ${number(diff.currentLineCount)} lines live`;
  } else if (diff && !waiting && diff.totalAdded + diff.totalRemoved > 0) {
    // The reverse seam: the page-side snapshot said the account was quiet
    // (`drafts` 0), but the precise diff — read in its own later
    // transaction — found real changes. A changed record has no served
    // preview, so the honest status asks for a reload instead of dressing
    // the gap up as an unreadable published version.
    status =
      "This record changed since the page loaded — reload to see the pending diff.";
  } else if (diff) {
    // A quiet record whose preview could not be produced reads as missing,
    // never as an empty feed.
    status = "Could not read the published version";
  }

  const moreParts = [
    moreAdded > 0 ? `+${number(moreAdded)}` : "",
    moreRemoved > 0 ? `−${number(moreRemoved)}` : "",
  ].filter(Boolean);

  const statusContent = (
    <>
      {statusCheck ? (
        <Check className="size-3.5 shrink-0 text-success" />
      ) : null}
      <Words>{status}</Words>
    </>
  );

  return (
    <section
      id="pending"
      tabIndex={-1}
      aria-labelledby="pending-name"
      // `min-w-0` lets the grid column shrink under the public URL line's
      // nowrap min-content (EXPERIENCE · State Patterns: <768px no horizontal
      // scroll); without it one mono URL stretches the whole page wide.
      className="group/pending min-w-0 scroll-mt-6 focus:outline-none"
    >
      <Name id="pending-name">Pending publish</Name>
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="text-[13px] font-semibold">
          <Words>
            {cardWaiting || seam ? "Waiting to publish" : "Last publish"}
          </Words>
        </h2>
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted-foreground tabular-nums">
          {diff ? (
            <Words as="p">{`as${diff.asNumber}.csv · ${versionText}`}</Words>
          ) : null}
          {drafts > 1 && draftList ? (
            <p className="flex items-center gap-0.5 font-sans">
              <DraftSwitcher
                draftList={draftList}
                current={diff?.asNumber ?? null}
              />
            </p>
          ) : null}
        </div>
      </div>

      <div className={cardFrame}>
        {/* A UI comment only: the real file has no header line (SPEC). */}
        <div className="border-b border-border/60 px-4 py-2.5 font-mono text-[11px] text-ink-tertiary">
          # ip_prefix,alpha2code,region,city,postal_code
        </div>
        {rows.length > 0 ? (
          <ol className="py-1.5 font-mono text-[12px] leading-[1.75]">
            {rows.map((row, index) => (
              <DiffRow key={`${row.sign}${index}:${row.line}`} {...row} />
            ))}
            {moreParts.length > 0 ? (
              <li className="px-4 pl-9 text-muted-foreground">
                <Words className="block">… {moreParts.join(" ")} more</Words>
              </li>
            ) : null}
          </ol>
        ) : null}
        {asnId && diff ? (
          <PendingDiffActions
            // The draft switcher re-targets the card (`?draft=<asn>`): a fresh
            // key remounts the area so its busy state, message and restore
            // target always belong to the record being shown.
            key={asnId}
            asnId={asnId}
            asNumber={diff.asNumber}
            currentVersion={diff.currentVersion}
            {...publishOffer(waiting, diff)}
          >
            {statusContent}
          </PendingDiffActions>
        ) : (
          <div className="border-t border-border/60 bg-muted px-4 py-3">
            <p className="flex min-w-0 items-center gap-1.5 text-[12px] leading-[1.5] text-muted-foreground">
              {statusContent}
            </p>
          </div>
        )}
        {publicUrl !== null ? (
          // The public link (FR-L12) under the status strip: the URL the
          // configured origin serves, never reassembled on the client.
          <div className="flex items-center gap-1 border-t border-border/60 px-4 py-2.5">
            <span
              // Another address is another element, its title included.
              key={publicUrl}
              className={`min-w-0 truncate font-mono text-[11px] text-muted-foreground${publicUrlDisabled ? " opacity-60" : ""}`}
              title={publicUrl}
            >
              {publicUrl}
            </span>
            <FeedUrlCopy
              id="copy-public-link"
              url={publicUrl}
              disabled={publicUrlDisabled}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
