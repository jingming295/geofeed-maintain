import type { Pool } from "pg";
import { faultText, logLine } from "../logging/redact";
import { foreignRelatedCandidates } from "../../modules/publication/application/generate";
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

const ipv4Only = (cidrs: string[]) =>
  cidrs.filter((cidr) => !cidr.includes(":"));

type StoredOverview = PrefixOverview & { fetchedAt: Date };

export class PostgresPrefixOverviews {
  constructor(private readonly pool: Pool) {}

  async save(resource: string, overview: PrefixOverview): Promise<void> {
    await this.pool.query(
      `INSERT INTO prefix_overviews (prefix, origin_asn, related_prefixes)
       VALUES ($1, $2, $3)
       ON CONFLICT (prefix) DO UPDATE
         SET origin_asn = EXCLUDED.origin_asn,
             related_prefixes = EXCLUDED.related_prefixes,
             fetched_at = now()`,
      [resource, overview.originAsn, overview.relatedPrefixes],
    );
  }

  private async read(
    resources: string[],
  ): Promise<Map<string, StoredOverview>> {
    if (resources.length === 0) return new Map();
    const { rows } = await this.pool.query<{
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
   * The rows of a record's own IPv4 prefixes and of the related ones those lead
   * to. The split only asks about these, the ones `foreignRelatedCandidates`
   * keeps, so at most two reads load everything it can ask. A stored answer's
   * other entries (less-specific parents, `/25`+, dirty ones) are ignored: the
   * second read never fetches them.
   */
  private async stored(
    ipv4: string[],
  ): Promise<{ related: string[]; known: Map<string, StoredOverview> }> {
    const known = await this.read(ipv4);
    const related = [
      ...new Set(
        [...known].flatMap(([prefix, row]) =>
          foreignRelatedCandidates(prefix, row.relatedPrefixes, ipv4),
        ),
      ),
    ];
    for (const [prefix, row] of await this.read(related))
      known.set(prefix, row);
    return { related, known };
  }

  /**
   * A lookup that answers from the stored rows and never touches the network. A
   * prefix never looked up answers empty: the preview shows its full expansion
   * until the next sync or publish.
   */
  async storedLookup(cidrs: string[]): Promise<PrefixLookup> {
    const { known } = await this.stored(ipv4Only(cidrs));
    return {
      async overview(resource) {
        return known.get(resource) ?? { relatedPrefixes: [], originAsn: null };
      },
    };
  }

  /**
   * What a refresh of these prefixes has to ask, in order: each of them and each
   * related prefix their stored answers already lead to. What was never answered
   * comes first, a related prefix before the record's own, because its origin is
   * all that is still missing; then the rest, the oldest answer first. So a
   * refresh that runs out of time leaves only the newest answers unasked, and the
   * next one goes on where it stopped.
   */
  async oldestFirst(cidrs: string[]): Promise<string[]> {
    const ipv4 = ipv4Only(cidrs);
    const { related, known } = await this.stored(ipv4);
    const answeredAt = (cidr: string) =>
      known.get(cidr)?.fetchedAt.getTime() ?? 0;
    return [...related, ...ipv4].sort((a, b) => answeredAt(a) - answeredAt(b));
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
          error: faultText(error),
        }),
      );
    });
    return overview;
  }
}

/**
 * Asks about everything a generation of this record would: each IPv4 prefix, and
 * the strictly more-specific related sub-prefixes outside the record's own
 * children (using the same filter as feed generation, so less-specific parents
 * and anything longer than `/24` are never asked about or stored on their
 * account). Each is asked once, a few at a time, in `oldestFirst` order: a record
 * with more prefixes than one budget covers is still asked about in full over
 * several syncs. A related prefix that only a new answer names goes to the front
 * and takes the next free place. It never throws: a lookup that fails or runs out
 * of budget leaves that prefix's previous answer in place, and the sync that
 * called this has already succeeded.
 */
export async function refreshPrefixOverviews(
  source: FeedSource,
  lookup: PrefixLookup,
  overviews: Pick<PostgresPrefixOverviews, "oldestFirst">,
  asnId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    const { rows } = await source.load(asnId);
    const own = ipv4Only(rows.map((row) => row.cidr));
    if (own.length === 0) return;
    let queue = await overviews.oldestFirst(own);
    const queued = new Set(queue);
    const ask = async (prefix: string) => {
      const answer = await lookup.overview(prefix, signal).catch(() => null);
      if (!answer || !own.includes(prefix)) return;
      const found = new Set(
        foreignRelatedCandidates(prefix, answer.relatedPrefixes, own).filter(
          (related) => !queued.has(related),
        ),
      );
      found.forEach((related) => queued.add(related));
      queue = [...found, ...queue];
    };
    const asking = new Set<Promise<void>>();
    while (!signal.aborted && (queue.length > 0 || asking.size > 0)) {
      while (queue.length > 0 && asking.size < refreshConcurrency) {
        const question: Promise<void> = ask(queue.shift()!).finally(() =>
          asking.delete(question),
        );
        asking.add(question);
      }
      await Promise.race(asking);
    }
    await Promise.all(asking);
  } catch (error) {
    console.error(
      logLine("prefix-overviews", "refresh_failed", {
        error: faultText(error),
      }),
    );
  }
}
