import type { PostgresIdentityStore } from "./identity-store";
import type {
  AuthorizationScope,
  IdentityTransaction,
} from "../../modules/identity/ports/store";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import type {
  PrefixListQuery,
  PrefixSort,
  PrefixListRecord,
  PrefixLocationRecord,
} from "../../modules/catalog/domain/prefix";
import {
  parsePrefixLocationInput,
  parseRetiredSubdivisionMove,
  type RetiredSubdivisionMove,
  type RetiredSubdivisionMoved,
} from "../../modules/catalog/domain/location";
import {
  parseGeofeed,
  parseImport,
} from "../../modules/catalog/domain/geofeed-import";
import { previewImport, saveImport } from "./geofeed-import";
import { cancelPending } from "./prefix-sync";
import { dictionaryLockShared } from "./dictionary-lock";
import {
  removeEntry,
  resolveLocation,
  resolveRetiredMove,
  subdivisionRetiredColumn,
} from "./locations";

// The ASN is always resolved by (user_id = actor, id = param, deleted_at IS
// NULL) inside the same authorized transaction, so a foreign or unknown asnId
// finds nothing and answers not_found; the owner FK is the second lock. FOR
// SHARE pins the row until commit: the identity store already serializes
// store-authorized writers on the users row, but a future ASN-delete path that
// touches only this row cannot land a soft delete between this check and the
// write in the same transaction.
const resolveOwnAsn = (tx: IdentityTransaction, actor: string, asnId: string) =>
  tx.query<{ id: string; revision: number }>(
    `SELECT id, revision FROM user_asns
     WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
     FOR SHARE`,
    [actor, asnId],
  );

// Write paths also advance the record's `revision`, so they take the record row
// for update first: upgrading a share lock later would let two annotations on the
// same record deadlock on the upgrade. The lock order is users → dictionary
// lock (shared, `dictionary-lock.ts`) → record → prefix.
const lockOwnAsn = (tx: IdentityTransaction, actor: string, asnId: string) =>
  tx.query<{ id: string; revision: number }>(
    `SELECT id, revision FROM user_asns
     WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
     FOR UPDATE`,
    [actor, asnId],
  );

// The revision is the record's feed-input version: a generation that was enqueued
// before this write compares it when it finishes and publishes nothing (AD-7).
// Writing a location without moving it would make that check unreachable.
const bumpRevision = (tx: IdentityTransaction, asnId: string) =>
  tx.query(
    "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
    [asnId],
  );

// The stored location, and whether its subdivision is one an ISO 3166 sync
// retired (epic 10, story 3), so the list and the write mark it alike.
const locationColumns = `country_code, subdivision_code, city_id, zipcode_id,
  ${subdivisionRetiredColumn("prefixes")}`;

type PrefixRow = {
  id: string;
  cidr: string;
  country_code: string | null;
  subdivision_code: string | null;
  subdivision_retired: boolean;
  city_id: string | null;
  zipcode_id: string | null;
};

// The list also carries the route state the refresh writes; the location write
// does not select those columns and must not start returning them.
type ListedPrefixRow = PrefixRow & {
  route_active: boolean;
  last_seen_at: Date | null;
};

const withLocation = (row: PrefixRow): PrefixLocationRecord => ({
  id: row.id,
  cidr: row.cidr,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
  cityId: row.city_id,
  zipcodeId: row.zipcode_id,
});

const withRouteState = (row: ListedPrefixRow): PrefixListRecord => ({
  ...withLocation(row),
  routeActive: row.route_active,
  lastSeenAt: row.last_seen_at,
});

// The location key of a row: located or not, the country or region's name in
// ICU root collation (letters, not bytes: the database is C.UTF-8, and "Åland
// Islands" belongs near the A's, lower case beside upper case), then its code,
// so two countries of the same name stay apart. A retired country or region
// keeps its name and sorts by it.
const locationKey = `(prefixes.country_code IS NOT NULL,
    COALESCE(c.name, '') COLLATE "und-x-icu",
    COALESCE(prefixes.country_code, ''))`;
// The same key for the cursor's row, from the code it carries (`$5`, empty when
// unlocated). The name is read now, so a rename between two pages moves rows
// the way a registry insert does, never twice.
const cursorLocationKey = `($5::text <> '',
    COALESCE((SELECT name FROM countries WHERE code = $5::text), '') COLLATE "und-x-icu",
    $5::text)`;
const networkAfter =
  "(prefixes.canonical_cidr, prefixes.id) > ($3::cidr, $4::uuid)";

/**
 * ORDER BY and keyset for one sort. Network order is the `(canonical_cidr, id)`
 * keyset as it always was, or its mirror. Location order mixes directions —
 * the countries may turn round, the networks inside one never do — so one row
 * comparison cannot carry it: the key is split into the location part and the
 * network part. The cursor binds `$3` cidr, `$4` id and, in location order,
 * `$5` the country or region code.
 */
function listOrder(sort: PrefixSort): {
  location: boolean;
  orderBy: string;
  keyset: string;
} {
  if (sort === "network")
    return {
      location: false,
      orderBy: "prefixes.canonical_cidr, prefixes.id",
      keyset: `(prefixes.canonical_cidr > $3::cidr
               OR (prefixes.canonical_cidr = $3::cidr AND prefixes.id > $4))`,
    };
  if (sort === "-network")
    return {
      location: false,
      orderBy: "prefixes.canonical_cidr DESC, prefixes.id DESC",
      keyset: "(prefixes.canonical_cidr, prefixes.id) < ($3::cidr, $4::uuid)",
    };
  const desc = sort === "-location" ? " DESC" : "";
  return {
    location: true,
    orderBy: `prefixes.country_code IS NOT NULL${desc},
           COALESCE(c.name, '') COLLATE "und-x-icu"${desc},
           COALESCE(prefixes.country_code, '')${desc},
           prefixes.canonical_cidr, prefixes.id`,
    keyset: `(${locationKey} ${desc ? "<" : ">"} ${cursorLocationKey}
               OR (${locationKey} = ${cursorLocationKey} AND ${networkAfter}))`,
  };
}

// Catalog adapter for prefixes under a user-owned ASN record. Ownership is
// never accepted as input: every operation runs inside the identity store's
// authorized transaction, which derives the actor from the opaque token and
// revalidates before commit.
export class PostgresPrefixes {
  constructor(private readonly identity: PostgresIdentityStore) {}

  list(
    token: string,
    asnId: string,
    query: PrefixListQuery,
  ): Promise<{ prefixes: PrefixListRecord[]; nextAfter: string | null }> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const asn = await resolveOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new CatalogFailure("not_found");
      const args: (string | number)[] = [actor.user.id, asnId];
      const order = listOrder(query.sort);
      let keyset = "";
      if (query.after) {
        args.push(query.after.cidr, query.after.id);
        if (order.location) args.push(query.after.countryCode ?? "");
        keyset = `AND ${order.keyset}`;
      }
      let search = "";
      if (query.q) {
        // Search text is data, never a pattern: its wildcards match themselves.
        args.push(`%${query.q.replace(/[\\%_]/g, "\\$&")}%`);
        search = `AND prefixes.canonical_cidr::text ILIKE $${args.length} ESCAPE '\\'`;
      }
      args.push(query.limit + 1);
      // The countries join exists only for location order; network order reads
      // exactly the statement it always did.
      const result = await tx.query<ListedPrefixRow>(
        `SELECT prefixes.id, prefixes.canonical_cidr::text AS cidr,
                ${locationColumns}, route_active, last_seen_at
         FROM prefixes${order.location ? " LEFT JOIN countries c ON c.code = prefixes.country_code" : ""}
         WHERE prefixes.user_id = $1 AND prefixes.user_asn_id = $2
           ${keyset} ${search}
         ORDER BY ${order.orderBy}
         LIMIT $${args.length}`,
        args,
      );
      // The limit+1 probe decides whether another page exists without a count.
      const page = result.rows.slice(0, query.limit).map(withRouteState);
      const last = page[page.length - 1];
      return {
        prefixes: page,
        nextAfter:
          result.rows.length > query.limit && last
            ? order.location
              ? `${last.countryCode ?? ""},${last.cidr},${last.id}`
              : `${last.cidr},${last.id}`
            : null,
      };
    });
  }

  importGeofeed(token: string, asnId: string, body: Record<string, unknown>) {
    const { text, selection } = parseImport(body);
    // The byte and data-line limits do not depend on the user, the dictionary
    // or the record. Parse once before taking any of their locks.
    const originals = new Map<number, string>();
    const source = { text, originals, parsed: parseGeofeed(text, originals) };
    if (!selection) {
      return this.identity.authorizedRead(token, {}, async (tx, actor) => {
        const owner = actor.user.id;
        const record = (await resolveOwnAsn(tx, owner, asnId)).rows[0];
        if (!record) throw new CatalogFailure("not_found");
        return previewImport(tx, owner, asnId, record.revision, source);
      });
    }
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      const owner = actor.user.id;
      await tx.query(dictionaryLockShared);
      const record = (await lockOwnAsn(tx, owner, asnId)).rows[0];
      if (!record) throw new CatalogFailure("not_found");
      const preview = await previewImport(
        tx,
        owner,
        asnId,
        record.revision,
        source,
      );
      if (selection.previewId !== preview.previewId)
        throw new CatalogFailure("conflict");
      await saveImport(tx, owner, asnId, preview, selection.lines);
      await bumpRevision(tx, asnId);
      // This revision can never confirm the previous snapshot, even after
      // a reload. Retire the prompt without changing any route state.
      await cancelPending(tx, asnId);
      return { imported: selection.lines.length };
    });
  }

  // Whole-location replacement for one owned prefix. The four columns are
  // written in a single statement: `subdivision_key` and `city_key` are
  // generated, so the composite FKs see the new values, and cidr, route state,
  // last-seen and the ASN record are never touched. `updated_at` advances with
  // the write, so a later publish can select the rows whose location changed.
  setLocation(
    token: string,
    asnId: string,
    prefixId: string,
    input: Record<string, unknown>,
  ): Promise<PrefixLocationRecord> {
    // Parsing lives here, before any transaction opens, so every caller gets the
    // same shape/normalization guarantees as the sibling adapters.
    const location = parsePrefixLocationInput(input);
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      // Shared with every other prefix write, exclusive to a dictionary apply:
      // an apply in flight finishes first, so the codes are read as it left
      // them, and one that starts now waits for this save and bumps its record.
      await tx.query(dictionaryLockShared);
      const asn = await lockOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new CatalogFailure("not_found");
      // The prefix is resolved by (user_id = actor, user_asn_id = asnId, id) and
      // pinned FOR UPDATE, so a foreign or unknown pair answers exactly like a
      // foreign ASN and no concurrent annotation interleaves with this one. Its
      // stored codes come with it: a retired code may stay only where it is.
      const target = await tx.query<{
        country_code: string | null;
        subdivision_code: string | null;
      }>(
        `SELECT country_code, subdivision_code FROM prefixes
         WHERE user_id = $1 AND user_asn_id = $2 AND id = $3
         FOR UPDATE`,
        [actor.user.id, asnId, prefixId],
      );
      const stored = target.rows[0];
      if (!stored) throw new CatalogFailure("not_found");
      // Resolving the dictionary entries after the target keeps an unknown or
      // foreign prefix a 404 even when the submitted location is also foreign.
      await resolveLocation(tx, actor.user.id, location, {
        countryCode: stored.country_code,
        subdivisionCode: stored.subdivision_code,
      });
      const result = await tx.query<PrefixRow>(
        `UPDATE prefixes
         SET country_code = $4, subdivision_code = $5, city_id = $6,
             zipcode_id = $7, updated_at = clock_timestamp()
         WHERE user_id = $1 AND user_asn_id = $2 AND id = $3
         RETURNING id, canonical_cidr::text AS cidr, ${locationColumns}`,
        [
          actor.user.id,
          asnId,
          prefixId,
          location.countryCode,
          location.subdivisionCode,
          location.cityId,
          location.zipcodeId,
        ],
      );
      // The row was locked above, so it cannot vanish; the guard keeps an
      // unexpected empty result a 404 instead of a TypeError-driven 503.
      const updated = result.rows[0];
      if (!updated) throw new CatalogFailure("not_found");
      // The location is part of the feed, so the record's revision moves even
      // when the submitted values repeat the stored ones: an in-flight generation
      // must not publish bytes built from annotations that have changed since.
      await bumpRevision(tx, asnId);
      return withLocation(updated);
    });
  }

  /**
   * Replace… on the record page (review finding A13): every prefix of one owned
   * record on a retired subdivision moves to a current subdivision of the same
   * country or region, or to none, routed or not, in one write, and the owner's
   * cities and zipcodes those prefixes use move with them (owner's decisions,
   * 2026-12-09 and 2026-12-10). How is `moveOffRetiredSubdivision`'s.
   *
   * The lock order is a location save's: users, then the dictionary lock
   * shared, then the record `FOR UPDATE` (owned and live, else 404 before the
   * body's codes are judged), then the owner's other live records the move
   * reaches, by id, then every moving prefix (this record's on the code and
   * theirs) by id in one statement, then the cities and zipcodes. Every
   * refusal comes before the first write, so it writes nothing, and any later
   * failure rolls the prefixes, the cities, the zipcodes and every record's
   * counters back together. An entry the move deleted is audited
   * (`replace_delete_locations`, ids only), as the hard deletes are.
   */
  replaceRetiredSubdivision(
    token: string,
    asnId: string,
    input: Record<string, unknown>,
  ): Promise<RetiredSubdivisionMoved> {
    const move = parseRetiredSubdivisionMove(input);
    // `authorizedWrite` reads the audit off the scope after the callback, so
    // the callback names it only once an entry was deleted.
    const scope: AuthorizationScope = {};
    return this.identity.authorizedWrite(token, scope, async (tx, actor) => {
      await tx.query(dictionaryLockShared);
      const asn = await lockOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new CatalogFailure("not_found");
      await resolveRetiredMove(tx, move);
      const { result, deleted } = await moveOffRetiredSubdivision(
        tx,
        actor.user.id,
        asnId,
        move,
      );
      if (deleted.cityIds.length > 0 || deleted.zipcodeIds.length > 0)
        scope.audit = {
          action: "replace_delete_locations",
          metadata: { asnId, ...deleted },
        };
      return result;
    });
  }
}

type MovingPrefix = {
  id: string;
  user_asn_id: string;
  city_id: string | null;
  zipcode_id: string | null;
};

const nilId = "00000000-0000-0000-0000-000000000000";

// The ids among `values`, each once, in id order: the order rows are locked in.
const distinctIds = (values: (string | null)[]): string[] =>
  [...new Set(values.filter((id): id is string => id !== null))].sort();

const byName = (values: string[]): string[] =>
  [...values].sort((a, b) => a.localeCompare(b, "en"));

/**
 * The move itself, inside Replace…'s transaction once the record is locked and
 * the codes judged.
 *
 * The composite keys tie a prefix's subdivision to its city's and zipcode's,
 * and a zipcode's to its city's, and they are checked at once, so a used city
 * cannot change its subdivision in place. A move therefore re-points: each
 * city goes to the owner's same-named city already in the target (a merge,
 * matched on `cities_name_unique`'s own key) or to a new one keeping its
 * stored spelling, each zipcode likewise under its city's new row
 * (`zipcodes_code_unique`), and every prefix that uses one follows it. Those
 * are this record's prefixes on the code and the owner's prefixes in other
 * live records on the same cities or zipcodes, since a prefix's subdivision
 * must stay its city's. A moving city takes every zipcode of the owner
 * registered under it that no prefix uses, so it moves whole and Locations does
 * not list it twice; a zipcode under it that only a soft-deleted record's
 * prefix uses stays with that prefix, under the old city, and is neither copied
 * nor counted (owner's decision, 2026-12-10). An old entry no prefix (nor, for
 * a city, zipcode) uses any more is deleted; one a soft-deleted record's prefix
 * still holds stays with that prefix. Only the owner's rows are read or
 * written, and the users row the authorized write holds serializes every
 * writer of them, so a lookup before an insert cannot race another.
 *
 * Steps, in lock order: this record's prefixes on the code, read without a
 * row lock (none: nothing is written); the other live records they reach,
 * locked by id; every moving prefix, this record's and theirs, locked by id in
 * one statement, so records always come before prefixes (none of this
 * record's any more: nothing is written either); the old cities and zipcodes;
 * the target rows, found or made; one update of every moving prefix, which
 * must reach every one of them; the deletes; one bump per touched record. The
 * two checks are the users row's promise made explicit: should either fail,
 * the move writes nothing, or rolls back as a 503.
 */
async function moveOffRetiredSubdivision(
  tx: IdentityTransaction,
  owner: string,
  asnId: string,
  move: RetiredSubdivisionMove,
): Promise<{
  result: RetiredSubdivisionMoved;
  deleted: { cityIds: string[]; zipcodeIds: string[] };
}> {
  // Nothing of this record on the code: nothing moves and nothing is bumped.
  const nothing = {
    result: {
      moved: 0,
      kept: 0,
      cities: 0,
      zipcodes: 0,
      elsewhere: 0,
      elsewhereRecords: 0,
      merged: [],
    },
    deleted: { cityIds: [], zipcodeIds: [] },
  };
  // Read without a row lock: the users row already serializes the owner's
  // writers, and the rows are locked below, after the records.
  const onCodeRead = (
    await tx.query<Pick<MovingPrefix, "city_id" | "zipcode_id">>(
      `SELECT city_id, zipcode_id FROM prefixes
       WHERE user_id = $1 AND user_asn_id = $2
         AND country_code = $3 AND subdivision_code = $4`,
      [owner, asnId, move.countryCode, move.from],
    )
  ).rows;
  if (onCodeRead.length === 0) return nothing;
  // The keys put every one of these entries, and every prefix that uses one,
  // on this country or region and the retired code.
  const cityIds = distinctIds(onCodeRead.map((row) => row.city_id));
  const usedZipcodeIds = distinctIds(onCodeRead.map((row) => row.zipcode_id));
  let records: string[] = [];
  if (cityIds.length > 0 || usedZipcodeIds.length > 0)
    records = (
      await tx.query<{ id: string }>(
        `SELECT id FROM user_asns
         WHERE user_id = $1 AND id <> $2 AND deleted_at IS NULL
           AND id IN (SELECT user_asn_id FROM prefixes
                       WHERE user_id = $1
                         AND (city_id = ANY($3::uuid[])
                              OR zipcode_id = ANY($4::uuid[])))
         ORDER BY id
         FOR UPDATE`,
        [owner, asnId, cityIds, usedZipcodeIds],
      )
    ).rows.map((row) => row.id);
  // Every moving prefix, this record's on the code and the other records',
  // locked in one statement by id, after every record.
  const moving = (
    await tx.query<MovingPrefix>(
      `SELECT id, user_asn_id, city_id, zipcode_id FROM prefixes
       WHERE user_id = $1
         AND ((user_asn_id = $2 AND country_code = $3
               AND subdivision_code = $4)
              OR (user_asn_id = ANY($5::uuid[])
                  AND (city_id = ANY($6::uuid[])
                       OR zipcode_id = ANY($7::uuid[]))))
       ORDER BY id
       FOR UPDATE`,
      [
        owner,
        asnId,
        move.countryCode,
        move.from,
        records,
        cityIds,
        usedZipcodeIds,
      ],
    )
  ).rows;
  // Locked, this record's prefixes are what the move is for. Should they have
  // left the code since the read above, the other records' prefixes on the
  // same entries do not move on their own.
  if (!moving.some((row) => row.user_asn_id === asnId)) return nothing;
  const elsewhere = moving.filter((row) => row.user_asn_id !== asnId);
  // Every zipcode a moving prefix uses has its city among `cityIds` or none,
  // and so has every zipcode registered under one of them.
  const zipcodeIds = distinctIds([
    ...usedZipcodeIds,
    ...elsewhere.map((row) => row.zipcode_id),
  ]);
  const cities =
    cityIds.length === 0
      ? []
      : (
          await tx.query<{ id: string; name: string }>(
            `SELECT id, name FROM cities
             WHERE user_id = $1 AND id = ANY($2::uuid[])
             ORDER BY id
             FOR UPDATE`,
            [owner, cityIds],
          )
        ).rows;
  // The zipcodes the moving prefixes use, and those under a moving city that
  // no prefix uses at all: one that only a soft-deleted record's prefix uses
  // stays under the old city with that prefix.
  const zipcodes =
    cityIds.length === 0 && zipcodeIds.length === 0
      ? []
      : (
          await tx.query<{ id: string; city_id: string | null; code: string }>(
            `SELECT id, city_id, code FROM zipcodes
             WHERE user_id = $1
               AND (id = ANY($2::uuid[]) OR city_id = ANY($3::uuid[]))
               AND (id = ANY($2::uuid[])
                    OR NOT EXISTS (SELECT 1 FROM prefixes
                                    WHERE prefixes.user_id = $1
                                      AND prefixes.zipcode_id = zipcodes.id))
             ORDER BY id
             FOR UPDATE`,
            [owner, zipcodeIds, cityIds],
          )
        ).rows;

  // Where each entry goes: the same-named one already in the target, or a new
  // one written in the validated target only, never with the retired code.
  const cityTarget = new Map<string, string>();
  const mergedCities: string[] = [];
  for (const city of cities) {
    const existing = (
      await tx.query<{ id: string }>(
        `SELECT id FROM cities
         WHERE user_id = $1 AND country_code = $2
           AND subdivision_key = coalesce($3::text, '')
           AND lower(name) = lower($4)`,
        [owner, move.countryCode, move.to, city.name],
      )
    ).rows[0];
    if (existing) mergedCities.push(city.name);
    const target =
      existing ??
      (
        await tx.query<{ id: string }>(
          `INSERT INTO cities (user_id, country_code, subdivision_code, name)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [owner, move.countryCode, move.to, city.name],
        )
      ).rows[0];
    cityTarget.set(city.id, target.id);
  }
  // The keys rule a miss out; a broken invariant rolls back as a 503.
  const targetOf = (targets: Map<string, string>, id: string | null) => {
    if (id === null) return null;
    const target = targets.get(id);
    if (target === undefined)
      throw new Error("Replace… found an entry in use that does not move.");
    return target;
  };
  const cityOf = (cityId: string | null) => targetOf(cityTarget, cityId);
  // A merged zipcode is named with its old city as that was stored, "999077
  // (Kwai Chung)", so two of the same code can be told apart; one of no city
  // by its code (owner's decision, 2026-12-10).
  const oldCityName = new Map(cities.map((city) => [city.id, city.name]));
  const zipcodeTarget = new Map<string, string>();
  const mergedZipcodes: string[] = [];
  for (const zipcode of zipcodes) {
    const city = cityOf(zipcode.city_id);
    const existing = (
      await tx.query<{ id: string }>(
        `SELECT id FROM zipcodes
         WHERE user_id = $1 AND country_code = $2
           AND subdivision_key = coalesce($3::text, '')
           AND city_key = coalesce($4::uuid, $5::uuid)
           AND lower(code) = lower($6)`,
        [owner, move.countryCode, move.to, city, nilId, zipcode.code],
      )
    ).rows[0];
    if (existing)
      mergedZipcodes.push(
        zipcode.city_id === null
          ? zipcode.code
          : `${zipcode.code} (${oldCityName.get(zipcode.city_id)})`,
      );
    const target =
      existing ??
      (
        await tx.query<{ id: string }>(
          `INSERT INTO zipcodes
             (user_id, country_code, subdivision_code, city_id, code)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [owner, move.countryCode, move.to, city, zipcode.code],
        )
      ).rows[0];
    zipcodeTarget.set(zipcode.id, target.id);
  }

  const updated = await tx.query(
    `UPDATE prefixes
     SET subdivision_code = $2, city_id = target.city_id,
         zipcode_id = target.zipcode_id, updated_at = clock_timestamp()
     FROM unnest($3::uuid[], $4::uuid[], $5::uuid[])
          AS target(id, city_id, zipcode_id)
     WHERE prefixes.user_id = $1 AND prefixes.id = target.id`,
    [
      owner,
      move.to,
      moving.map((row) => row.id),
      moving.map((row) => cityOf(row.city_id)),
      moving.map((row) => targetOf(zipcodeTarget, row.zipcode_id)),
    ],
  );
  // Every locked prefix is written, or none: a prefix left behind would hold
  // an entry that is about to move or go.
  if (updated.rowCount !== moving.length)
    throw new Error("Replace… did not update every prefix it locked.");

  // The old entries nothing uses any more: zipcodes first, as a city a
  // zipcode still names cannot go.
  const idleZipcodes = (
    await tx.query<{ id: string }>(
      `SELECT id FROM zipcodes
       WHERE user_id = $1 AND id = ANY($2::uuid[])
         AND NOT EXISTS (SELECT 1 FROM prefixes
                          WHERE prefixes.user_id = $1
                            AND prefixes.zipcode_id = zipcodes.id)
       ORDER BY id`,
      [owner, zipcodes.map((row) => row.id)],
    )
  ).rows.map((row) => row.id);
  for (const id of idleZipcodes)
    await removeEntry(tx, "zipcodes", "Zipcodes", owner, id);
  const idleCities = (
    await tx.query<{ id: string }>(
      `SELECT id FROM cities
       WHERE user_id = $1 AND id = ANY($2::uuid[])
         AND NOT EXISTS (SELECT 1 FROM prefixes
                          WHERE prefixes.user_id = $1
                            AND prefixes.city_id = cities.id)
         AND NOT EXISTS (SELECT 1 FROM zipcodes
                          WHERE zipcodes.user_id = $1
                            AND zipcodes.city_id = cities.id)
       ORDER BY id`,
      [owner, cityIds],
    )
  ).rows.map((row) => row.id);
  for (const id of idleCities)
    await removeEntry(tx, "cities", "Cities", owner, id);

  // One bump per touched record, like a location edit: the change waits in
  // each one's draft.
  const otherRecords = distinctIds(elsewhere.map((row) => row.user_asn_id));
  for (const id of [asnId, ...otherRecords]) await bumpRevision(tx, id);
  return {
    result: {
      moved: moving.length,
      kept: 0,
      cities: cities.length,
      zipcodes: zipcodes.length,
      elsewhere: elsewhere.length,
      elsewhereRecords: otherRecords.length,
      merged: [...byName(mergedCities), ...byName(mergedZipcodes)],
    },
    deleted: { cityIds: idleCities, zipcodeIds: idleZipcodes },
  };
}
