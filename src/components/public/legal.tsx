import { ArticlePage } from "@/components/public/article";
import { factIn } from "@/components/public/fact";
import { doors, frames } from "@/components/public/frame";
import {
  pageUrl,
  type LegalId,
  type PublicLanguage,
} from "@/content/public-pages";
import { siteFacts, type SiteFacts } from "@/content/site-facts";
import type { LegalWords } from "@/content/words";

/**
 * The privacy notice or the terms (DESIGN.md "公开页 · Legal pages"): an article
 * with a way back to the landing page, and nothing after its last section.
 */
export function LegalPage({
  id,
  language,
  origin,
  words,
  facts = siteFacts(),
}: {
  id: LegalId;
  language: PublicLanguage;
  origin: string;
  words: LegalWords;
  /** The site's own, but for the tests that draw a page without some of them. */
  facts?: SiteFacts;
}) {
  return (
    <ArticlePage
      id={id}
      language={language}
      origin={origin}
      article={words({
        Fact: factIn(facts, language),
        privacy: pageUrl(origin, "privacy", language),
      })}
      back={doors(language, origin).home}
      contents={frames[language].legal.onThisPage}
    />
  );
}
