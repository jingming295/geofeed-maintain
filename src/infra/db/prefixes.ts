import type { PostgresIdentityStore } from "./identity-store";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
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
  type RetiredSubdivisionMoved,
} from "../../modules/catalog/domain/location";
import { dictionaryLockShared } from "./dictionary-lock";
import {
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
  tx.query(
    `SELECT id FROM user_asns
     WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
     FOR SHARE`,
    [actor, asnId],
  );

// Write paths also advance the record's `revision`, so they take the record row
// for update first: upgrading a share lock later would let two annotations on the
// same record deadlock on the upgrade. The lock order is users → dictionary
// lock (shared, `dictionary-lock.ts`) → record → prefix.
const lockOwnAsn = (tx: IdentityTransaction, actor: string, asnId: string) =>
  tx.query(
    `SELECT id FROM user_asns
     WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
     FOR UPDATE`,
    [actor, asnId],
  );

// The revision is the record's feed-input version: a generation that was enqueued
// before this write compares it when it finishes and publishes nothing (AD-7).
// Writing a prefix or a location without moving it would make that check
// unreachable.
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
   * country or region, or to none, routed or not, in one write. A prefix whose
   * city or zipcode is set stays: both are in that subdivision (the composite
   * keys say so), and moving the code alone would orphan them, so the per-prefix
   * editor is left to change those and the answer counts them as `kept`.
   *
   * The lock order is a location save's: users, then the dictionary lock
   * shared, then the record `FOR UPDATE` (owned and live, else 404 before the
   * body's codes are judged), then the prefixes on the code. Only the subdivision
   * and `updated_at` change, so the city and zipcode keys need no check. The
   * record is bumped once, like a location edit, and only when a prefix moved:
   * the change then waits in the owner's draft. Every refusal comes before the
   * first write, so it writes nothing.
   */
  replaceRetiredSubdivision(
    token: string,
    asnId: string,
    input: Record<string, unknown>,
  ): Promise<RetiredSubdivisionMoved> {
    const move = parseRetiredSubdivisionMove(input);
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      await tx.query(dictionaryLockShared);
      const asn = await lockOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new CatalogFailure("not_found");
      await resolveRetiredMove(tx, move);
      // The record's prefixes on the code, pinned until commit. The update
      // names exactly the movable ones among them, so the two counts always
      // add up to what was on the code when the move ran.
      const onCode = await tx.query<{ id: string; movable: boolean }>(
        `SELECT id, city_id IS NULL AND zipcode_id IS NULL AS movable
         FROM prefixes
         WHERE user_id = $1 AND user_asn_id = $2
           AND country_code = $3 AND subdivision_code = $4
         ORDER BY id
         FOR UPDATE`,
        [actor.user.id, asnId, move.countryCode, move.from],
      );
      const movable = onCode.rows
        .filter((row) => row.movable)
        .map((row) => row.id);
      if (movable.length > 0) {
        await tx.query(
          `UPDATE prefixes
           SET subdivision_code = $3, updated_at = clock_timestamp()
           WHERE user_id = $1 AND user_asn_id = $2 AND id = ANY($4::uuid[])`,
          [actor.user.id, asnId, move.to, movable],
        );
        await bumpRevision(tx, asnId);
      }
      return {
        moved: movable.length,
        kept: onCode.rows.length - movable.length,
      };
    });
  }
}
