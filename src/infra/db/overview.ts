import type { PostgresIdentityStore } from "./identity-store";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  stripPrefixViewOf,
  type StripPrefixRow,
  type StripPrefixView,
} from "./strip-prefix";

/*
 * Overview aggregate (story 8.3) plus the address-space strips (story 8.4).
 * One authorized transaction: the aggregate statement answers the sentence and
 * every row's metadata, the strips statement adds the run-shaped address space
 * for `/app`. Ownership is derived from the session token — the user id never
 * appears as an input.
 *
 * The prefix count keeps the CSV generation's mouth: `route_active AND
 * country_code IS NOT NULL`. Locations use the same identity the strips and
 * the ruler display — DISTINCT (country_code, coalesce(city name, '')) with
 * cities LEFT JOINed, so `city_id` NULL reads as the country's one
 * "city-less" location and two city rows sharing a displayed name are one
 * location, exactly the place a block would be named by. `unlocated` counts
 * what the same mouth leaves behind — active prefixes with
 * `country_code IS NULL` — so the row can nudge without inflating the
 * headline. `retired` (epic 10, story 3) is a part of the located side: the
 * prefixes whose country or subdivision an ISO 3166 sync retired, which the
 * feed prints empty until their owner chooses a current code.
 *
 * The cheap pending mark (draft-detection.md): compare the record's current
 * `input_revision` with the one the pointed version was built from. A write
 * that moves what the feed is built from moves it — a location, or a located
 * prefix that went away or came back — so restoring the version that matches
 * the annotations clears the mark again. The two numbers only stand for the
 * two files, so a sync ends with comparing the files themselves and makes the
 * numbers agree with what it found (`draft-mark.ts`). No pointer means never
 * published (pending); a version without one is a migration import, whose
 * legacy bytes were never verified against the imported annotations, so such
 * records stay pending until the first real publish.
 */

export type OverviewAsn = {
  id: string;
  asNumber: number;
  publicId: string;
  prefixCount: number;
  /** Active prefixes the CSV mouth leaves out: no country annotated yet. */
  unlocated: number;
  /**
   * Prefixes of the same mouth as `prefixCount` whose country or region or
   * subdivision an ISO 3166 sync retired (epic 10, story 3): the ones whose
   * owner has to choose a new code.
   */
  retired: number;
  version: number | null;
  publishedAt: Date | null;
  pending: boolean;
  blocked: boolean;
  /**
   * A `pending` zero-active sync candidate waits on this record (row-level
   * probe, story 8.8): true is the client's licence to fetch the candidates
   * read; false means the request is skippable.
   */
  hasCandidate: boolean;
};

export type Overview = {
  totals: { networks: number; prefixes: number; locations: number };
  asns: OverviewAsn[];
};

/*
 * Story 8.4: the address strip's server-side shape. A run is one maximal
 * island of same-(country, city) prefixes in CIDR order — the same city
 * reappearing later is a second run, and the client links them by name.
 * `start` is the run's first prefix index (0-based) inside the ASN's ordered
 * prefix list, so the sparse strip, the dense scrub arithmetic and the ruler
 * all share one coordinate system. Sparse records (≤ 160 prefixes) also carry
 * the per-prefix CIDR list and what the inspector card shows, so a click needs
 * no request; dense records ship runs only and the card reads on demand.
 */
export type OverviewStripRun = {
  country: string;
  countryName: string;
  /**
   * An ISO 3166 sync retired the run's country or region (epic 10): the
   * legend and the card's title mark it, and its lines print no location.
   */
  countryRetired: boolean;
  city: string;
  start: number;
  length: number;
  cidrs?: string[];
  /** Parallel to `cidrs`: the inspector card's answer for each block. */
  details?: StripPrefixView[];
};

export type OverviewStrips = {
  dense: boolean;
  runs: OverviewStripRun[];
};

export type OverviewAsnWithStrips = OverviewAsn & { strips: OverviewStrips };

export type OverviewWithStrips = {
  totals: Overview["totals"];
  asns: OverviewAsnWithStrips[];
};

/*
 * One card target at most (story 8.6): the chosen waiting draft, else the last
 * publish. `drafts` is the cheap mark over non-blocked records (a blocked
 * record shows no card and no Publish, so it cannot "wait"); blocked records
 * are never the target, and when nothing waits the read still serves the
 * quiet card's published preview. The user can flip through drafts
 * (`?draft=<asn>`): a valid choice is honoured, anything else falls back to
 * the first in aggregate order. A quiet account picks the most recent
 * `publishedAt` among non-blocked records.
 *
 * A pure function (no database, no "server-only") so the card-target rules
 * are testable on their own; `server/overview.ts` calls it inside the page
 * read.
 */
export function pendingTarget(
  asns: OverviewAsn[],
  preferred?: string,
): {
  asnId: string | null;
  drafts: number;
} {
  const acting = asns.filter((asn) => !asn.blocked);
  const waiting = acting.filter((asn) => asn.pending);
  if (waiting.length > 0) {
    // The user can flip through drafts (`?draft=<asn>`): a valid choice is
    // honoured, anything else falls back to the first in aggregate order.
    const chosen = preferred
      ? waiting.find((asn) => String(asn.asNumber) === preferred)
      : undefined;
    return { asnId: (chosen ?? waiting[0]).id, drafts: waiting.length };
  }
  const published = acting
    .filter((asn) => asn.version !== null && asn.publishedAt !== null)
    .sort(
      (a, b) =>
        (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0),
    );
  return published[0]
    ? { asnId: published[0].id, drafts: 0 }
    : { asnId: null, drafts: 0 };
}

// Past this many prefixes a block per prefix is noise (spine [ASSUMPTION]).
export const STRIP_DENSE_AT = 160;

/*
 * Story 8.8: the Operator log's two traceable sources and nothing else — a
 * publish is a `succeeded` job joined to the version it produced and the
 * record it belongs to, a sign-in is the actor's own `mfa_login` audit row
 * (identity-mfa.ts is the only writer; no plain `login` row is ever written,
 * so none is read). Syncs and edits write no event rows, so they never appear
 * here: an honest short list beats an invented feed. The first page holds 20
 * entries (FR-L9); ordering is by each source's own completion time.
 */
export const OPERATOR_LOG_LIMIT = 20;

export type OperatorLogEvent = {
  /** Stable across renders: `publish:<job id>` / `signin:<event id>`. */
  id: string;
  kind: "publish" | "signin";
  at: Date;
  /** Publish only: the record the job produced a version for. */
  asNumber: number | null;
  version: number | null;
  lineCount: number | null;
  /** Sign-in only: the one finish every sign-in passes (`mfa_login`). */
  method: "two-step" | null;
};

// Both halves of the union answer one shape; `as_number` is int8 → string.
const operatorLogSql = `
  SELECT kind, id, at, as_number, version, line_count, method
    FROM (
      SELECT 'publish'::text AS kind,
             'publish:' || fj.id AS id,
             fj.finished_at AS at,
             ua.as_number AS as_number,
             fv.version AS version,
             fv.line_count AS line_count,
             NULL::text AS method
        FROM feed_jobs fj
        JOIN user_asns ua ON ua.id = fj.user_asn_id
        JOIN feed_versions fv ON fv.id = fj.version_id
       WHERE ua.user_id = $1
         AND ua.deleted_at IS NULL
         AND fj.state = 'succeeded'
         AND fj.finished_at IS NOT NULL
      UNION ALL
      SELECT 'signin'::text,
             'signin:' || e.id,
             e.created_at,
             NULL::bigint,
             NULL::int,
             NULL::int,
             e.action
        FROM identity_audit_events e
       WHERE e.actor_user_id = $1
         AND e.action = 'mfa_login'
    ) events
   ORDER BY at DESC, id DESC
   LIMIT ${OPERATOR_LOG_LIMIT}`;

type OperatorLogRow = {
  kind: "publish" | "signin";
  id: string;
  at: Date;
  as_number: string | null;
  version: number | null;
  line_count: number | null;
  method: string | null;
};

function rowToEvent(row: OperatorLogRow): OperatorLogEvent {
  return {
    id: row.id,
    kind: row.kind,
    at: new Date(row.at),
    asNumber:
      row.kind === "publish" && row.as_number !== null
        ? asNumber(row.as_number)
        : null,
    version: row.kind === "publish" ? row.version : null,
    lineCount: row.kind === "publish" ? row.line_count : null,
    method:
      row.kind === "signin" && row.method === "mfa_login" ? "two-step" : null,
  };
}

// as_number comes back as a string (int8); every other count is int.
type RowQuery = {
  id: string;
  as_number: string;
  public_id: string;
  prefix_count: number;
  unlocated: number;
  retired: number;
  version: number | null;
  published_at: Date | null;
  version_input_revision: number | null;
  input_revision: number;
  moderation_block: boolean;
  has_candidate: boolean;
};

// One statement, one snapshot: the per-ASN rows and the cross-record totals
// (summed prefixes, distinct locations) come from the same CTE read, so the
// sentence and the rows beneath it can never disagree.
//
// The sidebar reads it on every page, so each record's prefixes are read once
// (review finding A12): one pass over the record's routed prefixes counts all
// three numbers and collects the record's locations, and the total counts the
// distinct ones across records. It used to read them four times — a subquery
// per count and a scan of every prefix for the total — and the pass is about
// three times faster at 20 records of 5000 prefixes (170 ms to 54 ms).
const aggregateSql = `
  WITH tallied AS (
    SELECT ua.id, ua.as_number, ua.public_id, ua.input_revision,
           ua.moderation_block,
           n.prefix_count, n.unlocated, n.retired,
           -- Row-level candidate probe (story 8.8): one EXISTS per record, so
           -- the row knows whether the client's candidates read is worth
           -- making at all.
           (SELECT EXISTS (SELECT 1
                             FROM prefix_sync_candidates psc
                            WHERE psc.user_asn_id = ua.id
                              AND psc.state = 'pending')) AS has_candidate,
           fp.version_id, fv.version, fv.created_at AS published_at,
           fv.input_revision AS version_input_revision,
           n.places
      FROM user_asns ua
      CROSS JOIN LATERAL (
        -- The CSV mouth (a country), what it leaves behind (no country yet),
        -- and, epic 10 story 3, the located prefixes whose country or
        -- subdivision an ISO 3166 sync retired. Each prefix counts once,
        -- whichever of its two codes is retired. The retired sets are small,
        -- so they are matched as hashed semi-joins; a join per prefix doubled
        -- the aggregate at 5000 prefixes a record.
        SELECT (count(*) FILTER (WHERE pr.country_code IS NOT NULL))::int
                 AS prefix_count,
               (count(*) FILTER (WHERE pr.country_code IS NULL))::int
                 AS unlocated,
               (count(*) FILTER (
                  WHERE pr.country_code IS NOT NULL
                    AND (pr.country_code IN (SELECT rc.code
                                               FROM countries rc
                                              WHERE rc.retired_at IS NOT NULL)
                         OR (pr.country_code, pr.subdivision_code) IN (
                              SELECT rs.country_code, rs.code
                                FROM subdivisions rs
                               WHERE rs.retired_at IS NOT NULL))))::int
                 AS retired,
               -- Location identity is the displayed one, shared with the
               -- strips: (country, coalesce(city name, '')) with cities LEFT
               -- JOINed, so a city-less prefix is the country's one "no city"
               -- location and two same-named city rows are one location, not
               -- two row identities. A country code is always two letters, so
               -- "XX name" names exactly one pair.
               array_agg(DISTINCT pr.country_code || ' ' || coalesce(ci.name, ''))
                 FILTER (WHERE pr.country_code IS NOT NULL) AS places
          FROM prefixes pr
          LEFT JOIN cities ci ON ci.user_id = pr.user_id AND ci.id = pr.city_id
         WHERE pr.user_asn_id = ua.id
           AND pr.user_id = ua.user_id
           AND pr.route_active
      ) n
      LEFT JOIN feed_pointers fp ON fp.user_asn_id = ua.id
      LEFT JOIN feed_versions fv
             ON fv.user_asn_id = ua.id AND fv.id = fp.version_id
            AND fv.state = 'successful'
     WHERE ua.user_id = $1 AND ua.deleted_at IS NULL
  ),
  counted AS (
    SELECT id, as_number, public_id, input_revision, moderation_block,
           prefix_count, unlocated, retired, has_candidate,
           version_id, version, published_at, version_input_revision
      FROM tallied
  )
  SELECT coalesce(
           (SELECT json_agg(row_to_json(counted) ORDER BY counted.as_number, counted.id)
              FROM counted),
           '[]'::json
         ) AS asns,
         (SELECT coalesce(sum(prefix_count), 0)::int FROM counted) AS prefixes,
         -- A location two records share is one location.
         (SELECT count(DISTINCT place)::int
            FROM tallied, unnest(tallied.places) AS place) AS locations`;

type AggregateRow = { asns: RowQuery[]; prefixes: number; locations: number };

/*
 * The strips statement (story 8.4): gaps-and-islands over the same prefix
 * mouth as `aggregateSql`. `ordered` numbers each qualifying prefix inside its
 * ASN by CIDR; the difference between that numbering and the numbering inside
 * each (ASN, country, city) partition is constant exactly across a consecutive
 * same-city island, so it names the run. City identity is the displayed name
 * (country-level prefixes coalesce to ''), which is also what the client's
 * ruler and highlight link segments by. `FILTER (WHERE NOT dense)` keeps the
 * per-prefix CIDR list out of dense records entirely — the payload, not just
 * the rendering, stays run-shaped there.
 *
 * `counted` is MATERIALIZED: inlined, its correlated count was copied into
 * every `ct.prefix_count` below and re-run for each prefix at each one (5
 * dense records of 5000 prefixes took 42 s). Computed once per record, the
 * sparse-only probes cost dense records nothing.
 */
const stripsSql = `
  WITH counted AS MATERIALIZED (
    SELECT ua.id,
           (SELECT count(*)::int
              FROM prefixes pr
             WHERE pr.user_asn_id = ua.id
               AND pr.user_id = ua.user_id
               AND pr.route_active
               AND pr.country_code IS NOT NULL) AS prefix_count
      FROM user_asns ua
     WHERE ua.user_id = $1 AND ua.deleted_at IS NULL
  ),
  ordered AS (
    SELECT pr.user_asn_id,
           row_number() OVER (PARTITION BY pr.user_asn_id
                              ORDER BY pr.canonical_cidr) AS idx,
           row_number() OVER (PARTITION BY pr.user_asn_id ORDER BY pr.canonical_cidr)
             - row_number() OVER (PARTITION BY pr.user_asn_id, pr.country_code,
                                  coalesce(ci.name, '')
                                  ORDER BY pr.canonical_cidr) AS island,
           pr.country_code,
           coalesce(ci.name, '') AS city,
           (ct.prefix_count > ${STRIP_DENSE_AT}) AS dense,
           text(pr.canonical_cidr) AS cidr,
           pr.subdivision_code,
           -- The card's line prints through generation's rule, which needs to
           -- know whether the subdivision is retired; the country's status is
           -- the run's own, read once per run below. Only sparse records ship
           -- details, so only they probe the dictionary.
           CASE WHEN ct.prefix_count <= ${STRIP_DENSE_AT} THEN EXISTS (
             SELECT 1 FROM subdivisions sd
              WHERE sd.country_code = pr.country_code
                AND sd.code = pr.subdivision_code
                AND sd.retired_at IS NOT NULL) END AS subdivision_retired,
           z.code AS postal,
           family(pr.canonical_cidr) AS family,
           masklen(pr.canonical_cidr) AS masklen,
           -- The same probes as the card's own read; only sparse records ship them.
           CASE WHEN ct.prefix_count <= ${STRIP_DENSE_AT} THEN EXISTS (
             SELECT 1 FROM prefixes c
              WHERE c.user_id = $1 AND c.user_asn_id = pr.user_asn_id
                AND c.canonical_cidr << pr.canonical_cidr) END AS child_within,
           CASE WHEN ct.prefix_count <= ${STRIP_DENSE_AT} THEN EXISTS (
             SELECT 1 FROM prefixes q
              WHERE q.user_id = $1 AND q.user_asn_id = pr.user_asn_id
                AND q.canonical_cidr >> pr.canonical_cidr) END AS parent_above
      FROM prefixes pr
      JOIN user_asns ua ON ua.id = pr.user_asn_id
      JOIN counted ct ON ct.id = pr.user_asn_id
      LEFT JOIN cities ci ON ci.user_id = pr.user_id AND ci.id = pr.city_id
      LEFT JOIN zipcodes z ON z.user_id = pr.user_id AND z.id = pr.zipcode_id
     WHERE pr.user_id = $1
       AND ua.user_id = $1
       AND ua.deleted_at IS NULL
       AND pr.route_active
       AND pr.country_code IS NOT NULL
  ),
  islands AS (
    SELECT user_asn_id, country_code, city,
           (min(idx) - 1)::int AS start,
           count(*)::int AS length,
           array_agg(cidr ORDER BY idx) FILTER (WHERE NOT dense) AS cidrs,
           json_agg(json_build_object(
                      'cidr', cidr,
                      'subdivision_code', subdivision_code,
                      'subdivision_retired', subdivision_retired,
                      'postal', postal,
                      'family', family,
                      'masklen', masklen,
                      'child_within', child_within,
                      'parent_above', parent_above
                    ) ORDER BY idx) FILTER (WHERE NOT dense) AS details
      FROM ordered
     GROUP BY user_asn_id, country_code, city, island
  )
  SELECT i.user_asn_id AS asn_id,
         json_agg(json_build_object(
                    'country', i.country_code,
                    'countryName', coalesce(co.name, i.country_code),
                    'countryRetired', co.retired_at IS NOT NULL,
                    'city', i.city,
                    'start', i.start,
                    'length', i.length,
                    'cidrs', i.cidrs,
                    'details', i.details
                  ) ORDER BY i.start) AS runs
    FROM islands i
    LEFT JOIN countries co ON co.code = i.country_code
   GROUP BY i.user_asn_id`;

// json_agg comes back parsed; the cidrs key is absent (not null) for dense.
type StripRowRow = {
  asn_id: string;
  runs:
    | {
        country: string;
        countryName: string | null;
        countryRetired: boolean;
        city: string | null;
        start: number;
        length: number;
        cidrs: string[] | null;
        // The run's own country, name, status and city complete each one.
        details:
          | Omit<
              StripPrefixRow,
              "country_code" | "country_name" | "country_retired" | "city"
            >[]
          | null;
      }[]
    | null;
};

function toStrips(
  prefixCount: number,
  rows: StripRowRow["runs"] | undefined,
): OverviewStrips {
  return {
    dense: prefixCount > STRIP_DENSE_AT,
    runs: (rows ?? []).map((run) => ({
      country: run.country,
      countryName: run.countryName ?? run.country,
      countryRetired: run.countryRetired === true,
      city: run.city ?? "",
      start: run.start,
      length: run.length,
      ...(run.cidrs ? { cidrs: run.cidrs } : {}),
      ...(run.details
        ? {
            details: run.details.map((detail) =>
              stripPrefixViewOf({
                ...detail,
                country_code: run.country,
                country_name: run.countryName,
                country_retired: run.countryRetired === true,
                city: run.city,
              }),
            ),
          }
        : {}),
    })),
  };
}

function asNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new Error("Stored ASN is outside the safe integer range.");
  return parsed;
}

function rowToAsn(row: RowQuery): OverviewAsn {
  const published = row.version !== null;
  return {
    id: row.id,
    asNumber: asNumber(row.as_number),
    publicId: row.public_id,
    prefixCount: row.prefix_count,
    unlocated: row.unlocated,
    retired: row.retired,
    version: published ? row.version : null,
    // json_agg renders timestamptz as an ISO string, not a Date — coerce so
    // Intl never receives a string ("Invalid time value" on first publish).
    publishedAt: published
      ? new Date(row.published_at as unknown as string)
      : null,
    // A record that never published and has no feed line has nothing to wait
    // with: publishing it would produce an empty file. A published record that
    // lost its last line is different, its public file still has to change.
    pending: published
      ? row.version_input_revision !== row.input_revision
      : row.prefix_count > 0,
    blocked: row.moderation_block,
    hasCandidate: row.has_candidate,
  };
}

export class PostgresOverview {
  constructor(private readonly identity: PostgresIdentityStore) {}

  // The one statement both reads start from: per-ASN rows and the cross-record
  // totals come out of the same CTE snapshot, so the sentence and the rows
  // beneath it can never disagree.
  private async aggregate(tx: IdentityTransaction, userId: string) {
    const result = await tx.query<AggregateRow>(aggregateSql, [userId]);
    const row = result.rows[0];
    const asns = (row?.asns ?? []).map(rowToAsn);
    return { row, asns };
  }

  list(token: string): Promise<Overview> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const { row, asns } = await this.aggregate(tx, actor.user.id);
      return {
        totals: {
          networks: asns.length,
          prefixes: row?.prefixes ?? 0,
          locations: row?.locations ?? 0,
        },
        asns,
      };
    });
  }

  /*
   * The `/app` page read: the 8.3 aggregate plus the 8.4 strips in the same
   * authorized transaction. The sidebar layout keeps calling `list()` — this
   * heavier payload is page-only by design. Records with no qualifying
   * prefixes simply have no islands row, which becomes an honest empty strip.
   */
  listWithStrips(token: string): Promise<OverviewWithStrips> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const { row, asns } = await this.aggregate(tx, actor.user.id);
      const strips = await tx.query<StripRowRow>(stripsSql, [actor.user.id]);
      const runsByAsn = new Map(
        strips.rows.map((strip) => [strip.asn_id, strip.runs]),
      );
      return {
        totals: {
          networks: asns.length,
          prefixes: row?.prefixes ?? 0,
          locations: row?.locations ?? 0,
        },
        asns: asns.map((asn) => ({
          ...asn,
          strips: toStrips(asn.prefixCount, runsByAsn.get(asn.id)),
        })),
      };
    });
  }

  /*
   * Story 8.8: the Operator log, in its own authorized read transaction — the
   * page assembles it beside the aggregate, and a failure here degrades only
   * the log column, never the sentence. The user id is derived from the token
   * exactly like every other read, and each row names a real `feed_jobs` or
   * `identity_audit_events` row it can be traced back to.
   */
  operatorLog(token: string): Promise<OperatorLogEvent[]> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const result = await tx.query<OperatorLogRow>(operatorLogSql, [
        actor.user.id,
      ]);
      return result.rows.map(rowToEvent);
    });
  }
}
