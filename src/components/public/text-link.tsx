import { inlineLink } from "@/components/app/page-header";
import { cn } from "@/lib/utils";

/**
 * A link in one of the public pages' sentences. On a phone it is 44px high to a
 * finger: padding on a link inside a line moves neither its text nor the line,
 * and `relative` puts it in front of the next line, which would take the press.
 * Two of them never stand in one paragraph, item or cell, or they would share
 * that room; `article.tsx` keeps two paragraphs with a link each apart.
 */
export const textLink = cn(
  inlineLink,
  "max-md:relative max-md:not-focus-visible:py-[14px]",
);

export function TextLink({
  href,
  children,
}: {
  href: string;
  children: string;
}) {
  return (
    <a href={href} className={textLink}>
      {children}
    </a>
  );
}
