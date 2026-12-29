import { sentenceLink } from "@/components/public/footer-link";
import { textLink } from "@/components/public/text-link";
import { siteFacts } from "@/content/site-facts";

const htmlEscapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
};

/** Escapes HTML text and attribute values safely. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => htmlEscapes[char]);
}

const encodeMailtoPart = (part: string) =>
  encodeURIComponent(part).replace(/'/g, "%27");

/** Percent-encodes local and domain parts of a `mailto:` address, preserving `@`. */
export function encodeMailtoAddress(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 0) return encodeMailtoPart(email);
  return `${encodeMailtoPart(email.slice(0, at))}@${encodeMailtoPart(email.slice(at + 1))}`;
}

/** Builds the Cloudflare `<!--email_off-->`-wrapped anchor HTML safely. */
export function mailAddressHtml(email: string, look: string): string {
  const href = escapeHtml(`mailto:${encodeMailtoAddress(email)}`);
  return `<!--email_off--><a href="${href}" class="${escapeHtml(look)}">${escapeHtml(email)}</a><!--/email_off-->`;
}

/*
 * The site's email address as a link that writes to it: the only place on the
 * public pages that prints it (epic 11, AD-30). Cloudflare swaps the addresses
 * it finds in a page for "[email protected]" and a script, unless they stand
 * between these two comments. React leaves comments out, so the HTML is written
 * here by hand with URI and HTML escaping.
 */
export function MailAddress({
  inText = false,
  email = siteFacts().email,
}: {
  /** In a page's text, where it looks like the other links there. */
  inText?: boolean;
  /** Defaults to the site's own address; overridable in tests. */
  email?: string;
}) {
  const look = inText ? textLink : sentenceLink;
  return (
    <span
      dangerouslySetInnerHTML={{
        __html: mailAddressHtml(email, look),
      }}
    />
  );
}
