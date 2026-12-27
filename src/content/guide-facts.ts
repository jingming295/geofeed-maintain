import type { Source } from "@/components/public/article";
import type { Line } from "@/components/public/article-parts";
import type { PublicLanguage } from "./public-pages";

/*
 * The parts of the guides that are data and the same in every language: the
 * lines of the examples, and the pages the facts are from. The AS number, the
 * address blocks and the domain name are among those kept for examples.
 */

export const lines = {
  /** A file of three lines. The guide goes through the first one, column by column. */
  file: [
    { text: "192.0.2.0/24,SG,SG-01,Singapore," },
    { text: "198.51.100.0/24,DE,DE-HE,Frankfurt," },
    { text: "2001:db8::/32,MY,MY-14,Kuala Lumpur," },
  ],

  /** One block goes from Columbus to Frankfurt: a line changes. */
  moved: [
    { sign: "−", text: "203.0.113.0/24,US,US-OH,Columbus," },
    { sign: "+", text: "203.0.113.0/24,DE,DE-HE,Frankfurt," },
  ],

  /** What is added to a record at RIPE and at APNIC. */
  field: [{ sign: "+", text: "geofeed: https://geofeed.example/…" }],

  /** What others see of a public comment at ARIN. */
  comment: [{ sign: "+", text: "Comment: Geofeed https://geofeed.example/…" }],

  /** What is added to a record at AFRINIC. */
  remark: [{ sign: "+", text: "remarks: Geofeed https://geofeed.example/…" }],

  /** A whole file: a comment, IPv6, and a line that stops at the country. */
  whole: [
    { text: "# AS64496, 27 December 2026" },
    { text: "192.0.2.0/24,SG,SG-01,Singapore," },
    { text: "198.51.100.0/24,DE,DE-HE,Frankfurt," },
    { text: "203.0.113.0/24,BR,,," },
    { text: "2001:db8::/32,MY,MY-14,Kuala Lumpur," },
  ],

  /** A subdivision code without its country or region, put right. */
  subdivision: [
    { sign: "−", text: "203.0.113.0/24,DE,HE,Frankfurt," },
    { sign: "+", text: "203.0.113.0/24,DE,DE-HE,Frankfurt," },
  ],
} as const satisfies Record<string, readonly Line[]>;

type Page = { name: string; href: string };
/** A page, and what differs where a language has a version of its own. */
type Versions = Page & Partial<Record<PublicLanguage, Partial<Page>>>;

const sources = {
  rfc8805: { name: "RFC 8805", href: "https://www.rfc-editor.org/rfc/rfc8805" },
  rfc9632: { name: "RFC 9632", href: "https://www.rfc-editor.org/rfc/rfc9632" },
  rfc4180: { name: "RFC 4180", href: "https://www.rfc-editor.org/rfc/rfc4180" },
  rfc4632: { name: "RFC 4632", href: "https://www.rfc-editor.org/rfc/rfc4632" },
  cloudflare: {
    name: "Cloudflare",
    href: "https://developers.cloudflare.com/network/ip-geolocation/",
  },
  shopify: {
    name: "Shopify",
    href: "https://help.shopify.com/en/manual/markets/getting-started/localization",
  },
  netflix: {
    name: "Netflix",
    href: "https://help.netflix.com/en/node/26100",
    zh: { href: "https://help.netflix.com/zh-cn/node/26100" },
  },
  stripe: {
    name: "Stripe",
    href: "https://docs.stripe.com/radar/rules/reference",
  },
  maxmind: {
    name: "MaxMind",
    href: "https://www.maxmind.com/en/geoip-data-correction-request",
  },
  "maxmind-accuracy": {
    name: "MaxMind",
    href: "https://support.maxmind.com/knowledge-base/articles/maxmind-geolocation-accuracy",
  },
  "maxmind-updates": {
    name: "MaxMind",
    href: "https://support.maxmind.com/knowledge-base/articles/download-and-update-maxmind-databases",
  },
  google: {
    name: "Google",
    href: "https://support.google.com/websearch/contact/ip?hl=en",
    zh: {
      name: "谷歌",
      href: "https://support.google.com/websearch/contact/ip?hl=zh-CN",
    },
  },
  ipinfo: {
    name: "IPinfo",
    href: "https://community.ipinfo.io/t/why-geofeed-works-as-a-fallback-not-a-foundation/7209",
  },
  "ipinfo-mistakes": {
    name: "IPinfo",
    href: "https://community.ipinfo.io/t/ip-geolocation-and-geofeeds-why-verification-matters/7216",
  },
  "lacnic-records": {
    name: "LACNIC",
    href: "https://www.lacnic.net/3106/2/lacnic/ip-geolocation",
  },
  lacnic: {
    name: "LACNIC",
    href: "https://www.lacnic.net/4874/2/lacnic/lacnic-geofeeds-service",
  },
  "registro-br": {
    name: "Registro.br",
    href: "https://registro.br/tecnologia/numeracao/geofeed",
  },
  "apnic-help": {
    name: "APNIC",
    href: "https://help.apnic.net/s/article/Geolocation",
  },
  "apnic-steps": {
    name: "APNIC",
    href: "https://blog.apnic.net/2024/12/05/how-to-boost-geolocation-accuracy-with-geofeed/",
  },
  iana: { name: "IANA", href: "https://www.iana.org/numbers" },
  "arin-transfers": {
    name: "ARIN",
    href: "https://www.arin.net/resources/registry/transfers/",
  },
  "ripe-fields": {
    name: "RIPE",
    href: "https://docs.db.ripe.net/RPSL-Object-Types/Descriptions-of-Primary-Objects",
  },
  "ripe-update": { name: "RIPE", href: "https://docs.db.ripe.net/FAQ" },
  "arin-modify": {
    name: "ARIN",
    href: "https://www.arin.net/resources/registry/manage/netmod/",
  },
  "arin-open": {
    name: "ARIN",
    href: "https://www.arin.net/participate/community/acsp/suggestions/2024/2024-10/",
  },
  afrinic: {
    name: "AFRINIC",
    href: "https://afrinic.net/support#whois-geofeed",
  },
  "gov-uk": {
    name: "GOV.UK",
    href: "https://www.gov.uk/government/publications/open-standards-for-government/country-codes",
  },
} as const satisfies Record<string, Versions>;

/** Names a source in this language, with half a sentence on what it says. */
export const sourcesIn =
  (language: PublicLanguage) =>
  (id: keyof typeof sources, covers: string): Source => {
    const { name, href, [language]: own }: Versions = sources[id];
    return { name, href, ...own, covers };
  };
