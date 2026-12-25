import type { ReactNode } from "react";
import type { City, Country } from "./demo";

/*
 * The words the public pages are made of, slot by slot. Each language fills
 * them in a file of its own (`frame.<language>.tsx`, `home.<language>.tsx`), and
 * the types keep every one of them complete. No word of these pages is written
 * anywhere else, so new wording is a change of `src/content/` alone.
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
  footer: { who: ReactNode; issues: ReactNode; mail: ReactNode; code: string };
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
    step1: { title: string; ask: ReactNode };
    step2: { title: string; idle: string };
    /** Where the button to publish will be. */
    publish: string;
    step3: { title: string; idle: string };
    /** Where the button to skip a week will be. */
    wait: string;
    tip: string;
  };
  steps: {
    heading: string;
    first: Titled & { when: string; count: string; rest: string };
    last: Titled & { when: string; example: string };
  };
  rows: {
    heading: string;
    link: Titled;
    publish: Titled;
    back: Titled;
    codes: Titled;
    several: Titled;
    decide: Titled;
  };
  end: { heading: string; need: string };
};
