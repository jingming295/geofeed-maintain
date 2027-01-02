import { createHash } from "node:crypto";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import type {
  ImportChange,
  ImportLocation,
  ImportPreview,
  ImportRow,
  ImportSource,
} from "../../modules/catalog/domain/geofeed-import";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import { printedLocation } from "../../modules/publication/domain/feed";

// The same joins resolve the preview and the write. The generated keys and
// PostgreSQL's lower() are the ones the two unique indexes use. A city that
// needs creating must never match a zipcode of *no* city. LATERAL with
// LIMIT 1 keeps each lookup on its unique key: just after a large insert,
// stale row estimates can otherwise lead to comparing every pair of rows.
const input = `jsonb_to_recordset($2::jsonb)
  AS i(line int, cidr cidr, country text, subdivision text, city text, zipcode text)`;
const withCity = `${input}
  LEFT JOIN LATERAL (
    SELECT id, name FROM cities
     WHERE user_id = $1 AND country_code = i.country
       AND subdivision_key = coalesce(i.subdivision, '') AND lower(name) = lower(i.city)
     LIMIT 1
  ) c ON true`;
const withEntries = `${withCity}
  LEFT JOIN LATERAL (
    SELECT id, code FROM zipcodes
     WHERE user_id = $1 AND country_code = i.country
       AND subdivision_key = coalesce(i.subdivision, '')
       AND (i.city IS NULL OR c.id IS NOT NULL)
       AND city_key = coalesce(c.id, '00000000-0000-0000-0000-000000000000'::uuid)
       AND lower(code) = lower(i.zipcode)
     LIMIT 1
  ) z ON true`;

type Match = {
  line: number;
  network: string | null;
  emits_network: boolean | null;
  country_known: boolean;
  country_retired: boolean;
  subdivision_known: boolean;
  subdivision_retired: boolean;
  old_country_retired: boolean;
  old_subdivision_retired: boolean;
  country: string | null;
  subdivision: string | null;
  city: string | null;
  zipcode: string | null;
  existing_city: string | null;
  existing_zipcode: string | null;
  folded_city: string | null;
  folded_zipcode: string | null;
};

// Each new dictionary key has one spelling in the preview, even if two
// networks name it in different cases. Only selected rows ever create keys.
function spelling(names: Map<string, string>, key: unknown[], value: string) {
  const id = JSON.stringify(key);
  const first = names.get(id) ?? value;
  names.set(id, first);
  return first;
}

// The caller holds the owner's user row and the ASN (FOR UPDATE on confirmation).
// The input never comes from the visible page, its cursor or its search term.
export async function previewImport(
  tx: IdentityTransaction,
  owner: string,
  asnId: string,
  revision: number,
  { text, parsed, originals }: ImportSource,
): Promise<ImportPreview> {
  const candidates = parsed.filter(
    (row) => !("issue" in row) || row.issue === "format",
  );
  const result = await tx.query<Match>(
    `SELECT i.line, p.canonical_cidr::text AS network,
            p.route_active AND (family(p.canonical_cidr) = 6 OR masklen(p.canonical_cidr) >= 24) AS emits_network,
            co.code IS NOT NULL AS country_known, co.retired_at IS NOT NULL AS country_retired,
            sd.code IS NOT NULL AS subdivision_known, sd.retired_at IS NOT NULL AS subdivision_retired,
            old_co.retired_at IS NOT NULL AS old_country_retired,
            old_sd.retired_at IS NOT NULL AS old_subdivision_retired,
            p.country_code AS country, p.subdivision_code AS subdivision,
            old_c.name AS city, old_z.code AS zipcode,
            c.name AS existing_city, z.code AS existing_zipcode,
            lower(i.city) AS folded_city, lower(i.zipcode) AS folded_zipcode
       FROM ${withEntries}
       LEFT JOIN countries co ON co.code = i.country
       LEFT JOIN subdivisions sd ON sd.country_code = i.country AND sd.code = i.subdivision
       LEFT JOIN prefixes p ON p.user_id = $1 AND p.user_asn_id = $3 AND p.canonical_cidr = i.cidr
       LEFT JOIN countries old_co ON old_co.code = p.country_code
       LEFT JOIN subdivisions old_sd ON old_sd.country_code = p.country_code AND old_sd.code = p.subdivision_code
       LEFT JOIN cities old_c ON old_c.user_id = $1 AND old_c.id = p.city_id
       LEFT JOIN zipcodes old_z ON old_z.user_id = $1 AND old_z.id = p.zipcode_id`,
    // Ignored fields are for display only. Even a NUL there must not reach
    // PostgreSQL's jsonb parser and spoil another row's preview.
    [
      owner,
      JSON.stringify(candidates, [
        "line",
        "cidr",
        "country",
        "subdivision",
        "city",
        "zipcode",
      ]),
      asnId,
    ],
  );
  const matches = new Map(result.rows.map((m) => [m.line, m]));
  const names = new Map<string, string>();
  const rows = parsed.map((row): ImportRow => {
    const { line, cidr } = row;
    const source =
      row.ignored === undefined
        ? { line, cidr }
        : { line, cidr, ignored: row.ignored };
    const m = matches.get(line);
    // Compare the exact published projection before interpreting comments or
    // quotes, or clearing values lost through cleaning and retired codes.
    // Inactive prefixes and IPv4 networks split into /24s cannot have
    // produced this line, so an explicit edit on them still applies.
    if (m?.country && m.emits_network) {
      const printed = printedLocation({
        countryCode: m.country,
        subdivisionCode: m.subdivision,
        city: m.city,
        postal: m.zipcode,
        countryRetired: m.old_country_retired,
        subdivisionRetired: m.old_subdivision_retired,
      });
      if (
        originals.get(line) ===
        [
          m.network,
          printed.countryCode,
          printed.region,
          printed.city,
          printed.postal,
        ].join(",")
      )
        return { ...source, issue: "unchanged" };
    }
    if ("issue" in row) return row;
    const { country, subdivision } = row;
    if (!m) throw new Error("Missing geofeed input row");
    if (!m.country_known) return { ...source, issue: "country" };
    if (subdivision && !m.subdivision_known)
      return { ...source, issue: "subdivision" };
    if (!m.network) return { ...source, issue: "unmatched" };

    // As in resolveLocation: a prefix may keep a retired code. A new city
    // or zipcode has no stored code to keep, even on that same prefix.
    const createsEntry =
      (row.city && !m.existing_city) || (row.zipcode && !m.existing_zipcode);
    if (
      (m.country_retired && (country !== m.country || createsEntry)) ||
      (m.subdivision_retired &&
        (country !== m.country ||
          subdivision !== m.subdivision ||
          createsEntry))
    )
      return { ...source, issue: "retired" };

    const key = [country, subdivision, m.folded_city];
    const city =
      m.existing_city ?? (row.city && spelling(names, key, row.city));
    const zipcode =
      m.existing_zipcode ??
      (row.zipcode && spelling(names, [...key, m.folded_zipcode], row.zipcode));
    if (
      country === m.country &&
      subdivision === m.subdivision &&
      city === m.city &&
      zipcode === m.zipcode
    )
      return { ...source, issue: "unchanged" };
    const current: ImportLocation | null = m.country
      ? {
          country: m.country,
          subdivision: m.subdivision,
          city: m.city,
          zipcode: m.zipcode,
          ...(m.old_country_retired && { countryRetired: true }),
          ...(m.old_subdivision_retired && { subdivisionRetired: true }),
        }
      : null;
    return {
      ...source,
      current,
      next: {
        country,
        subdivision,
        city,
        zipcode,
        ...(m.country_retired && { countryRetired: true }),
        ...(m.subdivision_retired && { subdivisionRetired: true }),
      },
    };
  });
  // A comparison token, not a credential. Recomputing it catches a changed
  // record, input or dictionary without retaining the original file anywhere.
  const previewId = createHash("sha256")
    .update(JSON.stringify([asnId, revision, text, rows]))
    .digest("hex");
  return { previewId, rows };
}

export async function saveImport(
  tx: IdentityTransaction,
  owner: string,
  asnId: string,
  preview: ImportPreview,
  lines: number[],
): Promise<void> {
  const selected = new Set(lines);
  const changes = preview.rows.filter(
    (row): row is ImportChange => selected.has(row.line) && "next" in row,
  );
  if (changes.length !== selected.size)
    throw new CatalogFailure("invalid_request");
  const data = JSON.stringify(
    changes.map(({ line, cidr, next }) => ({ line, cidr, ...next })),
  );
  // Create parents first, then resolve their actual IDs in the next statement.
  // The user lock serializes this with dictionary edits on every other ASN.
  await tx.query(
    `INSERT INTO cities (user_id, country_code, subdivision_code, name)
     SELECT DISTINCT $1::uuid, i.country, i.subdivision, i.city FROM ${withCity}
      WHERE i.city IS NOT NULL AND c.id IS NULL`,
    [owner, data],
  );
  await tx.query(
    `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
     SELECT DISTINCT $1::uuid, i.country, i.subdivision, c.id, i.zipcode FROM ${withEntries}
      WHERE i.zipcode IS NOT NULL AND z.id IS NULL AND (i.city IS NULL OR c.id IS NOT NULL)`,
    [owner, data],
  );
  const saved = await tx.query(
    `UPDATE prefixes p SET country_code = i.country, subdivision_code = i.subdivision,
            city_id = c.id, zipcode_id = z.id, updated_at = clock_timestamp()
       FROM ${withEntries}
      WHERE p.user_id = $1 AND p.user_asn_id = $3 AND p.canonical_cidr = i.cidr
        AND (i.city IS NULL OR c.id IS NOT NULL) AND (i.zipcode IS NULL OR z.id IS NOT NULL)`,
    [owner, data, asnId],
  );
  if (saved.rowCount !== changes.length) throw new CatalogFailure("conflict");
}
