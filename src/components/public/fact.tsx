import { frames } from "@/components/public/frame";
import type { PublicLanguage } from "@/content/public-pages";
import type { OpenFact, SiteFacts } from "@/content/site-facts";

/**
 * What shows a fact in a page's text (DESIGN.md "公开页 · Legal pages"): the fact
 * in the page's language or, while nobody knows it yet, the words that say so.
 * The dashed line under them shows the gap to whoever cannot tell the color.
 */
export const factIn = (facts: SiteFacts, language: PublicLanguage) =>
  function Fact({ name }: { name: OpenFact }) {
    const known: Partial<Record<PublicLanguage, string>> | null = facts[name];
    const fact = known?.[language];
    return fact?.trim() ? (
      <span>{fact}</span>
    ) : (
      <span
        data-missing-fact={name}
        className="whitespace-nowrap border-b border-dashed border-muted-foreground text-muted-foreground"
      >
        {frames[language].legal.missing}
      </span>
    );
  };
