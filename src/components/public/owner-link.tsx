import { TextLink } from "@/components/public/text-link";
import { siteFacts } from "@/content/site-facts";

/** Who is responsible for the site, in a page's text. The footer has its own. */
export function OwnerLink() {
  const { owner } = siteFacts();
  return <TextLink href={owner.url}>{owner.name}</TextLink>;
}
