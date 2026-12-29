import { focusRing } from "@/components/identity/sentence";
import { cn } from "@/lib/utils";

/** Where the terms and the privacy notice are, whole addresses. */
export type LegalUrls = { terms: string; privacy: string };

/*
 * The last line under the sentence that signs somebody up (DESIGN.md "账号页框
 * 架"): what that accepts, and where to read what the site stores, before an
 * address is typed. Reading the notice is not agreeing to it, so the line does
 * not say that it is.
 */
export function RegisterNote({ terms, privacy }: LegalUrls) {
  return (
    <p className="mt-[22px] text-[13px] leading-[1.6] text-muted-foreground md:mt-3.5">
      By creating an account you accept the{" "}
      <NewTabLink href={terms}>Terms of use</NewTabLink>. The{" "}
      <NewTabLink href={privacy}>Privacy notice</NewTabLink> says what we store
      and why.
    </p>
  );
}

/**
 * Opens beside the form, so what is typed in it stays. On a phone it is 44px
 * high to a finger: padding on a link inside a line moves neither its text nor
 * the line. In this sentence the two links never stand one above the other, so
 * neither takes a press meant for the other. What is only heard follows a
 * translation of the page even when the line comes later than the page did.
 */
function NewTabLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "whitespace-nowrap rounded-sm text-foreground underline decoration-foreground/25 decoration-1 underline-offset-[3px] hover:decoration-foreground max-md:relative max-md:not-focus-visible:py-[15px]",
        focusRing,
      )}
    >
      <span>{children}</span>
      <span className="heard-only"> (opens in a new tab)</span>
    </a>
  );
}
