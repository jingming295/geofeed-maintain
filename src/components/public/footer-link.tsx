import { ledgerFocus } from "@/components/app/page-header";
import { cn } from "@/lib/utils";

/** The look of every link in the footer: its own ink and a thin underline. */
export const footerLink = cn(
  "rounded-sm underline decoration-foreground/25 decoration-1 underline-offset-[3px] hover:text-foreground",
  ledgerFocus,
);

/**
 * One in a sentence: on a phone at least 44px high to a finger. Padding on a
 * link inside a line moves neither its text nor the line, and `relative` puts it
 * in front of the sentence's next line, which would take the press. The focus
 * ring keeps close to the letters, or it would run through the lines beside it.
 */
export const sentenceLink = cn(
  footerLink,
  "max-md:relative max-md:not-focus-visible:py-[15px]",
);

/** A link in one of the footer's sentences, to a page on another site. */
export function FooterLink({
  href,
  children,
}: {
  href: string;
  children: string;
}) {
  return (
    <a href={href} className={sentenceLink}>
      {children}
    </a>
  );
}
