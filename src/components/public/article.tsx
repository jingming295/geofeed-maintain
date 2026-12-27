import { Fragment, type ReactNode } from "react";
import { ArrowLeft, ChevronDown } from "lucide-react";
import { ledgerFocus } from "@/components/app/page-header";
import { Contents } from "@/components/public/contents";
import { LanguageLink, PublicFrame } from "@/components/public/frame";
import { textLink } from "@/components/public/text-link";
import { wide } from "@/components/public/wide";
import type { Blocks } from "@/components/ui/words";
import {
  otherVersions,
  pageVersion,
  type PublicLanguage,
  type PublicPageId,
} from "@/content/public-pages";
import { cn } from "@/lib/utils";

/** Something to read from top to bottom. Its H1 is in the list of pages. */
export type Article = {
  /** What it comes to, before anything else. */
  lead: string;
  /** Since when it holds, or when it was last checked. */
  date: ReactNode;
  /** The ids are the same in every language: links point at them. */
  sections: readonly { id: string; heading: string; body: Blocks }[];
};

/** Where a fact of an article is from. */
export type Source = {
  name: string;
  href: string;
  /** Half a sentence on what it says. */
  covers: string;
};

// Chinese may break between any two characters, so on a phone a heading would
// come apart in the middle of a word: it breaks at spaces and punctuation, and
// elsewhere only when a part is longer than the line.
const wholeWords = "[&:lang(zh)]:break-keep [&:lang(zh)]:wrap-break-word";

/*
 * The page an article is read on (DESIGN.md "公开页 · Article"): the way back and
 * the contents in the left margin, the text on the right. Below 1024px there is
 * no margin, so the way back goes over the title and the contents fold up under
 * the date. Both sets of contents are in the page and one of them is never
 * displayed; only the one in the margin has a script.
 */
export function ArticlePage({
  id,
  language,
  origin,
  article: { lead, date, sections },
  back,
  contents,
  sources,
  children,
}: {
  id: PublicPageId;
  language: PublicLanguage;
  origin: string;
  article: Article;
  back: { label: string; href: string; hrefLang?: string };
  /** What the contents are called. */
  contents: string;
  /** They stand under the last heading. */
  sources?: { heading: string; list: readonly Source[] };
  /** What comes after the article's own words. */
  children?: Blocks;
}) {
  const entries = [
    ...sections.map(({ id, heading }) => ({ id, heading })),
    ...(sources ? [{ id: "sources", heading: sources.heading }] : []),
  ];
  const wayBack = (className?: string) => (
    <a
      href={back.href}
      hrefLang={back.hrefLang}
      className={cn(
        "inline-flex items-center gap-[7px] rounded-sm hover:text-foreground",
        ledgerFocus,
        className,
      )}
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      <span>{back.label}</span>
    </a>
  );
  return (
    <PublicFrame id={id} language={language} origin={origin}>
      <div
        className={cn(
          wide,
          "pb-[58px] pt-[22px] md:pb-24 md:pt-9 lg:grid lg:grid-cols-[236px_minmax(0,680px)] lg:items-start lg:gap-x-16 lg:pt-[60px]",
        )}
      >
        {/* In a window too low for the longest contents, they scroll away. */}
        <div className="top-8 text-[14px] leading-[1.5] text-muted-foreground max-lg:hidden [@media(min-height:620px)]:sticky">
          {wayBack()}
          <Contents label={contents} entries={entries} />
        </div>
        {/* Safari would end a line between "UTF-" and "8" without the line-break. */}
        <article className="max-w-[680px] text-[16px] [line-break:normal] md:text-[17px]">
          <p className="text-[14px] leading-[1.5] text-muted-foreground lg:hidden">
            {wayBack("max-md:min-h-11")}
          </p>
          <h1
            className={cn(
              wholeWords,
              "text-balance text-[34px] font-medium leading-[1.2] tracking-[-0.04em] max-lg:mt-1 md:text-[48px] md:leading-[1.08] md:max-lg:mt-3 lg:-mt-1.5 [&:lang(zh)]:tracking-[-0.02em] md:[&:lang(zh)]:text-[46px] md:[&:lang(zh)]:leading-[1.22] lg:[&:lang(zh)]:-mt-2.5",
            )}
          >
            {pageVersion(id, language).heading}
          </h1>
          <p className="mt-4 text-pretty text-[18.5px] leading-[1.6] md:mt-[22px] md:text-[21px]">
            {lead}
          </p>
          <p className="mt-[18px] text-pretty text-[14px] leading-[1.6] text-muted-foreground">
            <span>{date}</span>
            {otherVersions(id, language).underDate.map((version) => (
              <Fragment key={version.language}>
                <br />
                <LanguageLink
                  origin={origin}
                  version={version}
                  className={textLink}
                />
              </Fragment>
            ))}
          </p>
          <FoldedContents label={contents} entries={entries} />
          {sections.map(({ id, heading, body }) => (
            <Section key={id} id={id} heading={heading}>
              {body}
            </Section>
          ))}
          {sources ? (
            <Section id="sources" heading={sources.heading}>
              <Sources list={sources.list} />
            </Section>
          ) : null}
          {children}
        </article>
      </div>
    </PublicFrame>
  );
}

// A link to a heading leaves it 32px under the window's top (`contents-state.ts`),
// not 2rem, which grows with the letters a reader has set in the browser.
function Section({
  id,
  heading,
  children,
}: {
  id: string;
  heading: string;
  children: Blocks;
}) {
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "[&>div+:is(p,ol,ul)]:mt-6 [&>p]:mt-3.5 [&>p]:text-pretty [&>p]:leading-[1.72]",
        // Room for a link in each of them (`text-link.tsx`): 47px in some fonts.
        "max-md:[&>p:has(a)+p:has(a)]:mt-5",
      )}
    >
      <h2
        id={id}
        className={cn(
          wholeWords,
          "mt-11 scroll-mt-[32px] text-pretty text-[23px] font-medium leading-[1.3] tracking-[-0.025em] md:mt-14 md:text-[27px] [&:lang(zh)]:tracking-[-0.005em] md:[&:lang(zh)]:text-[26px]",
        )}
      >
        {heading}
      </h2>
      {children}
    </section>
  );
}

// Written by hand: `<details>` folds and unfolds without scripts, and is told as
// what it is by every screen reader.
function FoldedContents({
  label,
  entries,
}: {
  label: string;
  entries: readonly { id: string; heading: string }[];
}) {
  return (
    <nav aria-label={label} className="mt-[22px] text-[15px] lg:hidden">
      <details className="group rounded-[12px] bg-hover-wash">
        <summary
          className={cn(
            "flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 rounded-[12px] px-3.5 font-medium [&::-webkit-details-marker]:hidden",
            ledgerFocus,
          )}
        >
          <span>{label}</span>
          <ChevronDown
            aria-hidden="true"
            className="size-[18px] text-muted-foreground transition-transform duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] group-open:rotate-180"
          />
        </summary>
        <ol className="px-3.5 pb-2">
          {entries.map(({ id, heading }) => (
            <li key={id}>
              <a
                href={`#${id}`}
                className={cn(
                  "flex min-h-11 items-center rounded-sm text-muted-foreground hover:text-foreground",
                  ledgerFocus,
                )}
              >
                {heading}
              </a>
            </li>
          ))}
        </ol>
      </details>
    </nav>
  );
}

function Sources({ list }: { list: readonly Source[] }) {
  return (
    <ul className="mt-3 text-[15px] leading-[1.6]">
      {list.map(({ name, href, covers }) => (
        <li key={href}>
          <a
            href={href}
            className={cn(
              "group flex flex-wrap items-center gap-x-3 rounded-sm py-[5px] max-md:min-h-11",
              ledgerFocus,
            )}
          >
            <span className="font-medium underline decoration-foreground/25 decoration-1 underline-offset-[3px] group-hover:text-primary">
              {name}
            </span>{" "}
            <span className="text-muted-foreground">{covers}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
