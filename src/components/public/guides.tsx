import { ArrowRight } from "lucide-react";
import { ledgerFocus } from "@/components/app/page-header";
import { ArticlePage } from "@/components/public/article";
import { doors } from "@/components/public/frame";
import { guideFrame as aroundEnglish } from "@/content/frame.en";
import { guideFrame as aroundChinese } from "@/content/frame.zh";
import { guides as english } from "@/content/guides.en";
import { guides as chinese } from "@/content/guides.zh";
import {
  guideIds,
  pageUrl,
  pageVersion,
  type GuideId,
  type LanguageOf,
} from "@/content/public-pages";
import type { GuideFrameWords, GuideWords } from "@/content/words";
import { cn } from "@/lib/utils";

type GuideLanguage = LanguageOf<GuideId>;

const guides: Record<GuideLanguage, Record<GuideId, GuideWords>> = {
  en: english,
  zh: chinese,
};

/** The words around every guide, in each language. */
const guideFrames: Record<GuideLanguage, GuideFrameWords> = {
  en: aroundEnglish,
  zh: aroundChinese,
};

/** One guide on its page, with the ways on to the others and to signing up. */
export function GuidePage({
  id,
  language,
  origin,
}: {
  id: GuideId;
  language: GuideLanguage;
  origin: string;
}) {
  const around = guideFrames[language];
  const { guides: section, register } = doors(language, origin);
  const { sources, ...article } = guides[language][id].article({
    guide: (to, at) => pageUrl(origin, to, language, at),
    register,
  });
  return (
    <ArticlePage
      id={id}
      language={language}
      origin={origin}
      article={article}
      back={{ label: around.allGuides, href: section.href }}
      contents={around.inThisGuide}
      sources={{ heading: around.sources, list: sources }}
    >
      <section aria-labelledby="next" className="mt-[60px]">
        <h2
          id="next"
          className="mb-3 text-[17px] font-semibold leading-[1.4] tracking-[-0.01em]"
        >
          {around.keepReading}
        </h2>
        <GuideList language={language} origin={origin} except={id} />
      </section>
    </ArticlePage>
  );
}

/**
 * The guides by title and what each is about (DESIGN.md "公开页 · Guide list"):
 * all of them on the landing page, two by two where there is room, and the
 * others at the end of each.
 */
export function GuideList({
  language,
  origin,
  except,
}: {
  language: GuideLanguage;
  origin: string;
  except?: GuideId;
}) {
  const listed = guideIds.filter((id) => id !== except);
  return (
    <ul
      className={cn(
        "[&>li]:border-t [&>li]:border-border [&>li:last-child]:border-b",
        !except &&
          "md:grid md:grid-cols-2 md:gap-x-12 md:[&>li:nth-last-child(2)]:border-b",
      )}
    >
      {listed.map((id) => (
        <li key={id}>
          <a
            href={pageUrl(origin, id, language)}
            className={cn(
              "group grid grid-cols-[minmax(0,1fr)_20px] items-center gap-x-5 gap-y-[3px] rounded-sm py-[18px]",
              ledgerFocus,
            )}
          >
            <span className="text-[18px] font-medium leading-[1.4] tracking-[-0.012em] group-hover:text-primary md:text-[19px]">
              {pageVersion(id, language).heading}
            </span>{" "}
            <span className="col-start-1 text-pretty text-[15px] leading-[1.5] text-muted-foreground">
              {guides[language][id].summary}
            </span>
            <ArrowRight
              aria-hidden="true"
              className="col-start-2 row-span-2 row-start-1 size-5 text-ink-tertiary transition-transform duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] group-hover:shift-ahead group-hover:text-primary"
            />
          </a>
        </li>
      ))}
    </ul>
  );
}
