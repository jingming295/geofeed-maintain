/**
 * What generating a feed needs from the outside world. The pipeline itself is
 * pure orchestration: it turns source rows into bytes through this port and
 * never reads the database or the network itself.
 */

/**
 * One annotated prefix of the record, already resolved to display names. The
 * four location fields are what its line prints (`printedLocation` in
 * `domain/feed.ts`): all four are empty when the country or region is retired.
 */
export type FeedSourceRow = {
  /** Canonical CIDR text, exactly as PostgreSQL prints it. */
  cidr: string;
  /** Empty when the country or region is retired. */
  countryCode: string;
  /**
   * `US-CA` shape; empty when the prefix has no subdivision, or when its
   * subdivision or its country or region is retired.
   */
  region: string;
  /** Empty without a city, or when the country or region is retired. */
  city: string;
  /** Empty without a zipcode, or when the country or region is retired. */
  postal: string;
};

export type FeedSourceRecord = {
  /** The record's AS number in decimal text, compared against RIPE's origin. */
  asNumber: string;
  /** Only live prefixes with a country: nothing else can produce a line. */
  rows: FeedSourceRow[];
};

export interface FeedSource {
  load(userAsnId: string): Promise<FeedSourceRecord>;
}

/**
 * One RIPE `prefix-overview` answer, reduced to what the split needs. A lookup
 * that cannot be trusted must throw: an upstream failure is never an empty set,
 * because an empty set would hand another network's /24 to this feed.
 */
export type PrefixOverview = {
  /** Sub-prefixes RIPE knows about, as CIDR text. */
  relatedPrefixes: string[];
  /** The first origin AS of the queried prefix, when RIPE reports one. */
  originAsn: string | null;
};

export interface PrefixLookup {
  /**
   * Bounded by the caller's signal, which carries the remaining budget.
   *
   * A fault on the way to the registry — unreachable, refused, a non-2xx answer,
   * or the lookup's own per-request timeout — is thrown as `UpstreamUnavailable`,
   * which the job records as its own failure code. An answer that arrived but
   * cannot be used (an unparseable body, a field of the wrong shape) is a plain
   * error: the outage is not the reason, so it stays a generation fault.
   */
  overview(resource: string, signal: AbortSignal): Promise<PrefixOverview>;
}

export type GeneratedFeed = {
  bytes: Uint8Array;
  lineCount: number;
};

export interface FeedGenerator {
  /**
   * Source rows plus the AS number in, one complete CSV out. Throws when the
   * result cannot be published honestly (too broad to expand, over the line cap,
   * nothing to write, upstream failure); the caller never writes a partial file.
   */
  build(
    source: FeedSourceRecord,
    lookup: PrefixLookup,
    signal: AbortSignal,
  ): Promise<GeneratedFeed>;
}
