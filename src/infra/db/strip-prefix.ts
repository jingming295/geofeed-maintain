import type { PostgresIdentityStore } from "./identity-store";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import { printedLocation } from "../../modules/publication/domain/feed";

/*
 * Story 8.5: the inspector card's single-prefix read. The address strip
 * addresses prefixes by index — the same coordinate system the 8.4 runs
 * established — because a dense strip never carries CIDRs to the client. The
 * index is resolved here against the exact same mouth and ordering as the
 * strips statement (`route_active AND country_code IS NOT NULL`, CIDR order),
 * so the card and the strip can never disagree about which prefix index N is.
 *
 * Ownership is never an input: the record is resolved by (user_id = actor,
 * id = asnId, deleted_at IS NULL) inside the authorized transaction, and a
 * foreign or unknown asnId finds no row — the same not_found as an index past
 * the end, byte-identical by construction (one code path, one message).
 */

// What the card renders. `country`/`region`/`city`/`postal` are the
// `FeedSourceRow` synonym fields, printed by generation's own rule
// (`printedLocation`: region in the `US-CA` shape, city and postal resolved to
// the owner's dictionary names, every column cleaned, and a retired country or
// region printing all four empty), so the card's five-column line is the
// annotation's definitional output, and `expandsTo`/`childWithin`/`parentAbove`
// are the honest-approximation flags (mask arithmetic, never real generation).
// The title names where the prefix is stored, whatever its line prints:
// `countryName` and `cityName` are the stored names, and `countryRetired` puts
// the retired mark after the country or region.
export type StripPrefixView = {
  cidr: string;
  country: string;
  countryName: string;
  /** An ISO 3166 sync retired the country or region (epic 10). */
  countryRetired: boolean;
  region: string;
  city: string;
  /** The stored city's name, or "" for a country-level annotation. */
  cityName: string;
  postal: string;
  /** IPv4 wider than /24 expands to this many /24 lines; everything else is 1. */
  expandsTo: number;
  /** A more specific prefix of this record lies inside this one. */
  childWithin: boolean;
  /** A wider prefix of this record contains this one. */
  parentAbove: boolean;
};

/*
 * One statement: the index-th qualifying prefix of the record, its resolved
 * location names, whether its country or subdivision is retired, and the two
 * containment flags as EXISTS probes over the record's own prefix rows. `ORDER
 * BY canonical_cidr` with LIMIT/OFFSET keeps the strips' coordinate system; the
 * UNIQUE(user_asn_id, canonical_cidr) constraint makes the order total, so no
 * id tiebreak is needed here.
 */
const stripPrefixSql = `
  WITH target AS (
    SELECT p.canonical_cidr, p.country_code, p.subdivision_code,
           p.city_id, p.zipcode_id
      FROM prefixes p
      JOIN user_asns ua ON ua.id = p.user_asn_id AND ua.user_id = p.user_id
     WHERE p.user_id = $1
       AND p.user_asn_id = $2
       AND ua.deleted_at IS NULL
       AND p.route_active
       AND p.country_code IS NOT NULL
     ORDER BY p.canonical_cidr
     LIMIT 1 OFFSET $3
  )
  SELECT t.canonical_cidr::text AS cidr,
         t.country_code,
         co.name AS country_name,
         t.subdivision_code,
         co.retired_at IS NOT NULL AS country_retired,
         sd.retired_at IS NOT NULL AS subdivision_retired,
         ci.name AS city,
         z.code AS postal,
         family(t.canonical_cidr) AS family,
         masklen(t.canonical_cidr) AS masklen,
         EXISTS (SELECT 1
                   FROM prefixes c
                  WHERE c.user_id = $1
                    AND c.user_asn_id = $2
                    AND c.canonical_cidr << t.canonical_cidr) AS child_within,
         EXISTS (SELECT 1
                   FROM prefixes q
                  WHERE q.user_id = $1
                    AND q.user_asn_id = $2
                    AND q.canonical_cidr >> t.canonical_cidr) AS parent_above
    FROM target t
    LEFT JOIN countries co ON co.code = t.country_code
    LEFT JOIN subdivisions sd
           ON sd.country_code = t.country_code AND sd.code = t.subdivision_code
    LEFT JOIN cities ci ON ci.user_id = $1 AND ci.id = t.city_id
    LEFT JOIN zipcodes z ON z.user_id = $1 AND z.id = t.zipcode_id`;

export type StripPrefixRow = {
  cidr: string;
  country_code: string;
  country_name: string | null;
  subdivision_code: string | null;
  // Whether an ISO 3166 sync retired the country or the subdivision (epic 10):
  // the card's line prints through generation's rule (`printedLocation`), and
  // the title marks a retired country or region.
  country_retired: boolean;
  subdivision_retired: boolean;
  city: string | null;
  postal: string | null;
  family: number;
  masklen: number;
  child_within: boolean;
  parent_above: boolean;
};

/** One prefix row as the card shows it; the strips payload builds the same. */
export function stripPrefixViewOf(row: StripPrefixRow): StripPrefixView {
  // Mask arithmetic only (the plan's honest approximation): a /22 will publish
  // four /24 lines, a /24-or-longer and every IPv6 prefix publish as one line.
  // Real bytes still come only from real generation.
  const expandsTo =
    row.family === 4 && row.masklen < 24 ? 2 ** (24 - row.masklen) : 1;
  // The line is generation's: the one rule, never a copy of it.
  const printed = printedLocation({
    countryCode: row.country_code,
    subdivisionCode: row.subdivision_code,
    city: row.city,
    postal: row.postal,
    countryRetired: row.country_retired,
    subdivisionRetired: row.subdivision_retired,
  });
  return {
    cidr: row.cidr,
    country: printed.countryCode,
    countryName: row.country_name ?? row.country_code,
    countryRetired: row.country_retired,
    region: printed.region,
    city: printed.city,
    cityName: row.city ?? "",
    postal: printed.postal,
    expandsTo,
    childWithin: row.child_within,
    parentAbove: row.parent_above,
  };
}

export class PostgresStripPrefix {
  constructor(private readonly identity: PostgresIdentityStore) {}

  get(token: string, asnId: string, index: number): Promise<StripPrefixView> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const result = await tx.query<StripPrefixRow>(stripPrefixSql, [
        actor.user.id,
        asnId,
        index,
      ]);
      const row = result.rows[0];
      // No row covers every miss — foreign or unknown asnId, a soft-deleted
      // record, and an index past the end of the strip — so all of them
      // answer the same 404 body.
      if (!row) throw new CatalogFailure("not_found");
      return stripPrefixViewOf(row);
    });
  }
}
