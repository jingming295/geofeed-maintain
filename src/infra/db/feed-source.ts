import type { Pool } from "pg";
import { printedLocation } from "../../modules/publication/domain/feed";
import type {
  FeedSource,
  FeedSourceRecord,
  FeedSourceRow,
} from "../../modules/publication/ports/generator";

// Only live prefixes with a country can produce a line, so the filter is in SQL:
// a route that is gone must not reappear in a publication, and an unannotated
// prefix has no location to print. City and postal are the owner's own
// dictionary rows, joined on the same owner as the prefix.
//
// The statement reads what is stored: the codes, the names, and whether an ISO
// 3166 sync retired the country or region or the subdivision (epic 10). What a
// line prints from them is `printedLocation`'s, the one rule the inspector
// card's line prints through too: a retired country or region prints all four
// location columns empty, and a retired subdivision an empty region. The prefix
// keeps its codes, so a restore prints them again.
const prefixRows = `
  SELECT p.canonical_cidr::text AS cidr,
         p.country_code,
         p.subdivision_code,
         co.retired_at IS NOT NULL AS country_retired,
         sd.retired_at IS NOT NULL AS subdivision_retired,
         c.name AS city,
         z.code AS postal
    FROM prefixes p
    JOIN countries co ON co.code = p.country_code
    LEFT JOIN subdivisions sd
           ON sd.country_code = p.country_code AND sd.code = p.subdivision_code
    LEFT JOIN cities c ON c.user_id = p.user_id AND c.id = p.city_id
    LEFT JOIN zipcodes z ON z.user_id = p.user_id AND z.id = p.zipcode_id
   WHERE p.user_asn_id = $1
     AND p.route_active
     AND p.country_code IS NOT NULL
   ORDER BY p.canonical_cidr, p.id`;

type PrefixRow = {
  cidr: string;
  country_code: string;
  subdivision_code: string | null;
  country_retired: boolean;
  subdivision_retired: boolean;
  city: string | null;
  postal: string | null;
};

/**
 * Session-free source for the generation worker: the job row already names the
 * record, so no token is involved. It reads nothing outside that record — the
 * prefix query is keyed by `user_asn_id` alone.
 */
export class PostgresFeedSource implements FeedSource {
  constructor(private readonly pool: Pool) {}

  async load(userAsnId: string): Promise<FeedSourceRecord> {
    const asn = await this.pool.query<{ as_number: string }>(
      `SELECT as_number::text AS as_number FROM user_asns
        WHERE id = $1 AND deleted_at IS NULL`,
      [userAsnId],
    );
    const number = asn.rows[0]?.as_number;
    // The job's foreign key guarantees the record existed; a soft-deleted record
    // must not keep producing versions, so this is treated like a missing one.
    if (!number)
      throw Object.assign(new Error("The ASN record no longer exists."), {
        code: "record_not_found" as const,
      });
    const result = await this.pool.query<PrefixRow>(prefixRows, [userAsnId]);
    const rows: FeedSourceRow[] = result.rows.map((row) => ({
      cidr: row.cidr,
      ...printedLocation({
        countryCode: row.country_code,
        subdivisionCode: row.subdivision_code,
        city: row.city,
        postal: row.postal,
        countryRetired: row.country_retired,
        subdivisionRetired: row.subdivision_retired,
      }),
    }));
    return { asNumber: number, rows };
  }
}
