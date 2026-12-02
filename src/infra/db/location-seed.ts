import type { PoolClient } from "pg";
import locations from "../../../seed/locations.json";

// `seed/locations.json` is the geonames snapshot the legacy SQLite seeder still
// reads: country `id` is the geonames id, `alpha2` is the ISO-3166-1 code, and a
// subdivision `code` is the admin1 code (`CA`, `07`, ...), which is why the
// catalog stores subdivision codes verbatim instead of imposing ISO-3166-2.
const seedBatch = 500;

export type LocationSeedCounts = { countries: number; subdivisions: number };

type Client = Pick<PoolClient, "query">;

/** One public dictionary country, as `countries` stores it. */
export type CountryRow = { code: string; name: string };

/** One public dictionary subdivision: `code` is the part after `XX-`. */
export type SubdivisionRow = {
  countryCode: string;
  code: string;
  name: string;
};

/**
 * Inserts countries in batches of one `unnest` statement each. `ON CONFLICT DO
 * NOTHING` leaves an existing row untouched, so the answer is how many rows were
 * actually inserted. The caller owns the transaction.
 */
export async function insertCountries(
  client: Client,
  rows: readonly CountryRow[],
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += seedBatch) {
    const batch = rows.slice(i, i + seedBatch);
    const result = await client.query(
      `INSERT INTO countries (code, name)
       SELECT * FROM unnest($1::text[], $2::text[])
       ON CONFLICT (code) DO NOTHING`,
      [batch.map((row) => row.code), batch.map((row) => row.name)],
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

/** The subdivision twin of `insertCountries`, with the same conflict rule. */
export async function insertSubdivisions(
  client: Client,
  rows: readonly SubdivisionRow[],
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += seedBatch) {
    const batch = rows.slice(i, i + seedBatch);
    const result = await client.query(
      `INSERT INTO subdivisions (country_code, code, name)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
       ON CONFLICT (country_code, code) DO NOTHING`,
      [
        batch.map((row) => row.countryCode),
        batch.map((row) => row.code),
        batch.map((row) => row.name),
      ],
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

/**
 * Inserts the public country and subdivision dictionaries idempotently:
 * `ON CONFLICT DO NOTHING` leaves existing rows untouched, so running the seed
 * twice inserts nothing the second time. The caller owns the transaction.
 */
export async function seedLocations(
  client: Client,
): Promise<LocationSeedCounts> {
  const alpha2 = new Map(
    locations.countries.map((country) => [country.id, country.alpha2]),
  );
  const countries = locations.countries.map((country) => ({
    code: country.alpha2,
    name: country.name,
  }));
  const subdivisions = locations.subdivisions.map((subdivision) => {
    const countryCode = alpha2.get(subdivision.countryId);
    // A missing country would otherwise be inserted as NULL and fail on a
    // constraint the operator cannot act on; the seed file is corrupt instead.
    if (!countryCode)
      throw new Error("Location seed file references an unknown country id.");
    return { countryCode, code: subdivision.code, name: subdivision.name };
  });
  return {
    countries: await insertCountries(client, countries),
    subdivisions: await insertSubdivisions(client, subdivisions),
  };
}
