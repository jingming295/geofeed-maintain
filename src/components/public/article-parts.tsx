import type { ReactNode } from "react";
import { ledgerCard } from "@/components/app/page-header";
import { Breakable } from "@/components/public/data";
import { RegisterLink } from "@/components/public/register-link";
import { Sheet, SheetLine } from "@/components/public/sheet";
import type { Blocks } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * What an article is written with besides plain paragraphs (DESIGN.md "公开页 ·
 * Article"). `src/content/` puts them together; `article.tsx` is the page around
 * them, and sets the paragraphs and the size of the type.
 */

const list = "mt-3.5 grid gap-[11px] [&>li]:relative [&>li]:text-pretty";
const marker =
  "[&>li]:before:absolute [&>li]:before:text-muted-foreground [&>li]:leading-[1.7]";

/** Points in no particular order, each an `<li>`. */
export function Points({ children }: { children: Blocks }) {
  return (
    <ul
      className={cn(
        list,
        marker,
        "[&>li]:pl-[22px] [&>li]:before:left-[3px] [&>li]:before:content-['–']",
        // Room for a link in each adjacent item (`text-link.tsx`), matching `article.tsx`.
        "max-md:[&>li:has(a)+li:has(a)]:mt-2.5",
      )}
    >
      {children}
    </ul>
  );
}

/** Steps to take one after the other, each an `<li>`. */
export function Steps({ children }: { children: Blocks }) {
  return (
    <ol
      className={cn(
        list,
        marker,
        "[counter-reset:step] [&>li]:pl-[30px] [&>li]:[counter-increment:step]",
        "[&>li]:before:left-0.5 [&>li]:before:font-mono [&>li]:before:text-[0.9em] [&>li]:before:content-[counter(step)]",
      )}
    >
      {children}
    </ol>
  );
}

/** Names on the left and what belongs to each on the right. */
export function Pairs({ children }: { children: Blocks }) {
  return <dl className="mt-5 border-t border-border">{children}</dl>;
}

export function Pair({
  name,
  children,
}: {
  /** Words, or a piece of data in the data font. */
  name: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid items-baseline gap-x-7 gap-y-0.5 border-b border-border py-[13px] leading-[1.65] md:grid-cols-[minmax(0,1fr)_minmax(0,1.9fr)]">
      <dt className="font-medium">{name}</dt>
      <dd className="text-pretty text-[16px] text-muted-foreground">
        {children}
      </dd>
    </div>
  );
}

/** A line of a file, or of a record at a registry, and whether it comes or goes. */
export type Line = { sign?: "−" | "+"; text: string };

/** Such lines, as they stand there. */
export function Lines({ of: lines }: { of: readonly Line[] }) {
  return (
    <Sheet className="mt-[18px] bg-card shadow-[0_0_0_1px_var(--border),0_1px_2px_rgba(0,0,0,0.04)]">
      <ul className="text-[12.5px] md:text-[13.5px]">
        {lines.map(({ sign, text }) => (
          <SheetLine
            key={text}
            sign={sign}
            className="px-3 py-[5px] leading-[22px] md:px-4"
          >
            <Breakable>{text}</Breakable>
          </SheetLine>
        ))}
      </ul>
    </Sheet>
  );
}

/** The way to an account, once in every guide: a sentence and the button. */
export function SignUp({
  to,
  children,
}: {
  to: { label: string; href: string };
  children: string;
}) {
  return (
    <div
      className={cn(
        ledgerCard,
        "mt-[26px] flex flex-wrap items-center justify-between gap-x-6 gap-y-3.5 px-5 py-[18px]",
      )}
    >
      <p className="flex-[1_1_280px] text-pretty text-[16px] leading-[1.6]">
        {children}
      </p>
      <RegisterLink {...to} className="max-md:w-full" />
    </div>
  );
}
