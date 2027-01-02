import type { Pool, PoolClient } from "pg";
import { faultCode, logLine } from "../logging/redact";
import {
  foreignRelatedCandidates,
  parseCidr,
} from "../../modules/publication/application/generate";
import type {
  FeedSource,
  PrefixLookup,
  PrefixOverview,
} from "../../modules/publication/ports/generator";

/*
 * The registry's last answers, kept so a publish can be previewed without calling
 * the registry. Publishing and syncing write them; the Pending diff reads them, and
 * so does the draft mark a sync settles (`draft-mark.ts`). A real generation always
 * asks RIPE itself, so a stale row can only make a preview out of date, never put a
 * wrong line in a published file.
 *
 * The rows are public registry facts, not account data, so they carry no owner.
 */

/** How long a sync may spend refreshing answers before it reports back. */
export const prefixOverviewRefreshBudgetMs = 20_000;
const refreshConcurrency = 4;

/** How long a failed prefix stays deprioritized in process memory. */
export const overviewFailureTtlMs = 15 * 60_000;
/** Hard upper bound on tracked failures so memory stays bounded. */
export const maxTrackedOverviewFailures = 10_000;

const ipv4Only = (cidrs: readonly string[]) => [
  ...new Set(cidrs.filter((cidr) => !cidr.includes(":"))),
];

const isWideIpv4 = (cidr: string): boolean => {
  const parsed = parseCidr(cidr);
  return parsed !== null && !parsed.ipv6 && parsed.mask < 24;
};

type StoredOverview = PrefixOverview & { fetchedAt: Date };

export type OverviewQueryable = Pick<Pool | PoolClient, "query">;

export type OverviewSnapshot = {
  lookup: PrefixLookup;
  /** Deduplicated owned IPv4 prefixes (all masks, used to exclude owned children). */
  ownIpv4: string[];
  /** Deduplicated owned IPv4 prefixes broader than `/24` (`mask < 24`). */
  wideCidrs: string[];
  /**
   * True when any filtered related sub-prefix discovered from a wide prefix's
   * stored answer has no row in `prefix_overviews` yet, so its origin AS is
   * unknown.
   */
  unresolvedRelated: boolean;
  /**
   * Normalized content fingerprint of the wide prefixes' filtered related lists
   * and those related prefixes' presence/origin ASNs; used by `draft-mark.ts`
   * to detect cache updates made while a comparison was in flight.
   */
  fingerprint: string;
};

/**
 * Bounded, process-local tracker for overview lookups that failed or timed out.
 * `oldestFirst` sorts each prefix by `Math.max(fetchedAt, failedAt)`, pushing
 * persistently timing-out wide prefixes behind healthy ones so they cannot
 * starve a record's 20 s refresh budget across consecutive syncs. Clears on
 * success, expires after `overviewFailureTtlMs`, and resets on process restart.
 */
export class OverviewFailureTracker {
  private readonly failures = new Map<
    string,
    { failedAt: number; expiresAt: number }
  >();
  private lastMaxFetchedAt = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  observeFetchedAt(fetchedAtMs: number): void {
    if (fetchedAtMs > this.lastMaxFetchedAt)
      this.lastMaxFetchedAt = fetchedAtMs;
  }

  markFailed(prefix: string): void {
    const now = this.now();
    // Stay strictly past the newest DB `fetched_at` observed so minor clock
    // skew between the app host and PostgreSQL cannot keep a failed prefix
    // ahead of already-cached healthy prefixes.
    const failedAt = Math.max(now, this.lastMaxFetchedAt + 1);
    if (
      !this.failures.has(prefix) &&
      this.failures.size >= maxTrackedOverviewFailures
    ) {
      for (const [key, entry] of this.failures)
        if (entry.expiresAt <= now) this.failures.delete(key);
      if (this.failures.size >= maxTrackedOverviewFailures)
        this.failures.clear();
    }
    this.failures.set(prefix, {
      failedAt,
      expiresAt: now + overviewFailureTtlMs,
    });
  }

  markAnswered(prefix: string, fetchedAtMs?: number): void {
    this.failures.delete(prefix);
    if (fetchedAtMs !== undefined) this.observeFetchedAt(fetchedAtMs);
  }

  failedAt(prefix: string): number {
    const entry = this.failures.get(prefix);
    if (!entry) return 0;
    if (entry.expiresAt <= this.now()) {
      this.failures.delete(prefix);
      return 0;
    }
    return entry.failedAt;
  }

  clear(): void {
    this.failures.clear();
    this.lastMaxFetchedAt = 0;
  }

  get size(): number {
    return this.failures.size;
  }
}

export class PostgresPrefixOverviews {
  constructor(
    private readonly pool: Pool,
    private readonly failures: OverviewFailureTracker = new OverviewFailureTracker(),
  ) {}

  async save(resource: string, overview: PrefixOverview): Promise<void> {
    const result = await this.pool.query<{ fetched_at: Date }>(
      `INSERT INTO prefix_overviews (prefix, origin_asn, related_prefixes)
       VALUES ($1, $2, $3)
       ON CONFLICT (prefix) DO UPDATE
         SET origin_asn = EXCLUDED.origin_asn,
             related_prefixes = EXCLUDED.related_prefixes,
             fetched_at = now()
       RETURNING fetched_at`,
      [resource, overview.originAsn, overview.relatedPrefixes],
    );
    this.failures.markAnswered(resource, result.rows[0]?.fetched_at.getTime());
  }

  markAnswered(prefix: string): void {
    this.failures.markAnswered(prefix);
  }

  markFailed(prefix: string): void {
    this.failures.markFailed(prefix);
  }

  private async read(
    resources: readonly string[],
    queryable: OverviewQueryable = this.pool,
  ): Promise<Map<string, StoredOverview>> {
    if (resources.length === 0) return new Map();
    const { rows } = await queryable.query<{
      prefix: string;
      origin_asn: string | null;
      related_prefixes: string[];
      fetched_at: Date;
    }>(
      `SELECT prefix, origin_asn, related_prefixes, fetched_at
         FROM prefix_overviews WHERE prefix = ANY($1::text[])`,
      [resources],
    );
    return new Map(
      rows.map((row) => [
        row.prefix,
        {
          originAsn: row.origin_asn,
          relatedPrefixes: row.related_prefixes,
          fetchedAt: row.fetched_at,
        },
      ]),
    );
  }

  /**
   * The rows of a record's own wide (`mask < 24`) IPv4 prefixes and of the
   * related sub-prefixes those lead to. Own `/24` and longer prefixes can never
   * have more-specific `/24` exclusions, so they are skipped for lookup while
   * the full `ownIpv4` list is passed to `foreignRelatedCandidates` so owned
   * `/24` children are still excluded from their covering parent.
   */
  private async loadStored(
    cidrs: readonly string[],
    queryable: OverviewQueryable = this.pool,
  ): Promise<{
    ownIpv4: string[];
    wideCidrs: string[];
    wideKnown: Map<string, StoredOverview>;
    wideRelated: Map<string, string[]>;
    related: string[];
    relatedKnown: Map<string, StoredOverview>;
    known: Map<string, StoredOverview>;
  }> {
    const ownIpv4 = ipv4Only(cidrs);
    const wideCidrs = ownIpv4.filter(isWideIpv4);
    const wideKnown = await this.read(wideCidrs, queryable);
    const wideRelated = new Map<string, string[]>();
    const relatedSet = new Set<string>();
    for (const prefix of wideCidrs) {
      const row = wideKnown.get(prefix);
      if (!row) continue;
      const filtered = [
        ...new Set(
          foreignRelatedCandidates(prefix, row.relatedPrefixes, ownIpv4),
        ),
      ].sort();
      wideRelated.set(prefix, filtered);
      for (const item of filtered) relatedSet.add(item);
    }
    const related = [...relatedSet].sort();
    const relatedKnown = await this.read(related, queryable);
    const known = new Map<string, StoredOverview>(wideKnown);
    for (const [prefix, row] of relatedKnown) known.set(prefix, row);
    return {
      ownIpv4,
      wideCidrs,
      wideKnown,
      wideRelated,
      related,
      relatedKnown,
      known,
    };
  }

  /**
   * Loads the stored answers for a record's wide IPv4 prefixes and their
   * filtered related sub-prefixes, together with whether any discovered related
   * sub-prefix lacks a stored row and a content fingerprint for concurrency
   * verification inside `draft-mark.ts`.
   */
  async snapshot(
    cidrs: readonly string[],
    queryable: OverviewQueryable = this.pool,
  ): Promise<OverviewSnapshot> {
    const {
      ownIpv4,
      wideCidrs,
      wideKnown,
      wideRelated,
      related,
      relatedKnown,
      known,
    } = await this.loadStored(cidrs, queryable);
    const unresolvedRelated = related.some(
      (prefix) => !relatedKnown.has(prefix),
    );
    const sortedWide = [...wideCidrs].sort();
    const fingerprint = JSON.stringify([
      sortedWide.map((prefix) => [
        prefix,
        wideKnown.has(prefix),
        wideRelated.get(prefix) ?? [],
      ]),
      related.map((prefix) => {
        const row = relatedKnown.get(prefix);
        return [prefix, row !== undefined, row?.originAsn ?? null];
      }),
    ]);
    return {
      lookup: {
        async overview(resource) {
          return known.get(resource) ?? { relatedPrefixes: [], originAsn: null };
        },
      },
      ownIpv4,
      wideCidrs,
      unresolvedRelated,
      fingerprint,
    };
  }

  /**
   * A lookup that answers from the stored rows and never touches the network. A
   * prefix never looked up answers empty: the preview shows its full expansion
   * until the next sync or publish.
   */
  async storedLookup(cidrs: readonly string[]): Promise<PrefixLookup> {
    return (await this.snapshot(cidrs)).lookup;
  }

  /**
   * What a refresh of these prefixes has to ask, in order: each owned IPv4
   * prefix broader than `/24` and each filtered related sub-prefix their stored
   * answers already lead to. Never-answered prefixes without a recent failure
   * come first (related before own), then older answers and deprioritized
   * recent failures in ascending `Math.max(fetchedAt, failedAt)` order.
   */
  async oldestFirst(cidrs: readonly string[]): Promise<string[]> {
    const { wideCidrs, related, known } = await this.loadStored(cidrs);
    let maxFetchedAt = 0;
    for (const row of known.values()) {
      const ms = row.fetchedAt.getTime();
      if (ms > maxFetchedAt) maxFetchedAt = ms;
    }
    this.failures.observeFetchedAt(maxFetchedAt);
    const score = (cidr: string) =>
      Math.max(
        known.get(cidr)?.fetchedAt.getTime() ?? 0,
        this.failures.failedAt(cidr),
      );
    return [...new Set([...related, ...wideCidrs])].sort(
      (a, b) => score(a) - score(b),
    );
  }
}

/**
 * Keeps every answer a lookup gets. A failed write only costs the preview some
 * freshness, so it never fails the publish or sync that made the lookup.
 */
export class RecordingPrefixLookup implements PrefixLookup {
  constructor(
    private readonly inner: PrefixLookup,
    private readonly store: Pick<PostgresPrefixOverviews, "save">,
  ) {}

  async overview(
    resource: string,
    signal: AbortSignal,
  ): Promise<PrefixOverview> {
    const overview = await this.inner.overview(resource, signal);
    await this.store.save(resource, overview).catch((error) => {
      console.error(
        logLine("prefix-overviews", "save_failed", {
          error: faultCode(error),
        }),
      );
    });
    return overview;
  }
}

/**
 * Asks about everything that can change a record's IPv4 expansion: each owned
 * IPv4 prefix broader than `/24`, and the strictly more-specific related
 * sub-prefixes outside the record's own children (using the same filter as feed
 * generation, so own `/24`+, less-specific parents and anything longer than
 * `/24` are never asked about or stored on their account). Each is asked once,
 * a few at a time, in `oldestFirst` order with O(1) queue operations. Newly
 * discovered related sub-prefixes go onto the urgent LIFO stack so they take the
 * next free slot in discovery order. Never throws: failed lookups (and lookups
 * aborted during a stalled round with zero answers) record a process-local
 * failure timestamp for deprioritization and leave prior stored answers intact.
 */
export async function refreshPrefixOverviews(
  source: FeedSource,
  lookup: PrefixLookup,
  overviews: Pick<PostgresPrefixOverviews, "oldestFirst"> &
    Partial<Pick<PostgresPrefixOverviews, "markAnswered" | "markFailed">>,
  asnId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    const { rows } = await source.load(asnId);
    const own = ipv4Only(rows.map((row) => row.cidr));
    const ownWide = own.filter(isWideIpv4);
    if (ownWide.length === 0 || signal.aborted) return;
    const ownWideSet = new Set(ownWide);
    const queued = new Set<string>();
    const base: string[] = [];
    for (const prefix of await overviews.oldestFirst(own)) {
      if (queued.has(prefix)) continue;
      queued.add(prefix);
      base.push(prefix);
    }
    let baseIndex = 0;
    const urgent: string[] = [];
    const hasPending = () => urgent.length > 0 || baseIndex < base.length;
    const takeNext = (): string | undefined => {
      if (urgent.length > 0) return urgent.pop();
      if (baseIndex < base.length) return base[baseIndex++];
      return undefined;
    };
    let answered = 0;
    const ask = async (prefix: string) => {
      let answer: PrefixOverview;
      try {
        answer = await lookup.overview(prefix, signal);
      } catch {
        // Genuine per-lookup failures/timeouts and total-stall rounds where
        // nothing succeeded demote the prefix; a budget cutoff after healthy
        // progress must not demote innocent in-flight prefixes or newly
        // discovered `/24` sub-prefixes.
        if (!signal.aborted || answered === 0) overviews.markFailed?.(prefix);
        return;
      }
      answered += 1;
      overviews.markAnswered?.(prefix);
      if (!ownWideSet.has(prefix)) return;
      const discovered: string[] = [];
      for (const related of foreignRelatedCandidates(
        prefix,
        answer.relatedPrefixes,
        own,
      )) {
        if (queued.has(related)) continue;
        queued.add(related);
        discovered.push(related);
      }
      // Push in reverse so urgent.pop() consumes them in discovery order.
      for (let i = discovered.length - 1; i >= 0; i -= 1)
        urgent.push(discovered[i]);
    };
    const asking = new Set<Promise<void>>();
    try {
      while (!signal.aborted && (hasPending() || asking.size > 0)) {
        while (
          !signal.aborted &&
          hasPending() &&
          asking.size < refreshConcurrency
        ) {
          const next = takeNext();
          if (next === undefined) break;
          const question: Promise<void> = ask(next).finally(() =>
            asking.delete(question),
          );
          asking.add(question);
        }
        if (signal.aborted || asking.size === 0) break;
        await Promise.race(asking);
      }
    } finally {
      await Promise.allSettled(asking);
    }
  } catch (error) {
    console.error(
      logLine("prefix-overviews", "refresh_failed", {
        error: faultCode(error),
      }),
    );
  }
}
