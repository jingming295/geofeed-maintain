/*
 * What the public pages say about who runs this site (epic 11, AD-29). The one
 * place these are written: a site run by somebody else changes this function
 * and nothing more. A fact nobody knows yet is `null`, the pages show that it is
 * still missing, and `tests/client/public-pages.test.ts` holds the list of
 * those names.
 */
export function siteFacts() {
  return {
    /** Who is responsible for the site. */
    owner: {
      name: "github.com/jingming295",
      url: "https://github.com/jingming295",
    },
    /** Where questions and problems go, in public. */
    issuesUrl: "https://github.com/jingming295/geofeed-maintain/issues",
    /** For private matters and security reports. */
    email: "jingming295@gmail.com",
    sourceUrl: "https://github.com/jingming295/geofeed-maintain",
  };
}
