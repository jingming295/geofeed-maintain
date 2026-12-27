import type { ReactElement, ReactNode } from "react";
import type { Article, Source } from "@/components/public/article";
import type { City, Country } from "./demo";
import type { GuideId, LegalId } from "./public-pages";
import type { OpenFact } from "./site-facts";

/*
 * The words the public pages are made of, slot by slot. Each language fills
 * them in files of its own (`frame.<language>.tsx`, `home.<language>.tsx`,
 * `guides.<language>.tsx`, `privacy.<language>.tsx`, `terms.<language>.tsx`),
 * and the types keep every one of them complete. No word of these pages is
 * written anywhere else, so new wording is a change of `src/content/` alone.
 */

/** The header, the footer and the two buttons, on every public page. */
export type FrameWords = {
  label: {
    /** The first link of every page, seen only when it has the focus. */
    skip: string;
    /** What the logo's link is called. */
    home: string;
    /** What the header's and the footer's links are called as a group. */
    header: string;
    footer: string;
  };
  register: string;
  signIn: string;
  /** The guides together: the header's link, and the landing page's section. */
  guides: string;
  footer: {
    who: ReactNode;
    issues: ReactNode;
    mail: ReactNode;
    /** The links to these pages, which may be in another language. */
    legal: Record<LegalId, string>;
    code: string;
  };
  /** What stands around a legal page's own words. */
  legal: {
    /** Its way back, to the landing page. */
    home: string;
    /** What its contents are called. */
    onThisPage: string;
    /** In the place of a fact nobody knows yet. */
    missing: string;
  };
};

/** What stands around a guide's own words. */
export type GuideFrameWords = {
  /** Its way back, to the landing page's section. */
  allGuides: string;
  /** What its contents are called. */
  inThisGuide: string;
  sources: string;
  /** Over the other guides, at the end of one. */
  keepReading: string;
};

type Titled = { title: string; text: string };

/** The landing page. Its H1 is in the list of pages (`public-pages.ts`). */
export type HomeWords = {
  hero: { lead: string; note: string };
  demo: {
    /** For screen readers: the demonstration has no heading to see. */
    heading: string;
    network: string;
    /** What the counts beside the network are, for screen readers. */
    legend: string;
    other: string;
    cities: Record<City, string>;
    countries: Record<Country, string>;
    /** How the sentences below name each place, and what people there use. */
    said: Record<City, { place: string; language: string; currency: string }>;
    step1: { title: string; ask: ReactNode };
    /** What the sentence over the file says, from one state to the next. */
    step2: {
      title: string;
      idle: string;
      picked: string;
      busy: string;
      live: string;
    };
    /** Without scripts, in place of the button to publish. */
    publish: string;
    /** The same for the sentence over the shop; `{country}` is filled in. */
    step3: { title: string; idle: string; live: string; read: string };
    /** Without scripts, in place of the button to skip a week. */
    wait: string;
    buttons: {
      publish: string;
      busy: string;
      published: string;
      skip: string;
      again: string;
    };
    /**
     * What a screen reader hears after a step. `{block}`, `{place}`,
     * `{country}`, `{language}` and `{currency}` are filled in.
     */
    spoken: { picked: string; busy: string; live: string; read: string };
    tip: string;
  };
  steps: {
    heading: string;
    first: Titled & { when: string; count: string; rest: string };
    /** `how` is the link after the text, to the guide about registries. */
    last: Titled & { when: string; how: string; example: string };
  };
  rows: {
    heading: string;
    link: Titled;
    publish: Titled;
    back: Titled;
    codes: Titled;
    several: Titled;
    /** `wait` is the link after the text, to the guide's part about waiting. */
    decide: Titled & { wait: string };
  };
  end: { heading: string; need: string };
};

/** Where a guide's own links go, whole addresses in the guide's language. */
export type GuideLinks = {
  guide: (id: GuideId, section?: string) => string;
  register: { label: string; href: string };
};

/** One guide. Its H1 is in the list of pages (`public-pages.ts`). */
export type GuideWords = {
  /** The line under its title wherever the guides are listed. */
  summary: string;
  article: (links: GuideLinks) => Article & { sources: readonly Source[] };
};

/** The privacy notice or the terms. Its H1 is in the list of pages, too. */
export type LegalWords = (parts: {
  /** Shows a fact, or that it is still missing. */
  Fact: (props: { name: OpenFact }) => ReactElement;
  /** Where the privacy notice is, the whole address in the page's language. */
  privacy: string;
}) => Article;
