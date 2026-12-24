import type { ReactNode } from "react";
import Link from "next/link";
import { IntentLink } from "@/components/app/intent-link";
import { cn } from "@/lib/utils";

/*
 * What every page inside the shell shares (DESIGN.md "Typography · 页面标题是那句
 * 话"): an optional trail back up, the page's sentence as its title, one line of
 * note, and the page's own controls on the right. No card around the page.
 */

// DESIGN.md "Components · Button": the qualified focus indicator.
export const ledgerFocus =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

// A white surface for what acts on the page: forms, never whole pages.
export const ledgerCard =
  "rounded-[12px] bg-card shadow-[0_0_0_1px_var(--border),0_1px_2px_rgba(0,0,0,0.04)]";

export const sectionLabel = "text-[13px] font-semibold";

export const noteText = "text-[12.5px] leading-[1.5] text-muted-foreground";

// A live status line. Stays in the accessibility tree while empty so its first
// message is announced, but takes no room on the page until it has one.
//
// A page's first message is usually "Loading…", gone again within a frame or two
// on a fast read. Held back like `loadingLine`, so only a slow read shows it.
export const liveLine = cn(noteText, "ledger-fade [--d:240ms] empty:sr-only");

// A page-level message: it floats in the gap above the content instead of pushing
// the content down when it appears. The caller's gap must fit one line (32px).
export const floatLine = cn(
  noteText,
  "ledger-fade [--d:240ms] absolute z-10 max-w-[calc(100vw-2.5rem)]",
);

// A list still on its way. The page turns first and the list settles into it
// (`ledger-settle`); this line only appears if the wait is long enough to notice.
export const loadingLine = cn(
  noteText,
  "ledger-fade flex items-center gap-2 [--d:240ms]",
);

export const inlineLink = cn(
  "rounded-sm text-primary underline decoration-primary/30 underline-offset-[3px] transition-[text-decoration-color] duration-[120ms] hover:decoration-primary/70",
  ledgerFocus,
);

// The sentence's tail, "One draft is waiting.", on the Overview and elsewhere.
// The padding takes the ring clear of the low underline; no line moves for it.
export const draftLink = cn(
  "rounded-sm pb-0.5 text-draft-ink underline decoration-draft-ink/30 decoration-2 underline-offset-[6px] transition-[text-decoration-color] duration-[120ms] hover:decoration-draft-ink/70",
  ledgerFocus,
);

// The sentence's tail on a page outside the Overview: the jump back to the one
// place a draft can be published.
export function DraftTail({ href, text }: { href: string; text: string }) {
  return (
    <Link href={href} className={draftLink}>
      {text}
    </Link>
  );
}

/*
 * The masthead: from md up every page's head is the same height, whatever its
 * sentence and note say, so moving between pages never moves what is below it.
 * It fits a two-line sentence (2 × 39px at 30px, 2 × 35px at 27px) plus a
 * one-line note (8 + 20px); the note stays on one line, and the trail sits in the
 * padding above the sentence, so the sentence itself never moves either. The
 * Overview's sentence uses it too. A sentence that still needs a third line (a
 * 10-digit ASN beside the open sidebar at 768px) grows it.
 */
export const masthead = "md:min-h-[106px]";

/*
 * The sentence's size (DESIGN.md Typography): the phone's 27px, 30px from md up
 * once the page's content is 560px wide or wider. Below that, at md beside the
 * open sidebar, 30px can't hold a record's sentence in the masthead's two lines.
 * The element as wide as the page's content carries `@container`, so a page's
 * own controls beside the sentence never change its size.
 */
// Put it before `leading-*` in a `cn()`: tailwind-merge drops a line height that
// comes before a font-size class.
export const sentenceSize = "text-[27px] md:@min-[560px]:text-[30px]";

export function PageHeader({
  crumbs,
  current,
  title,
  note,
  className,
  children,
}: {
  crumbs?: { href: string; label: string }[];
  /** The trail's last, unlinked step: where the reader is now. */
  current?: string;
  title: ReactNode;
  note?: string;
  className?: string;
  /** The page's own controls, right of the sentence. */
  children?: ReactNode;
}) {
  return (
    <header
      className={cn(
        "@container relative flex flex-wrap items-start justify-between gap-x-8 gap-y-4",
        masthead,
        className,
      )}
    >
      <div className="min-w-0 flex-1 basis-[420px]">
        {crumbs?.length ? (
          <nav
            aria-label="Breadcrumb"
            className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground md:absolute md:-top-6 md:left-0 md:mb-0"
          >
            {crumbs.map((crumb, index) => (
              <span key={crumb.href} className="flex items-center gap-1.5">
                {index > 0 ? (
                  <span aria-hidden="true" className="text-ink-tertiary">
                    /
                  </span>
                ) : null}
                <IntentLink
                  href={crumb.href}
                  className={cn(
                    "rounded-sm transition-colors duration-[120ms] hover:text-foreground",
                    ledgerFocus,
                  )}
                >
                  {crumb.label}
                </IntentLink>
              </span>
            ))}
            {current ? (
              <>
                <span aria-hidden="true" className="text-ink-tertiary">
                  /
                </span>
                <span aria-current="page" className="font-mono text-[11.5px]">
                  {current}
                </span>
              </>
            ) : null}
          </nav>
        ) : null}
        <h1
          className={cn(
            // The size first: tailwind-merge drops a `leading-*` that comes
            // before a font-size class.
            sentenceSize,
            "max-w-[760px] font-medium leading-[1.3] tracking-[-0.022em] text-foreground",
          )}
        >
          {title}
        </h1>
        {note ? (
          <p
            title={note}
            className={cn(noteText, "mt-2 text-[13px] md:truncate")}
          >
            {note}
          </p>
        ) : null}
      </div>
      {children ? (
        <div className="flex flex-wrap items-center gap-2">{children}</div>
      ) : null}
    </header>
  );
}
