import type { Pool } from "pg";
import type { PostgresIdentityStore } from "./identity-store";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  CatalogFailure,
  type LocationDuplicateCode,
} from "../../modules/catalog/domain/user-asn";
import {
  duplicateCityCopy,
  duplicateZipcodeCopy,
  locationInUseMessage,
  locationRetiredMessage,
  retiredMoveRestoredMessage,
} from "../../modules/catalog/messages";
import {
  parseCityInput,
  parseDeleteLocationInput,
  parseZipcodeInput,
  type CityRecord,
  type CountryRecord,
  type RetiredSubdivisionMove,
  type SubdivisionRecord,
  type ZipcodeListFilter,
  type ZipcodeRecord,
} from "../../modules/catalog/domain/location";

// Everything a location needs resolved, whether it is written to a city, a
// zipcode or a prefix. The public dictionary entries are `null` when absent.
export type LocationShape = {
  countryCode: string | null;
  subdivisionCode: string | null;
  cityId: string | null;
  zipcodeId: string | null;
};

/** The public codes a row already holds, read under the row's own lock. */
export type StoredCodes = Pick<
  LocationShape,
  "countryCode" | "subdivisionCode"
>;

/**
 * Validates one complete location inside the caller's authorized transaction:
 * the country and subdivision must exist in the public dictionary and belong
 * together, a city must be the dictionary owner's and match both, and a zipcode
 * must be the dictionary owner's and match the country, subdivision and city.
 * This is the single place where "the hierarchy matches" is decided, so the
 * dictionary writes and the prefix annotation cannot drift apart.
 *
 * `dictionaryOwnerUserId` is whose private cities and zipcodes the entries must
 * belong to. It is the actor on the owner-facing surfaces and the **target** on
 * the administrator's annotation: an administrator composes the target's
 * dictionary, never their own, so passing the administrator's id here would be
 * the bug this name exists to prevent.
 *
 * A code an ISO 3166 sync retired (epic 10, story 3) is accepted only where it
 * is already stored. `stored` is the prefix's current country or region and
 * subdivision, so a save that keeps them, say while changing the city, still
 * passes; choosing one anew is a 400 with its own sentence. New cities and
 * zipcodes have nothing stored and pass `null`. The dictionary rows are read
 * without a row lock. A prefix write already holds the dictionary lock
 * (`dictionary-lock.ts`), so an apply has either committed, and its codes read
 * as it left them, or waits for this write and then bumps its record. A new
 * city or zipcode takes no lock, as neither changes a feed line: one saved in
 * the instant an apply retires its code is marked like any other.
 *
 * All checks run in-app before any write: the composite foreign keys would also
 * reject a mismatch, but a raw 23503 would surface as a sanitized 503 instead of
 * the specified 400. Unknown and foreign entries both answer `not_found`, never
 * 403, so the caller cannot probe another account.
 */
export async function resolveLocation(
  tx: IdentityTransaction,
  dictionaryOwnerUserId: string,
  input: LocationShape,
  stored: StoredCodes | null,
): Promise<void> {
  if (!input.countryCode) {
    // The parser already rejects a field without a country; keeping the guard
    // here means no adapter can write a location the CHECK would refuse.
    if (input.subdivisionCode || input.cityId || input.zipcodeId)
      throw new CatalogFailure("invalid_request");
    return;
  }
  const keepsCountry = stored?.countryCode === input.countryCode;
  await requireCountry(tx, input.countryCode, keepsCountry);
  if (input.subdivisionCode)
    await requireSubdivision(
      tx,
      input.countryCode,
      input.subdivisionCode,
      keepsCountry && stored?.subdivisionCode === input.subdivisionCode,
    );
  if (input.cityId) await requireOwnCity(tx, dictionaryOwnerUserId, input);
  if (input.zipcodeId)
    await requireOwnZipcode(tx, dictionaryOwnerUserId, input);
}

/**
 * The dictionary side of moving a record's prefixes off a retired subdivision
 * (Replace…, A13), inside the caller's prefix write: `from` must exist and
 * still be retired, the country or region must be current, and `to` must be
 * none or a current subdivision of the same country or region. An unknown
 * `from`, or a `to` the country or region does not have, is the request's
 * 400; a `from` a sync has restored since the page listed it is a 409 with its
 * own sentence; a retired country or region, or a retired `to`, is the retired
 * refusal (`retired_code`): the move writes new cities and zipcodes in that
 * country or region and on `to`, and never with a retired code. The page does
 * not offer a retired country or region's subdivisions, so only a stale or
 * hand-written request meets the first. The caller already refused `to` equal
 * to `from`. Read without a row lock, as `resolveLocation` reads them: the
 * caller holds the dictionary lock shared.
 */
export async function resolveRetiredMove(
  tx: IdentityTransaction,
  move: RetiredSubdivisionMove,
): Promise<void> {
  const from = await tx.query<{ retired: boolean }>(
    `SELECT retired_at IS NOT NULL AS retired FROM subdivisions
     WHERE country_code = $1 AND code = $2`,
    [move.countryCode, move.from],
  );
  const row = from.rows[0];
  if (!row) throw new CatalogFailure("invalid_request");
  if (!row.retired)
    throw new CatalogFailure("conflict", false, retiredMoveRestoredMessage);
  await requireCountry(tx, move.countryCode, false);
  if (move.to !== null)
    await requireSubdivision(tx, move.countryCode, move.to, false);
}

/**
 * Whether a row's stored subdivision is one an ISO 3166 sync retired (epic 10,
 * story 3), as a select-list column. `table` names the row's own table, so the
 * same text works in a SELECT, a SELECT … FOR UPDATE and an INSERT or UPDATE …
 * RETURNING; a row without a subdivision answers false. A country's state is
 * read from the public countries list instead.
 */
export const subdivisionRetiredColumn = (
  table: "prefixes" | "cities" | "zipcodes",
): string => `EXISTS (
    SELECT 1 FROM subdivisions retired_sd
     WHERE retired_sd.country_code = ${table}.country_code
       AND retired_sd.code = ${table}.subdivision_code
       AND retired_sd.retired_at IS NOT NULL) AS subdivision_retired`;

// Country and subdivision rows are reference data: they are read through the
// pool without a session, because no user row is involved and requiring one
// would make the public dictionary unreadable. Owner-scoped rows never take
// this path.
export type LocationUsage = {
  cities: Record<string, { prefixes: number; unreachable: number }>;
  zipcodes: Record<string, { prefixes: number; unreachable: number }>;
};

export class PostgresLocations {
  constructor(
    private readonly identity: PostgresIdentityStore,
    private readonly pool: Pool,
  ) {}

  // Both public lists keep every entry, retired ones too, so a stored code can
  // always be named; `retired` lets a picker leave it out unless it is the
  // value already saved (epic 10, story 3).
  async countries(): Promise<CountryRecord[]> {
    const result = await this.pool.query<CountryRecord>(
      "SELECT code, name, retired_at IS NOT NULL AS retired FROM countries ORDER BY code",
    );
    return result.rows.map((row) => ({
      code: row.code,
      name: row.name,
      retired: row.retired,
    }));
  }

  async subdivisions(countryCode: string): Promise<SubdivisionRecord[]> {
    // The caller validates the country code; the query is parameterized anyway.
    // An unknown country has no subdivisions, so it answers with an empty list
    // instead of inventing a status the public dictionary does not need.
    const result = await this.pool.query<SubdivisionRecord>(
      `SELECT code, name, retired_at IS NOT NULL AS retired FROM subdivisions
       WHERE country_code = $1
       ORDER BY code`,
      [countryCode],
    );
    return result.rows.map((row) => ({
      code: row.code,
      name: row.name,
      retired: row.retired,
    }));
  }

  listCities(token: string): Promise<CityRecord[]> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const result = await tx.query<CityRow>(
        `SELECT ${cityColumns} FROM cities
         WHERE user_id = $1
         ORDER BY name, id`,
        [actor.user.id],
      );
      return result.rows.map(city);
    });
  }

  addCity(token: string, input: Record<string, unknown>): Promise<CityRecord> {
    // Domain validation happens before any transaction opens.
    const parsed = parseCityInput(input);
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      // A new city has nothing stored, so a retired code is refused.
      await resolveLocation(
        tx,
        actor.user.id,
        {
          countryCode: parsed.countryCode,
          subdivisionCode: parsed.subdivisionCode,
          cityId: null,
          zipcodeId: null,
        },
        null,
      );
      // The unique index decides whether the city is already there: no read
      // first, so two identical adds at once end as one 201 and one 409.
      const values = [
        actor.user.id,
        parsed.countryCode,
        parsed.subdivisionCode,
        parsed.name,
      ];
      const result = await refuseDuplicate(
        tx,
        () =>
          tx.query<CityRow>(
            `INSERT INTO cities (user_id, country_code, subdivision_code, name)
             VALUES ($1, $2, $3, $4)
             RETURNING ${cityColumns}`,
            values,
          ),
        {
          index: "cities_name_unique",
          code: "duplicate_city",
          // The index's own columns, so the row read is the one it refused on.
          stored: `SELECT name AS stored FROM cities
                    WHERE user_id = $1 AND country_code = $2
                      AND subdivision_key = coalesce($3, '')
                      AND lower(name) = lower($4)
                    LIMIT 1`,
          values,
        },
      );
      return city(result.rows[0]);
    });
  }

  listZipcodes(
    token: string,
    filter: ZipcodeListFilter,
  ): Promise<ZipcodeRecord[]> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      // A cityId filter only ever narrows the actor's own rows, so a foreign or
      // unknown id yields an empty list without an ownership oracle.
      const where = filter.cityId ? "AND city_id = $2" : "";
      const args = filter.cityId
        ? [actor.user.id, filter.cityId]
        : [actor.user.id];
      const result = await tx.query<ZipcodeRow>(
        `SELECT ${zipcodeColumns} FROM zipcodes
         WHERE user_id = $1 ${where}
         ORDER BY code, id`,
        args,
      );
      return result.rows.map(zipcode);
    });
  }

  addZipcode(
    token: string,
    input: Record<string, unknown>,
  ): Promise<ZipcodeRecord> {
    const parsed = parseZipcodeInput(input);
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      // A new zipcode has nothing stored either, even on an older city.
      await resolveLocation(
        tx,
        actor.user.id,
        {
          countryCode: parsed.countryCode,
          subdivisionCode: parsed.subdivisionCode,
          cityId: parsed.cityId,
          zipcodeId: null,
        },
        null,
      );
      const values = [
        actor.user.id,
        parsed.countryCode,
        parsed.subdivisionCode,
        parsed.cityId,
        parsed.code,
      ];
      const result = await refuseDuplicate(
        tx,
        () =>
          tx.query<ZipcodeRow>(
            `INSERT INTO zipcodes
               (user_id, country_code, subdivision_code, city_id, code)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING ${zipcodeColumns}`,
            values,
          ),
        {
          index: "zipcodes_code_unique",
          code: "duplicate_zipcode",
          stored: `SELECT code AS stored FROM zipcodes
                    WHERE user_id = $1 AND country_code = $2
                      AND subdivision_key = coalesce($3, '')
                      AND city_key = coalesce($4::uuid,
                        '00000000-0000-0000-0000-000000000000'::uuid)
                      AND lower(code) = lower($5)
                    LIMIT 1`,
          values,
        },
      );
      return zipcode(result.rows[0]);
    });
  }

  /**
   * How much still uses each of the actor's entries, so the delete dialog can say
   * so as it opens. A hint for the page: the delete counts again under its lock.
   * An entry nothing uses has no row.
   */
  usage(token: string): Promise<LocationUsage> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const counted = async (column: "city_id" | "zipcode_id") =>
        Object.fromEntries(
          (
            await tx.query<{
              id: string;
              prefixes: number;
              unreachable: number;
            }>(
              `SELECT p.${column} AS id, count(*)::int AS prefixes,
                      count(*) FILTER (WHERE a.deleted_at IS NOT NULL)::int AS unreachable
                 FROM prefixes p
                 JOIN user_asns a ON a.id = p.user_asn_id
                WHERE p.user_id = $1 AND p.${column} IS NOT NULL
                GROUP BY p.${column}`,
              [actor.user.id],
            )
          ).rows.map(({ id, ...uses }) => [id, uses]),
        );
      return {
        cities: await counted("city_id"),
        zipcodes: await counted("zipcode_id"),
      };
    });
  }

  /**
   * The owner's hard delete of a city. A city a prefix or zipcode still uses is
   * refused rather than cleared, because clearing it would silently change the
   * next publish. Published version files are never touched.
   *
   * Every writer that references the city holds `FOR SHARE` (`resolveLocation`)
   * or the foreign key's `FOR KEY SHARE` until it commits, and both conflict with
   * the `FOR UPDATE` taken here. Under READ COMMITTED the count runs after the
   * lock on a fresh snapshot, so a writer that committed first is counted, and a
   * writer that comes second finds no row and answers 404. Neither can reach the
   * foreign key error that would surface as a 503.
   */
  deleteCity(
    token: string,
    cityId: string,
    input: Record<string, unknown>,
  ): Promise<{ cityId: string }> {
    parseDeleteLocationInput(input);
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: "hard_delete_city",
    };
    return this.identity.authorizedWrite(
      token,
      { audit },
      async (tx, actor) => {
        await lockOwnEntry(tx, "cities", actor.user.id, cityId);
        const uses = (
          await tx.query<{
            prefixes: number;
            zipcodes: number;
            unreachable: number;
          }>(
            `SELECT
               (SELECT count(*)::int FROM prefixes
                 WHERE user_id = $1 AND city_id = $2) AS prefixes,
               (SELECT count(*)::int FROM zipcodes
                 WHERE user_id = $1 AND city_id = $2) AS zipcodes,
               (SELECT count(*)::int FROM prefixes p
                  JOIN user_asns a ON a.id = p.user_asn_id
                 WHERE p.user_id = $1 AND p.city_id = $2
                   AND a.deleted_at IS NOT NULL) AS unreachable`,
            [actor.user.id, cityId],
          )
        ).rows[0];
        refuseWhileUsed("city", uses);
        await removeEntry(tx, "cities", "Cities", actor.user.id, cityId);
        // The trail names the id only: the name is the owner's free text.
        audit.metadata = { cityId };
        return { cityId };
      },
    );
  }

  /** The zipcode counterpart of `deleteCity`, under the same locking rule. */
  deleteZipcode(
    token: string,
    zipcodeId: string,
    input: Record<string, unknown>,
  ): Promise<{ zipcodeId: string }> {
    parseDeleteLocationInput(input);
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: "hard_delete_zipcode",
    };
    return this.identity.authorizedWrite(
      token,
      { audit },
      async (tx, actor) => {
        await lockOwnEntry(tx, "zipcodes", actor.user.id, zipcodeId);
        const uses = (
          await tx.query<{ prefixes: number; unreachable: number }>(
            `SELECT count(*)::int AS prefixes,
                    count(*) FILTER (WHERE a.deleted_at IS NOT NULL)::int AS unreachable
               FROM prefixes p
               JOIN user_asns a ON a.id = p.user_asn_id
              WHERE p.user_id = $1 AND p.zipcode_id = $2`,
            [actor.user.id, zipcodeId],
          )
        ).rows[0];
        refuseWhileUsed("zipcode", { ...uses, zipcodes: 0 });
        await removeEntry(tx, "zipcodes", "Zipcodes", actor.user.id, zipcodeId);
        audit.metadata = { zipcodeId };
        return { zipcodeId };
      },
    );
  }
}

/**
 * An add's insert, with the one unique violation it expects turned into its
 * 409: the entry is already in the owner's list (`cities_name_unique`,
 * `zipcodes_code_unique`). Any other error, another 23505 included, is
 * rethrown as it came and stays the sanitized 503.
 *
 * The insert runs under a savepoint, so the expected violation can be rolled
 * back to it and the entry it hit read by the index's own columns: the 409
 * names that entry as stored (2026-11-22 review, item 13). The 409 still comes
 * from the violation, never from a read before the insert, so two identical
 * adds at once end as one 201 and one 409. A transaction under READ COMMITTED
 * sees the row the violation waited for; if the read misses or fails all the
 * same, the 409 goes out without the name. The caller's authorized write rolls
 * the whole transaction back either way.
 */
async function refuseDuplicate<T>(
  tx: IdentityTransaction,
  insert: () => Promise<T>,
  duplicate: {
    index: "cities_name_unique" | "zipcodes_code_unique";
    code: LocationDuplicateCode;
    stored: string;
    values: unknown[];
  },
): Promise<T> {
  await tx.query("SAVEPOINT location_add");
  let inserted: T;
  try {
    inserted = await insert();
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "23505" &&
      "constraint" in error &&
      error.constraint === duplicate.index
    ) {
      let existing: string | undefined;
      try {
        await tx.query("ROLLBACK TO SAVEPOINT location_add");
        existing = (
          await tx.query<{ stored: string }>(duplicate.stored, duplicate.values)
        ).rows[0]?.stored;
      } catch {
        // The name is a courtesy: the violation already decided the answer.
      }
      throw new CatalogFailure(
        duplicate.code,
        false,
        existing === undefined
          ? undefined
          : duplicate.code === "duplicate_city"
            ? duplicateCityCopy(existing)
            : duplicateZipcodeCopy(existing),
        undefined,
        existing,
      );
    }
    throw error;
  }
  await tx.query("RELEASE SAVEPOINT location_add");
  return inserted;
}

// The entry is resolved by (user_id = actor, id), so an unknown, foreign or
// already deleted id is one indistinguishable 404 with nothing written. The table
// names below are these literal unions, never request input.
async function lockOwnEntry(
  tx: IdentityTransaction,
  table: "cities" | "zipcodes",
  userId: string,
  id: string,
): Promise<void> {
  const result = await tx.query(
    `SELECT id FROM ${table} WHERE user_id = $1 AND id = $2 FOR UPDATE`,
    [userId, id],
  );
  if (!result.rows[0]) throw new CatalogFailure("not_found");
}

function refuseWhileUsed(
  entry: "city" | "zipcode",
  uses: { prefixes: number; zipcodes: number; unreachable: number },
): void {
  if (uses.prefixes > 0 || uses.zipcodes > 0)
    throw new CatalogFailure(
      "conflict",
      false,
      locationInUseMessage(entry, uses),
    );
}

// `legacy_id_map.target_id` has no foreign key, and a row left behind would make
// a rerun of the import reuse an id that no longer exists. Replace… removes the
// entries it moved away from with it too.
export async function removeEntry(
  tx: IdentityTransaction,
  table: "cities" | "zipcodes",
  legacyTable: "Cities" | "Zipcodes",
  userId: string,
  id: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM legacy_id_map
      WHERE legacy_table = $1 AND user_id = $2 AND target_id = $3`,
    [legacyTable, userId, id],
  );
  await tx.query(`DELETE FROM ${table} WHERE user_id = $1 AND id = $2`, [
    userId,
    id,
  ]);
}

const cityColumns = `id, name, country_code, subdivision_code,
  ${subdivisionRetiredColumn("cities")}`;

type CityRow = {
  id: string;
  name: string;
  country_code: string;
  subdivision_code: string | null;
  subdivision_retired: boolean;
};

const city = (row: CityRow): CityRecord => ({
  id: row.id,
  name: row.name,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
});

const zipcodeColumns = `id, code, country_code, subdivision_code, city_id,
  ${subdivisionRetiredColumn("zipcodes")}`;

type ZipcodeRow = {
  id: string;
  code: string;
  country_code: string;
  subdivision_code: string | null;
  subdivision_retired: boolean;
  city_id: string | null;
};

const zipcode = (row: ZipcodeRow): ZipcodeRecord => ({
  id: row.id,
  code: row.code,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
  cityId: row.city_id,
});

// The one refusal with its own sentence and its own reason: the code exists,
// but ISO 3166 no longer lists it, so only a row that already stores it may
// keep it. The page picks its copy by `retired_code`, never by the sentence.
const retired = (): CatalogFailure =>
  new CatalogFailure(
    "invalid_request",
    false,
    locationRetiredMessage,
    "retired_code",
  );

async function requireCountry(
  tx: IdentityTransaction,
  countryCode: string,
  kept: boolean,
): Promise<void> {
  const result = await tx.query<{ retired: boolean }>(
    "SELECT retired_at IS NOT NULL AS retired FROM countries WHERE code = $1",
    [countryCode],
  );
  const row = result.rows[0];
  if (!row) throw new CatalogFailure("invalid_request");
  if (row.retired && !kept) throw retired();
}

async function requireSubdivision(
  tx: IdentityTransaction,
  countryCode: string,
  subdivisionCode: string,
  kept: boolean,
): Promise<void> {
  const result = await tx.query<{ retired: boolean }>(
    `SELECT retired_at IS NOT NULL AS retired FROM subdivisions
     WHERE country_code = $1 AND code = $2`,
    [countryCode, subdivisionCode],
  );
  const row = result.rows[0];
  if (!row) throw new CatalogFailure("invalid_request");
  if (row.retired && !kept) throw retired();
}

// The city is resolved by (user_id = dictionary owner, id) inside the same
// authorized transaction, so a foreign or unknown cityId finds nothing and
// answers not_found; the owner composite FK is the second lock. FOR SHARE pins
// the row until commit. Cities currently carry no soft-delete column, so unlike
// the ASN resolver there is no deleted_at term to add.
async function requireOwnCity(
  tx: IdentityTransaction,
  dictionaryOwnerUserId: string,
  input: LocationShape,
): Promise<void> {
  const result = await tx.query(
    `SELECT id, country_code, subdivision_code FROM cities
     WHERE user_id = $1 AND id = $2
     FOR SHARE`,
    [dictionaryOwnerUserId, input.cityId],
  );
  const row = result.rows[0] as
    { country_code: string; subdivision_code: string | null } | undefined;
  if (!row) throw new CatalogFailure("not_found");
  // A city the dictionary owner owns but whose country or subdivision differs
  // from the submitted ones is a hierarchy error, not an ownership probe.
  if (
    row.country_code !== input.countryCode ||
    row.subdivision_code !== input.subdivisionCode
  )
    throw new CatalogFailure("invalid_request");
}

// The zipcode follows the same ownership rule as the city, and must additionally
// agree on the city: `prefixes_zipcode_fk` compares the generated `city_key`, so
// a city-less zipcode only fits a location without a city and vice versa. A
// mismatch is a hierarchy error (400), a missing row is not_found.
async function requireOwnZipcode(
  tx: IdentityTransaction,
  dictionaryOwnerUserId: string,
  input: LocationShape,
): Promise<void> {
  const result = await tx.query(
    `SELECT id, country_code, subdivision_code, city_id FROM zipcodes
     WHERE user_id = $1 AND id = $2
     FOR SHARE`,
    [dictionaryOwnerUserId, input.zipcodeId],
  );
  const row = result.rows[0] as
    | {
        country_code: string;
        subdivision_code: string | null;
        city_id: string | null;
      }
    | undefined;
  if (!row) throw new CatalogFailure("not_found");
  if (
    row.country_code !== input.countryCode ||
    row.subdivision_code !== input.subdivisionCode ||
    row.city_id !== input.cityId
  )
    throw new CatalogFailure("invalid_request");
}
