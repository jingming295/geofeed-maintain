import { sentenceLink } from "@/components/public/footer-link";
import { textLink } from "@/components/public/text-link";
import { siteFacts } from "@/content/site-facts";

/*
 * The site's email address as a link that writes to it: the only place on the
 * public pages that prints it (epic 11, AD-30). Cloudflare swaps the addresses
 * it finds in a page for "[email protected]" and a script, unless they stand
 * between these two comments. React leaves comments out, so the HTML is written
 * here by hand; everything in it is this site's own.
 */
export function MailAddress({
  inText = false,
}: {
  /** In a page's text, where it looks like the other links there. */
  inText?: boolean;
}) {
  const { email } = siteFacts();
  const look = inText ? textLink : sentenceLink;
  return (
    <span
      dangerouslySetInnerHTML={{
        __html: `<!--email_off--><a href="mailto:${email}" class="${look}">${email}</a><!--/email_off-->`,
      }}
    />
  );
}
