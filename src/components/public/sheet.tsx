import type { ReactNode } from "react";
import type { Blocks } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * A sheet of data (DESIGN.md "公开页 · Sheet"): what it is, on a sunken head,
 * and its lines below. On the landing page the type is as large as fits the
 * sheet's own width, up to the size the caller asks for, so the longest line
 * stays whole on a phone; if a reader's own font is wider still, the sheet
 * scrolls and the page does not. An article's lines need no head, and break.
 */
export function Sheet({
  head,
  className,
  children,
}: {
  /** What the sheet shows, left, and a word about it, right. */
  head?: [ReactNode, ReactNode];
  className?: string;
  children: Blocks;
}) {
  return (
    <div
      className={cn(
        "@container overflow-hidden rounded-lg font-mono",
        className,
      )}
    >
      {head ? (
        <p className="flex h-9 items-center justify-between gap-1 whitespace-nowrap border-b border-border bg-muted px-[13px] text-[min(12px,4cqw)] leading-none text-muted-foreground">
          <span>{head[0]}</span>
          <span>{head[1]}</span>
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** One line, with the mark in front that says what is going on with it. */
export function SheetLine({
  sign,
  className,
  children,
}: {
  sign?: "›" | "−" | "+";
  className?: string;
  children: ReactNode;
}) {
  const leaving = sign === "−";
  return (
    <li
      className={cn(
        "grid grid-cols-[16px_minmax(0,1fr)]",
        sign === "+" && "bg-plus-wash",
        leaving && "bg-minus-wash text-muted-foreground",
        className,
      )}
    >
      {/* Plus and minus are news and are read out; the pointer only points. */}
      <span
        aria-hidden={sign === "+" || leaving ? undefined : true}
        className={leaving ? undefined : "text-draft-ink"}
      >
        {sign}
      </span>
      <span
        className={
          leaving ? "line-through decoration-foreground/25" : undefined
        }
      >
        {children}
      </span>
    </li>
  );
}
