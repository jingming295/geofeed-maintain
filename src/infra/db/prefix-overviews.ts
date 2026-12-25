import type { Pool } from "pg";
import { faultText, logLine } from "../logging/redact";
import { foreignRelatedCandidates } from "../../modules/publication/application/generate";
import type {
  FeedSource,
  PrefixLookup,
  PrefixOverview,
} from "../../modules/publication/ports/generator";

/*
 * The registry's last answers, kept so the page can preview a publish without
 * calling the registry. Publishing and syncing write them; the Pending diff
 * reads them. A real generation always asks RIPE itself, so a stale row can only
 * make a preview out of date, never put a wrong line in a published file.
 *
 * The rows are public registry facts, not account data, so they carry no owner.
 */

/** How long a sync may spend refreshing answers before it reports back. */
export const prefixOverviewRefreshBudgetMs = 20_000;
const refreshConcurrency = 4;

const ipv4Only = (cidrs: string[]) =>
  cidrs.filter((cidr) => !cidr.includes(":"));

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
  ): Promise<Map<string, PrefixOverview>> {
    if (resources.length === 0) return new Map();
    const { rows } = await this.pool.query<{
      prefix: string;
      origin_asn: string | null;
      related_prefixes: string[];
    }>(
      `SELECT prefix, origin_asn, related_prefixes
         FROM prefix_overviews WHERE prefix = ANY($1::text[])`,
      [resources],
    );
    return new Map(
      rows.map((row) => [
        row.prefix,
        { originAsn: row.origin_asn, relatedPrefixes: row.related_prefixes },
      ]),
    );
  }

  /**
   * A lookup that answers from the stored rows and never touches the network.
   * The split only asks about a record's own prefixes and the related ones
   * `foreignRelatedCandidates` keeps, so at most two reads load everything it
   * can ask. A stored answer's other entries (less-specific parents, `/25`+,
   * dirty ones) are ignored: the second read never fetches them. A prefix never
   * looked up answers empty: the preview shows its full expansion until the next
   * sync or publish.
   */
  async storedLookup(cidrs: string[]): Promise<PrefixLookup> {
    const ipv4 = ipv4Only(cidrs);
    const known = await this.read(ipv4);
    const related = [...known.entries()].flatMap(([prefix, row]) =>
      foreignRelatedCandidates(prefix, row.relatedPrefixes, ipv4),
    );
    if (related.length > 0) {
      for (const [prefix, row] of await this.read([...new Set(related)]))
        known.set(prefix, row);
    }
    return {
      async overview(resource) {
        return known.get(resource) ?? { relatedPrefixes: [], originAsn: null };
      },
    };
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
 * Asks about everything a generation of this record would: each IPv4 prefix,
 * then strictly more-specific related sub-prefixes outside the record's own
 * children (using the same filter as feed generation, so less-specific parents
 * and anything longer than `/24` are never asked about or stored on their
 * account). It never throws: a lookup that fails or runs out of budget leaves
 * that prefix's previous answer in place, and the sync that called this has
 * already succeeded.
 */
export async function refreshPrefixOverviews(
  source: FeedSource,
  lookup: PrefixLookup,
  asnId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    const { rows } = await source.load(asnId);
    const cidrs = ipv4Only(rows.map((row) => row.cidr));
    if (cidrs.length === 0) return;
    const asked = new Set<string>();
    const askAll = async (
      resources: string[],
      collectRelated: boolean,
    ): Promise<string[]> => {
      const queue = [...new Set(resources)].filter((r) => !asked.has(r));
      queue.forEach((resource) => asked.add(resource));
      const related: string[] = [];
      const worker = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          if (signal.aborted) return;
          const answer = await lookup.overview(next, signal).catch(() => null);
          if (answer && collectRelated)
            related.push(
              ...foreignRelatedCandidates(next, answer.relatedPrefixes, cidrs),
            );
        }
      };
      await Promise.all(Array.from({ length: refreshConcurrency }, worker));
      return related;
    };
    const related = await askAll(cidrs, true);
    if (related.length > 0) await askAll(related, false);
  } catch (error) {
    console.error(
      logLine("prefix-overviews", "refresh_failed", {
        error: faultText(error),
      }),
    );
  }
}
