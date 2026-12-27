import type { LanguageOf, PublicPageId } from "./public-pages";

/** In every language of the page it stands on; `null` while nobody knows it. */
type Known<Id extends PublicPageId> = Record<LanguageOf<Id>, string> | null;

export type SiteFacts = {
  /** Who is responsible for the site. */
  owner: { name: string; url: string };
  /** Where questions and problems go, in public. */
  issuesUrl: string;
  /** For private matters and security reports. */
  email: string;
  sourceUrl: string;
  /** The day from which the privacy notice, and the terms, apply. */
  noticeFrom: Known<"privacy">;
  termsFrom: Known<"terms">;
  /** The company that sends the site's email. */
  mailCompany: Known<"privacy">;
  /** The company whose server the site runs on, and the server's country. */
  serverCompany: Known<"privacy">;
  serverCountry: Known<"privacy">;
  /** Whether data leaves Malaysia: a paragraph of its own, whole sentences. */
  leavesMalaysia: Known<"privacy">;
  /** What the service in front of the site logs, and for how long. */
  proxyLogs: Known<"privacy">;
  proxyKeeps: Known<"privacy">;
};

/** The facts that may still be missing. */
export type OpenFact = {
  [Name in keyof SiteFacts]: null extends SiteFacts[Name] ? Name : never;
}[keyof SiteFacts];

/*
 * What the public pages say about who runs this site (epic 11, AD-29), and the
 * one place these are written. A site run by somebody else changes this function
 * first and then reads the privacy notice again from the top, in every language:
 * it also says that our address is a Gmail address, and that whoever is
 * responsible for the site runs the server. A fact nobody knows yet is `null`,
 * the pages show that it is still missing, and
 * `tests/client/public-pages.test.ts` holds the list of those names.
 */
export function siteFacts(): SiteFacts {
  return {
    owner: {
      name: "github.com/jingming295",
      url: "https://github.com/jingming295",
    },
    issuesUrl: "https://github.com/jingming295/geofeed-maintain/issues",
    email: "jingming295@gmail.com",
    sourceUrl: "https://github.com/jingming295/geofeed-maintain",
    noticeFrom: null,
    termsFrom: null,
    mailCompany: null,
    serverCompany: null,
    serverCountry: null,
    leavesMalaysia: null,
    proxyLogs: null,
    proxyKeeps: null,
  };
}
