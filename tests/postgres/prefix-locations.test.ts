import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dictionaryLockExclusive } from "../../src/infra/db/dictionary-lock";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import {
  parsePrefixLocationInput,
  parseRetiredSubdivisionMove,
  type RetiredSubdivisionMoved,
} from "../../src/modules/catalog/domain/location";
import {
  parseAsnId,
  parsePrefixId,
} from "../../src/modules/catalog/domain/prefix";
import { prefixHandlers } from "../../src/server/catalog/http";
import {
  locationInvalidMessage,
  locationRetiredMessage,
  retiredMoveInvalidMessage,
  retiredMoveRestoredMessage,
  retiredMoveResultMessage,
} from "../../src/modules/catalog/messages";
import {
  fixture,
  invalid,
  noStore,
  waitsForApply,
} from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const listPath = (asnId: string) =>
  `https://catalog.example/api/manage/asns/${asnId}/prefixes`;
const locationPath = (asnId: string, prefixId: string) =>
  `${listPath(asnId)}/${prefixId}/location`;
const movePath = (asnId: string) => `${listPath(asnId)}/retired-subdivision`;

type Location = {
  countryCode: string | null;
  subdivisionCode: string | null;
  cityId: string | null;
  zipcodeId: string | null;
};

const noLocation: Location = {
  countryCode: null,
  subdivisionCode: null,
  cityId: null,
  zipcodeId: null,
};

test("PostgreSQL prefix locations", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const name = `catalog_run_${randomUUID().replaceAll("-", "")}`;
  const schema = quoteSchema(name);
  let pool: Pool | undefined;
  let created = false;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
    );
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await admin.query(`SET search_path TO ${schema}`);
    await migrateConnection(admin, name);
    // Built through the production factory: pg-pool stores `password` as a
    // non-enumerable option, so spreading a pool's options would silently
    // drop it and fall back to PGPASSWORD/.pgpass.
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const prefixes = new PostgresPrefixes(store);
    const handlers = prefixHandlers(() => ({ prefixes, origin }));

    // Only the dictionary rows these cases need.
    await admin.query(
      "INSERT INTO countries VALUES ('US', 'United States'), ('CA', 'Canada'), ('DE', 'Germany')",
    );
    await admin.query(
      `INSERT INTO subdivisions (country_code, code, name) VALUES
           ('US', 'CA', 'California'),
           ('US', 'NY', 'New York'),
           ('CA', 'ON', 'Ontario'),
           ('DE', 'BY', 'Bayern')`,
    );

    async function user(): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
             VALUES ($1,'test-only','argon2id','active',$2,'email') RETURNING id`,
          [`${randomUUID()}@example.test`, new Date()],
        )
      ).rows[0].id as string;
    }
    async function full(id: string) {
      const limited = await store.issueSession(
        id,
        "password_verified",
        fixture,
      );
      return store.rotateSession(limited.token, "full", fixture);
    }
    async function asn(userId: string, asNumber: number): Promise<string> {
      return (
        await admin.query(
          "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id",
          [userId, asNumber],
        )
      ).rows[0].id as string;
    }
    async function prefix(
      userId: string,
      asnId: string,
      cidr: string,
    ): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at)
             VALUES ($1,$2,$3::cidr,false,'2026-01-02T03:04:05Z') RETURNING id`,
          [userId, asnId, cidr],
        )
      ).rows[0].id as string;
    }
    async function city(
      userId: string,
      countryCode: string,
      subdivisionCode: string | null,
      label: string,
    ): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO cities (user_id, country_code, subdivision_code, name)
             VALUES ($1,$2,$3,$4) RETURNING id`,
          [userId, countryCode, subdivisionCode, label],
        )
      ).rows[0].id as string;
    }
    async function zipcode(
      userId: string,
      countryCode: string,
      subdivisionCode: string | null,
      cityId: string | null,
      code: string,
    ): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO zipcodes
               (user_id, country_code, subdivision_code, city_id, code)
             VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [userId, countryCode, subdivisionCode, cityId, code],
        )
      ).rows[0].id as string;
    }
    const row = async (prefixId: string) => {
      const result = await admin.query(
        `SELECT canonical_cidr::text AS cidr, country_code,
                  subdivision_code, city_id, zipcode_id, route_active,
                  last_seen_at::text AS last_seen_at, user_id, user_asn_id,
                  created_at::text AS created_at
           FROM prefixes WHERE id = $1`,
        [prefixId],
      );
      return result.rows[0];
    };
    const stored = async (prefixId: string): Promise<Location> => {
      const current = await row(prefixId);
      return {
        countryCode: current.country_code,
        subdivisionCode: current.subdivision_code,
        cityId: current.city_id,
        zipcodeId: current.zipcode_id,
      };
    };
    const put = (
      asnId: string,
      prefixId: string,
      body: unknown,
      options: { token?: string; origin?: string; contentType?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return new Request(locationPath(asnId, prefixId), {
        method: "PUT",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    };
    const get = (token: string | undefined, url: string) =>
      new Request(
        url,
        token
          ? { headers: { cookie: `geofeed_pg_session=${token}` } }
          : undefined,
      );
    const setLocation = (
      asnId: string,
      prefixId: string,
      body: unknown,
      options?: Parameters<typeof put>[3],
    ) =>
      handlers.setLocation(
        put(asnId, prefixId, body, options),
        asnId,
        prefixId,
      );
    // Replace… (A13): the move of a record's prefixes off a retired subdivision.
    const post = (
      asnId: string,
      body: unknown,
      options: { token?: string; origin?: string; contentType?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return new Request(movePath(asnId), {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    };
    const move = (
      asnId: string,
      body: unknown,
      options?: Parameters<typeof post>[2],
    ) => handlers.replaceRetiredSubdivision(post(asnId, body, options), asnId);

    const a = await user();
    const b = await user();
    const sessionA = await full(a);
    const sessionB = await full(b);
    const asnA = await asn(a, 64500);
    const asnB = await asn(b, 64500);
    // Private entries of each account, and one shared-looking pair on purpose:
    // the same name/code on both sides must stay independent.
    const cityA = await city(a, "US", "CA", "Springfield");
    const cityANoSub = await city(a, "US", null, "Harbor");
    const cityB = await city(b, "US", "CA", "Springfield");
    const zipA = await zipcode(a, "US", "CA", cityA, "90210");
    const zipANoCity = await zipcode(a, "US", "CA", null, "90000");
    const zipB = await zipcode(b, "US", "CA", cityB, "90210");
    const targetA = await prefix(a, asnA, "192.0.2.0/24");
    const otherA = await prefix(a, asnA, "198.51.100.0/24");
    const partialA = await prefix(a, asnA, "203.0.113.0/24");
    const targetB = await prefix(b, asnB, "192.0.2.0/24");
    const fullLocation = {
      countryCode: "US",
      subdivisionCode: "CA",
      cityId: cityA,
      zipcodeId: zipA,
    };

    await t.test("location paths accept only the four location ids", () => {
      assert.equal(parseAsnId(targetA), targetA);
      assert.equal(parsePrefixId(targetA), targetA);
      for (const value of ["not-a-uuid", targetA.toUpperCase(), "", 42, null])
        invalid(() => parsePrefixId(value));

      assert.deepEqual(parsePrefixLocationInput({}), noLocation);
      // An explicit null is "absent", so the record a client just read can be
      // sent back unchanged and `{}` clears.
      assert.deepEqual(
        parsePrefixLocationInput({
          countryCode: null,
          subdivisionCode: null,
          cityId: null,
          zipcodeId: null,
        }),
        noLocation,
      );
      assert.deepEqual(parsePrefixLocationInput(fullLocation), {
        countryCode: "US",
        subdivisionCode: "CA",
        cityId: cityA,
        zipcodeId: zipA,
      });
      assert.deepEqual(parsePrefixLocationInput({ countryCode: " us " }), {
        ...noLocation,
        countryCode: "US",
      });
      assert.deepEqual(
        parsePrefixLocationInput({
          countryCode: "US",
          subdivisionCode: " ca ",
        }),
        { ...noLocation, countryCode: "US", subdivisionCode: "ca" },
      );

      for (const body of [
        // A field without a country mirrors the database CHECK, so it is a
        // 400 instead of a 23514 surfacing as 503.
        { subdivisionCode: "CA" },
        { cityId: cityA },
        { zipcodeId: zipA },
        { subdivisionCode: "CA", cityId: cityA },
        // Unknown keys and wrong shapes.
        { countryCode: "US", userId: b },
        { countryCode: "US", id: targetA },
        { countryCode: "USA" },
        { countryCode: "" },
        { countryCode: 42 },
        { countryCode: "US", subdivisionCode: "" },
        { countryCode: "US", subdivisionCode: 7 },
        { countryCode: "US", cityId: cityA.toUpperCase() },
        { countryCode: "US", cityId: "not-a-uuid" },
        { countryCode: "US", cityId: 42 },
        { countryCode: "US", zipcodeId: zipA.toUpperCase() },
        { countryCode: "US", zipcodeId: [] },
      ] as Record<string, unknown>[])
        invalid(() => parsePrefixLocationInput(body));
    });

    await t.test(
      "a full location is stored without touching the network or its route state",
      async () => {
        const before = await row(targetA);
        const response = await setLocation(asnA, targetA, fullLocation, {
          token: sessionA.token,
        });
        assert.equal(response.status, 200);
        noStore(response);
        const body = await response.json();
        assert.equal(body.code, 0);
        assert.deepEqual(Object.keys(body.data.prefix).sort(), [
          "cidr",
          "cityId",
          "countryCode",
          "id",
          "subdivisionCode",
          "subdivisionRetired",
          "zipcodeId",
        ]);
        assert.deepEqual(body.data.prefix, {
          id: targetA,
          cidr: "192.0.2.0/24",
          countryCode: "US",
          subdivisionCode: "CA",
          subdivisionRetired: false,
          cityId: cityA,
          zipcodeId: zipA,
        });
        assert.deepEqual(await stored(targetA), {
          countryCode: "US",
          subdivisionCode: "CA",
          cityId: cityA,
          zipcodeId: zipA,
        });
        const after = await row(targetA);
        // Only the four base columns move; the generated keys follow them and
        // cidr, route status, last-seen, ownership and creation are untouched.
        assert.equal(after.cidr, before.cidr);
        assert.equal(after.route_active, before.route_active);
        assert.equal(after.last_seen_at, before.last_seen_at);
        assert.equal(after.user_id, before.user_id);
        assert.equal(after.user_asn_id, before.user_asn_id);
        assert.equal(after.created_at, before.created_at);
        const keys = await admin.query(
          `SELECT subdivision_key, city_key FROM prefixes WHERE id = $1`,
          [targetA],
        );
        assert.equal(keys.rows[0].subdivision_key, "CA");
        assert.equal(keys.rows[0].city_key, cityA);

        // Country-only and country+subdivision are also complete locations.
        for (const [index, partial] of [
          { countryCode: "US" },
          { countryCode: "US", subdivisionCode: "NY" },
          { countryCode: "CA", subdivisionCode: "ON" },
          { countryCode: "US", cityId: cityANoSub },
          { countryCode: "US", subdivisionCode: "CA", zipcodeId: zipANoCity },
        ].entries()) {
          const saved = await setLocation(asnA, partialA, partial, {
            token: sessionA.token,
          });
          assert.equal(saved.status, 200, `partial ${index}`);
        }
        // A city-less zipcode only fits a location without a city.
        await setLocation(
          asnA,
          targetA,
          {
            countryCode: "US",
            subdivisionCode: "CA",
            zipcodeId: zipANoCity,
          },
          { token: sessionA.token },
        );
        assert.deepEqual(await stored(targetA), {
          countryCode: "US",
          subdivisionCode: "CA",
          cityId: null,
          zipcodeId: zipANoCity,
        });
        // Back to the full set for the rejection cases below.
        assert.equal(
          (
            await setLocation(asnA, targetA, fullLocation, {
              token: sessionA.token,
            })
          ).status,
          200,
        );
      },
    );

    await t.test(
      "replacement overwrites the previous location in place",
      async () => {
        const before = await row(targetA);
        const replaced = await setLocation(
          asnA,
          targetA,
          { countryCode: "US", subdivisionCode: "NY" },
          { token: sessionA.token },
        );
        assert.equal(replaced.status, 200);
        assert.deepEqual(await stored(targetA), {
          countryCode: "US",
          subdivisionCode: "NY",
          cityId: null,
          zipcodeId: null,
        });
        const after = await row(targetA);
        assert.equal(after.cidr, before.cidr);
        assert.equal(after.route_active, before.route_active);
        assert.equal(after.last_seen_at, before.last_seen_at);
        assert.equal(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM prefixes WHERE id=$1",
              [targetA],
            )
          ).rows[0].n,
          1,
        );
        // Restore the full location for the next cases.
        await setLocation(asnA, targetA, fullLocation, {
          token: sessionA.token,
        });
      },
    );

    await t.test(
      "a field without a country is rejected and the previous location survives",
      async () => {
        const before = await stored(targetA);
        for (const body of [
          { cityId: cityA },
          { subdivisionCode: "CA" },
          { zipcodeId: zipA },
          { subdivisionCode: "CA", cityId: cityA, zipcodeId: zipA },
        ]) {
          const response = await setLocation(asnA, targetA, body, {
            token: sessionA.token,
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          const payload = await response.json();
          assert.equal(payload.code, "invalid_request");
          assert.ok(!JSON.stringify(payload).includes(cityA));
        }
        // No partial annotation was written by any of them.
        assert.deepEqual(await stored(targetA), before);
      },
    );

    await t.test(
      "another account's city or zipcode is indistinguishable from an unknown id",
      async () => {
        const before = await stored(targetA);
        const foreignCity = await setLocation(
          asnA,
          targetA,
          { countryCode: "US", subdivisionCode: "CA", cityId: cityB },
          { token: sessionA.token },
        );
        const unknownCity = await setLocation(
          asnA,
          targetA,
          { countryCode: "US", subdivisionCode: "CA", cityId: randomUUID() },
          { token: sessionA.token },
        );
        assert.equal(foreignCity.status, 404);
        assert.equal(unknownCity.status, 404);
        noStore(foreignCity);
        noStore(unknownCity);
        const foreignCityBody = await foreignCity.text();
        const unknownCityBody = await unknownCity.text();
        assert.equal(foreignCityBody, unknownCityBody);
        assert.equal(JSON.parse(foreignCityBody).code, "not_found");
        assert.ok(!foreignCityBody.includes(cityB));
        assert.ok(!foreignCityBody.includes(b));

        const foreignZipcode = await setLocation(
          asnA,
          targetA,
          {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: cityA,
            zipcodeId: zipB,
          },
          { token: sessionA.token },
        );
        const unknownZipcode = await setLocation(
          asnA,
          targetA,
          {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: cityA,
            zipcodeId: randomUUID(),
          },
          { token: sessionA.token },
        );
        assert.equal(foreignZipcode.status, 404);
        assert.equal(unknownZipcode.status, 404);
        const foreignZipcodeBody = await foreignZipcode.text();
        assert.equal(foreignZipcodeBody, await unknownZipcode.text());
        assert.ok(!foreignZipcodeBody.includes(zipB));

        // Another account's prefix is a 404 with the same body too.
        assert.deepEqual(await stored(targetA), before);

        // The owner can reference the very same entries, which proves the
        // rejections above were ownership and not the id shape.
        assert.equal(
          (
            await setLocation(
              asnB,
              targetB,
              { countryCode: "US", subdivisionCode: "CA", cityId: cityB },
              { token: sessionB.token },
            )
          ).status,
          200,
        );
      },
    );

    await t.test(
      "a mismatched hierarchy is a 400 that writes nothing",
      async () => {
        const before = await stored(targetA);
        for (const body of [
          // Springfield is US/CA, not US/NY.
          { countryCode: "US", subdivisionCode: "NY", cityId: cityA },
          // Nor is it in Canada.
          { countryCode: "CA", subdivisionCode: "ON", cityId: cityA },
          // A city filed under a country-only location has no subdivision.
          { countryCode: "US", cityId: cityA },
          // The zipcode's own city must be the submitted one.
          {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: cityANoSub,
            zipcodeId: zipA,
          },
          // A city-less zipcode does not fit a location with a city.
          {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: cityA,
            zipcodeId: zipANoCity,
          },
          // Wrong subdivisions for the zipcode.
          { countryCode: "US", subdivisionCode: "NY", zipcodeId: zipANoCity },
          // Unknown country and subdivision are 400 with a valid city too.
          { countryCode: "ZZ" },
          { countryCode: "DE", subdivisionCode: "ZZ" },
          { countryCode: "DE", subdivisionCode: "BY", cityId: cityA },
        ]) {
          const response = await setLocation(asnA, targetA, body, {
            token: sessionA.token,
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          assert.equal((await response.json()).code, "invalid_request");
        }
        assert.deepEqual(await stored(targetA), before);
        assert.deepEqual(await stored(otherA), noLocation);
      },
    );

    await t.test(
      "an empty body clears the location and nothing else",
      async () => {
        const before = await row(targetA);
        const cleared = await setLocation(
          asnA,
          targetA,
          {},
          {
            token: sessionA.token,
          },
        );
        assert.equal(cleared.status, 200);
        noStore(cleared);
        assert.deepEqual((await cleared.json()).data.prefix, {
          id: targetA,
          cidr: "192.0.2.0/24",
          countryCode: null,
          subdivisionCode: null,
          subdivisionRetired: false,
          cityId: null,
          zipcodeId: null,
        });
        assert.deepEqual(await stored(targetA), noLocation);
        const after = await row(targetA);
        assert.equal(after.cidr, before.cidr);
        assert.equal(after.route_active, before.route_active);
        assert.equal(after.last_seen_at, before.last_seen_at);
        assert.equal(after.user_id, before.user_id);
        assert.equal(after.user_asn_id, before.user_asn_id);
        const keys = await admin.query(
          "SELECT subdivision_key, city_key FROM prefixes WHERE id = $1",
          [targetA],
        );
        assert.equal(keys.rows[0].subdivision_key, "");
        assert.equal(
          keys.rows[0].city_key,
          "00000000-0000-0000-0000-000000000000",
        );
        // Clearing an already empty location is a no-op success.
        assert.equal(
          (await setLocation(asnA, targetA, {}, { token: sessionA.token }))
            .status,
          200,
        );
        assert.deepEqual(await stored(targetA), noLocation);
        // Restore for the remaining cases.
        await setLocation(asnA, targetA, fullLocation, {
          token: sessionA.token,
        });
      },
    );

    await t.test(
      "unknown and foreign ASN or prefix answer 404 with identical bodies",
      async () => {
        const before = await stored(targetA);
        const beforeB = await stored(targetB);
        const foreignAsn = await setLocation(asnB, targetB, fullLocation, {
          token: sessionA.token,
        });
        const unknownAsn = await setLocation(
          randomUUID(),
          targetB,
          fullLocation,
          { token: sessionA.token },
        );
        assert.equal(foreignAsn.status, 404);
        assert.equal(unknownAsn.status, 404);
        noStore(foreignAsn);
        noStore(unknownAsn);
        const asnBody = await foreignAsn.text();
        assert.equal(asnBody, await unknownAsn.text());

        const foreignPrefix = await setLocation(asnA, targetB, fullLocation, {
          token: sessionA.token,
        });
        const unknownPrefix = await setLocation(
          asnA,
          randomUUID(),
          fullLocation,
          { token: sessionA.token },
        );
        assert.equal(foreignPrefix.status, 404);
        assert.equal(unknownPrefix.status, 404);
        const prefixBody = await foreignPrefix.text();
        assert.equal(prefixBody, await unknownPrefix.text());
        // A prefix of the same owner but a different ASN record is foreign
        // for this path as well.
        const crossAsn = await setLocation(asnA, targetA, fullLocation, {
          token: sessionB.token,
        });
        assert.equal(crossAsn.status, 404);
        assert.equal(await crossAsn.text(), prefixBody);
        assert.equal(JSON.parse(prefixBody).code, "not_found");
        // Nothing about the foreign record leaked through the body.
        assert.ok(!prefixBody.includes(targetB));
        assert.ok(!prefixBody.includes(b));

        assert.deepEqual(await stored(targetA), before);
        assert.deepEqual(await stored(targetB), beforeB);

        // Malformed path ids are a 400, after authentication.
        for (const bad of ["not-a-uuid", targetA.toUpperCase(), ""]) {
          assert.equal(
            (
              await setLocation(asnA, bad, fullLocation, {
                token: sessionA.token,
              })
            ).status,
            400,
          );
          assert.equal(
            (
              await setLocation(bad, targetA, fullLocation, {
                token: sessionA.token,
              })
            ).status,
            400,
          );
        }
        assert.deepEqual(await stored(targetA), before);
      },
    );

    await t.test(
      "a soft-deleted ASN answers 404 and keeps its prefixes untouched",
      async () => {
        const id = await user();
        const session = await full(id);
        const target = await asn(id, 64515);
        const prefixId = await prefix(id, target, "203.0.113.0/24");
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
          [target],
        );
        const response = await setLocation(
          target,
          prefixId,
          { countryCode: "US" },
          { token: session.token },
        );
        assert.equal(response.status, 404);
        noStore(response);
        assert.deepEqual(await stored(prefixId), noLocation);
        // The same 404 body covers an unknown prefix id, so the soft-deleted ASN
        // is indistinguishable from an id that never existed.
        const unknown = await setLocation(
          target,
          randomUUID(),
          { countryCode: "US" },
          { token: session.token },
        );
        assert.equal(unknown.status, 404);
        assert.equal(await unknown.text(), await response.text());
        // The list treats the record as gone as well.
        const listed = await handlers.list(
          get(session.token, listPath(target)),
          target,
        );
        assert.equal(listed.status, 404);
        noStore(listed);
        assert.equal((await listed.json()).code, "not_found");
      },
    );

    await t.test(
      "the list carries the location of every owned prefix",
      async () => {
        const response = await handlers.list(
          get(sessionA.token, `${listPath(asnA)}?limit=50`),
          asnA,
        );
        assert.equal(response.status, 200);
        noStore(response);
        const text = await response.text();
        assert.ok(!text.includes(sessionA.token));
        const rows = JSON.parse(text).data.prefixes as (Location & {
          id: string;
          cidr: string;
          routeActive: boolean;
          lastSeenAt: string | null;
        })[];
        // The list carries the route state and the last sighting the refresh
        // writes, in both states; only the location write leaves them out.
        assert.deepEqual(Object.keys(rows[0]).sort(), [
          "cidr",
          "cityId",
          "countryCode",
          "id",
          "lastSeenAt",
          "routeActive",
          "subdivisionCode",
          "subdivisionRetired",
          "zipcodeId",
        ]);
        const seededState = {
          routeActive: false,
          // This suite's helper seeds every row inactive with this sighting.
          lastSeenAt: "2026-01-02T03:04:05.000Z",
          // Nothing in this dictionary is retired (epic 10, story 3).
          subdivisionRetired: false,
        };
        const annotated = rows.find((row) => row.id === targetA);
        assert.deepEqual(annotated, {
          id: targetA,
          cidr: "192.0.2.0/24",
          ...fullLocation,
          ...seededState,
        });
        const bare = rows.find((row) => row.id === otherA);
        assert.deepEqual(bare, {
          id: otherA,
          cidr: "198.51.100.0/24",
          ...noLocation,
          ...seededState,
        });

        // The other account's list is its own and never sees these rows.
        const theirs = await handlers.list(
          get(sessionB.token, listPath(asnB)),
          asnB,
        );
        assert.equal(theirs.status, 200);
        const theirText = await theirs.text();
        const theirRows = JSON.parse(theirText).data.prefixes as (Location & {
          id: string;
          routeActive: boolean;
          lastSeenAt: string | null;
        })[];
        assert.deepEqual(
          theirRows.map((row) => row.id),
          [targetB],
        );
        assert.deepEqual(theirRows[0], {
          id: targetB,
          cidr: "192.0.2.0/24",
          countryCode: "US",
          subdivisionCode: "CA",
          cityId: cityB,
          zipcodeId: null,
          ...seededState,
        });
      },
    );

    await t.test(
      "a retired code stays only where it is already stored",
      async () => {
        // Epic 10 story 3's save rule, on HK with NKT retired and the whole of
        // AN retired. The prefixes hold them from before, as production does.
        await admin.query(
          `INSERT INTO countries (code, name, retired_at) VALUES
             ('HK', 'Hong Kong', NULL),
             ('AN', 'Netherlands Antilles', clock_timestamp())`,
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name, retired_at) VALUES
             ('HK', 'KKC', 'Kowloon City', NULL),
             ('HK', 'NKT', 'Kwai Tsing District', clock_timestamp()),
             ('AN', 'CU', 'Curaçao', NULL),
             ('AN', 'BO', 'Bonaire', NULL)`,
        );
        const record = await asn(a, 64510);
        const onNkt = await prefix(a, record, "100.64.1.0/24");
        const inAn = await prefix(a, record, "100.64.2.0/24");
        const plain = await prefix(a, record, "100.64.3.0/24");
        await admin.query(
          "UPDATE prefixes SET country_code = 'HK', subdivision_code = 'NKT' WHERE id = $1",
          [onNkt],
        );
        await admin.query(
          "UPDATE prefixes SET country_code = 'AN', subdivision_code = 'CU' WHERE id = $1",
          [inAn],
        );
        // A city and a zipcode made while NKT was valid: the city can change
        // while the retired code stays.
        const kwaiChung = await city(a, "HK", "NKT", "Kwai Chung");
        const kwaiChungZip = await zipcode(a, "HK", "NKT", kwaiChung, "999077");
        const revision = async () =>
          Number(
            (
              await admin.query(
                "SELECT revision FROM user_asns WHERE id = $1",
                [record],
              )
            ).rows[0].revision,
          );

        // The list marks the stored retired subdivision, and only it.
        const listed = async () =>
          Object.fromEntries(
            (
              (
                await (
                  await handlers.list(
                    get(sessionA.token, listPath(record)),
                    record,
                  )
                ).json()
              ).data.prefixes as { id: string; subdivisionRetired: boolean }[]
            ).map((row) => [row.id, row.subdivisionRetired]),
          );
        assert.deepEqual(await listed(), {
          [onNkt]: true,
          [inAn]: false,
          [plain]: false,
        });

        // Keeping the stored retired code is a save like any other, alone or
        // while the city and zipcode change, and the answer keeps the mark.
        const keptRevision = await revision();
        const kept = await setLocation(
          record,
          onNkt,
          { countryCode: "HK", subdivisionCode: "NKT" },
          { token: sessionA.token },
        );
        assert.equal(kept.status, 200);
        assert.deepEqual((await kept.json()).data.prefix, {
          id: onNkt,
          cidr: "100.64.1.0/24",
          countryCode: "HK",
          subdivisionCode: "NKT",
          subdivisionRetired: true,
          cityId: null,
          zipcodeId: null,
        });
        const withCity = await setLocation(
          record,
          onNkt,
          {
            countryCode: "HK",
            subdivisionCode: "NKT",
            cityId: kwaiChung,
            zipcodeId: kwaiChungZip,
          },
          { token: sessionA.token },
        );
        assert.equal(withCity.status, 200);
        assert.deepEqual(await stored(onNkt), {
          countryCode: "HK",
          subdivisionCode: "NKT",
          cityId: kwaiChung,
          zipcodeId: kwaiChungZip,
        });
        assert.equal(await revision(), keptRevision + 2);
        // A stored retired country or region stays too: with its subdivision,
        // with another valid one of its own, or alone.
        for (const body of [
          { countryCode: "AN", subdivisionCode: "CU" },
          { countryCode: "AN", subdivisionCode: "BO" },
          { countryCode: "AN" },
        ]) {
          const response = await setLocation(record, inAn, body, {
            token: sessionA.token,
          });
          assert.equal(response.status, 200, JSON.stringify(body));
        }

        // Newly choosing one is refused, whatever the prefix held before, with
        // its own reason and sentence: nothing is written and the record does
        // not move.
        const refuse = async (
          prefixId: string,
          body: Record<string, unknown>,
        ) => {
          const location = await stored(prefixId);
          const atRevision = await revision();
          const response = await setLocation(record, prefixId, body, {
            token: sessionA.token,
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          assert.deepEqual(await response.json(), {
            code: "invalid_request",
            reason: "retired_code",
            message: locationRetiredMessage,
          });
          assert.deepEqual(await stored(prefixId), location);
          assert.equal(await revision(), atRevision, JSON.stringify(body));
        };
        await refuse(plain, { countryCode: "HK", subdivisionCode: "NKT" });
        await refuse(plain, { countryCode: "AN" });
        await refuse(plain, { countryCode: "an", subdivisionCode: "CU" });
        // A stored code licenses itself only, never another retired one.
        await refuse(onNkt, { countryCode: "AN" });
        await refuse(inAn, { countryCode: "HK", subdivisionCode: "NKT" });

        // The fix: once the prefix leaves HK-NKT the mark goes, and the code
        // cannot come back, since NKT is no longer what it stores.
        const moved = await setLocation(
          record,
          onNkt,
          { countryCode: "HK", subdivisionCode: "KKC" },
          { token: sessionA.token },
        );
        assert.equal(moved.status, 200);
        assert.equal(
          (await moved.json()).data.prefix.subdivisionRetired,
          false,
        );
        await refuse(onNkt, { countryCode: "HK", subdivisionCode: "NKT" });
        assert.deepEqual(await listed(), {
          [onNkt]: false,
          [inAn]: false,
          [plain]: false,
        });

        // Clearing is always allowed, and an unknown code keeps the hierarchy
        // sentence with no reason: only the retired refusal carries one.
        const cleared = await setLocation(
          record,
          inAn,
          {},
          { token: sessionA.token },
        );
        assert.equal(cleared.status, 200);
        assert.deepEqual(await stored(inAn), noLocation);
        const unknown = await setLocation(
          record,
          plain,
          { countryCode: "HK", subdivisionCode: "ZZZ" },
          { token: sessionA.token },
        );
        assert.equal(unknown.status, 400);
        assert.deepEqual(await unknown.json(), {
          code: "invalid_request",
          message: locationInvalidMessage,
        });
      },
    );

    await t.test(
      "a save waits for a dictionary apply to commit, then saves",
      async () => {
        // An apply holds the dictionary lock exclusive: the save queues on it
        // and lands once the apply is gone, so the apply cannot miss it.
        const record = await asn(a, 64511);
        const prefixId = await prefix(a, record, "100.64.4.0/24");
        const saved = await waitsForApply(admin, () =>
          setLocation(
            record,
            prefixId,
            { countryCode: "US", subdivisionCode: "NY" },
            { token: sessionA.token },
          ),
        );
        assert.equal(saved.status, 200);
        assert.deepEqual(await stored(prefixId), {
          countryCode: "US",
          subdivisionCode: "NY",
          cityId: null,
          zipcodeId: null,
        });
      },
    );

    await t.test(
      "a save that outwaits the lock timeout is a redacted 503 and writes nothing",
      { timeout: 30_000 },
      async (sub) => {
        // An apply that holds the dictionary lock past the pool's 10 s
        // `lock_timeout`: the save gives up, rolls back, and answers like any
        // other infrastructure fault.
        const record = await asn(a, 64512);
        const prefixId = await prefix(a, record, "100.64.5.0/24");
        await admin.query(
          "UPDATE prefixes SET country_code = 'US', subdivision_code = 'CA' WHERE id = $1",
          [prefixId],
        );
        const location = await stored(prefixId);
        const counters = async () =>
          (
            await admin.query(
              "SELECT revision, input_revision FROM user_asns WHERE id = $1",
              [record],
            )
          ).rows[0];
        const before = await counters();
        // The handler logs the fault's code only; capture it to know the 503
        // is the lock timeout and not some other fault.
        const logged = sub.mock.method(console, "error", () => undefined);
        await admin.query("BEGIN");
        try {
          await admin.query(dictionaryLockExclusive);
          const started = performance.now();
          const response = await setLocation(
            record,
            prefixId,
            { countryCode: "US", subdivisionCode: "NY" },
            { token: sessionA.token },
          );
          const waited = performance.now() - started;
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.ok(!text.includes("postgres://"));
          assert.ok(!text.includes("lock timeout"));
          assert.equal(JSON.parse(text).code, "unavailable");
          assert.ok(waited >= 9_500, `gave up after ${Math.round(waited)} ms`);
          assert.deepEqual(
            logged.mock.calls.map((call) => call.arguments),
            [["[catalog] request failed (55P03)"]],
          );
        } finally {
          await admin.query("ROLLBACK");
        }
        assert.deepEqual(await stored(prefixId), location);
        assert.deepEqual(await counters(), before);
      },
    );

    /*
     * Replace… (review finding A13): one save moves every prefix of a record
     * off a retired subdivision, with the private cities and zipcodes it uses
     * (owner's decisions, 2026-12-09 and 2026-12-10). HK as production has it
     * after 4.20.1, cut down: GeoNames' NKT retired beside ISO's KI, NIS
     * retired too and stored nowhere, KKC valid. Every case builds its own
     * record, and the cases about cities and zipcodes their own account, so
     * each one's counters and rows are its own.
     */
    async function retiredHongKong() {
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('HK', 'Hong Kong') ON CONFLICT DO NOTHING",
      );
      await admin.query(
        `INSERT INTO subdivisions (country_code, code, name) VALUES
             ('HK', 'KKC', 'Kowloon City'),
             ('HK', 'NKT', 'Kwai Tsing District'),
             ('HK', 'KI', 'Kwai Tsing'),
             ('HK', 'NIS', 'Islands District')
           ON CONFLICT DO NOTHING`,
      );
      await admin.query(
        `UPDATE subdivisions
            SET retired_at = CASE WHEN code IN ('NKT', 'NIS')
                                  THEN coalesce(retired_at, clock_timestamp()) END
          WHERE country_code = 'HK'`,
      );
    }
    // A prefix in Hong Kong on `subdivisionCode`, routed or not, with the city
    // and zipcode given, as the record holds it from before the sync.
    async function inHongKong(
      userId: string,
      asnId: string,
      cidr: string,
      routed: boolean,
      subdivisionCode: string | null,
      entries: { cityId?: string; zipcodeId?: string } = {},
    ): Promise<string> {
      const id = await prefix(userId, asnId, cidr);
      await admin.query(
        `UPDATE prefixes
            SET route_active = $2, country_code = 'HK', subdivision_code = $3,
                city_id = $4, zipcode_id = $5
          WHERE id = $1`,
        [
          id,
          routed,
          subdivisionCode,
          entries.cityId ?? null,
          entries.zipcodeId ?? null,
        ],
      );
      return id;
    }
    // One record as a move leaves it: each prefix row, its write time
    // included, and both counters. A refused move is held to `everything`.
    const snapshot = async (asnId: string) => ({
      prefixes: (
        await admin.query(
          `SELECT id, country_code, subdivision_code, city_id, zipcode_id,
                  route_active, updated_at::text AS updated_at
             FROM prefixes WHERE user_asn_id = $1 ORDER BY id`,
          [asnId],
        )
      ).rows,
      counters: (
        await admin.query(
          "SELECT revision, input_revision FROM user_asns WHERE id = $1",
          [asnId],
        )
      ).rows[0] as { revision: number; input_revision: number },
    });
    const toKwaiTsing = { countryCode: "HK", from: "NKT", to: "KI" };
    const clearNkt = { countryCode: "HK", from: "NKT", to: null };
    // A move's whole answer, from the counts that are not 0. `kept` is always
    // 0: a city or zipcode moves with its prefixes.
    const answer = (counts: Partial<RetiredSubdivisionMoved> = {}) => ({
      moved: 0,
      kept: 0,
      cities: 0,
      zipcodes: 0,
      elsewhere: 0,
      elsewhereRecords: 0,
      merged: [],
      ...counts,
    });
    // A new account with a session that may write, for the cases that compare
    // every row of the owner.
    async function owner(): Promise<{ id: string; token: string }> {
      const id = await user();
      return { id, token: (await full(id)).token };
    }
    // Everything of one owner a move may write: every prefix, city and
    // zipcode, every record's counters, the legacy map and the audit trail.
    const everything = async (userId: string) => {
      const rows = async (sql: string) =>
        (await admin.query(sql, [userId])).rows;
      return {
        prefixes: await rows(
          `SELECT id, user_asn_id, country_code, subdivision_code, city_id,
                  zipcode_id, route_active, updated_at::text AS updated_at
             FROM prefixes WHERE user_id = $1 ORDER BY id`,
        ),
        cities: await rows(
          `SELECT id, country_code, subdivision_code, name,
                  updated_at::text AS updated_at
             FROM cities WHERE user_id = $1 ORDER BY id`,
        ),
        zipcodes: await rows(
          `SELECT id, country_code, subdivision_code, city_id, code,
                  updated_at::text AS updated_at
             FROM zipcodes WHERE user_id = $1 ORDER BY id`,
        ),
        records: await rows(
          `SELECT id, revision, input_revision FROM user_asns
            WHERE user_id = $1 ORDER BY id`,
        ),
        legacy: await rows(
          `SELECT legacy_table, legacy_id::text AS legacy_id, target_id
             FROM legacy_id_map WHERE user_id = $1
            ORDER BY legacy_table, legacy_id`,
        ),
        audits: await rows(
          `SELECT action, metadata FROM identity_audit_events
            WHERE target_user_id = $1 ORDER BY created_at, id`,
        ),
      };
    };
    type Everything = Awaited<ReturnType<typeof everything>>;
    // The records' counters after a move, from the snapshot before it: each
    // record in `bumped` once more, every other one as it was.
    const bumpedOnce = (before: Everything, bumped: string[]) =>
      before.records.map((row) =>
        bumped.includes(row.id)
          ? {
              id: row.id,
              revision: row.revision + 1,
              input_revision: row.input_revision + 1,
            }
          : row,
      );
    // The audit rows a step added.
    const auditsSince = (before: Everything, after: Everything) =>
      after.audits.slice(before.audits.length);
    // Where an entry is and what it is called, without its id.
    const place = (row: Record<string, unknown>) => ({
      country: row.country_code,
      subdivision: row.subdivision_code,
      ...("name" in row ? { name: row.name } : { code: row.code }),
    });
    // A refused move leaves the owner's cities, zipcodes and other records
    // alone too: this gives `record` one more prefix on HK-NKT, on a private
    // city made while NKT was valid and its zipcode, and puts a prefix of
    // another live record (`asNumber`) on the same city, as production's
    // records have them. The city's name is the AS number's, since a city is
    // unique per place.
    async function withEntries(
      userId: string,
      record: string,
      asNumber: number,
    ): Promise<void> {
      const elsewhere = await asn(userId, asNumber);
      const cityId = await city(
        userId,
        "HK",
        "NKT",
        `Ha Kwai Chung ${asNumber}`,
      );
      const zipcodeId = await zipcode(userId, "HK", "NKT", cityId, "999077");
      await inHongKong(userId, record, "100.99.1.0/24", true, "NKT", {
        cityId,
        zipcodeId,
      });
      await inHongKong(userId, elsewhere, "100.99.2.0/24", true, "NKT", {
        cityId,
      });
    }

    await t.test(
      "a move names the country or region, the retired code and its target",
      () => {
        assert.deepEqual(
          parseRetiredSubdivisionMove({
            countryCode: " hk ",
            from: " NKT ",
            to: "KI",
          }),
          { countryCode: "HK", from: "NKT", to: "KI" },
        );
        // An explicit null is "no subdivision".
        assert.deepEqual(
          parseRetiredSubdivisionMove({
            countryCode: "HK",
            from: "NKT",
            to: null,
          }),
          { countryCode: "HK", from: "NKT", to: null },
        );
        for (const body of [
          {},
          // Clearing is said outright: an omitted target is not "none".
          { countryCode: "HK", from: "NKT" },
          { countryCode: "HK", to: "KI" },
          { from: "NKT", to: "KI" },
          // A target equal to the retired code moves nothing.
          { countryCode: "HK", from: "NKT", to: "NKT" },
          { countryCode: "HK", from: "NKT", to: " NKT " },
          // Wrong shapes and fields that are never input.
          { countryCode: "HK", from: "NKT", to: "" },
          { countryCode: "HK", from: "", to: "KI" },
          { countryCode: "HK", from: null, to: "KI" },
          { countryCode: "HKG", from: "NKT", to: "KI" },
          { countryCode: 852, from: "NKT", to: "KI" },
          { countryCode: "HK", from: "NKT", to: 7 },
          { countryCode: "HK", from: ["NKT"], to: "KI" },
          { ...toKwaiTsing, asnId: asnA },
          { ...toKwaiTsing, userId: b },
        ] as Record<string, unknown>[])
          invalid(() => parseRetiredSubdivisionMove(body));
      },
    );

    await t.test(
      "Replace: every prefix on the code moves, routed or not, and the record is bumped once",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64530);
        const other = await asn(a, 64531);
        // Nine on HK-NKT with no city or zipcode, six of them routed.
        const nine: string[] = [];
        for (let index = 1; index <= 9; index += 1)
          nine.push(
            await inHongKong(a, record, `100.65.${index}.0/24`, index <= 6, "NKT"),
          );
        const onKkc = await inHongKong(a, record, "100.65.20.0/24", true, "KKC");
        // The same code in the owner's other record, and in another account.
        await inHongKong(a, other, "100.65.30.0/24", true, "NKT");
        await inHongKong(b, asnB, "100.65.40.0/24", true, "NKT");
        const before = await snapshot(record);
        const otherBefore = await snapshot(other);
        const theirsBefore = await snapshot(asnB);

        const response = await move(record, toKwaiTsing, {
          token: sessionA.token,
        });
        assert.equal(response.status, 200);
        noStore(response);
        // Bare prefixes: no city or zipcode moves, and no other record.
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Prefixes moved.",
          data: answer({ moved: 9 }),
        });
        for (const id of nine)
          assert.deepEqual(await stored(id), {
            countryCode: "HK",
            subdivisionCode: "KI",
            cityId: null,
            zipcodeId: null,
          });
        const after = await snapshot(record);
        // One bump for the nine, as one location edit makes.
        assert.deepEqual(after.counters, {
          revision: before.counters.revision + 1,
          input_revision: before.counters.input_revision + 1,
        });
        // Only the subdivision and the write time moved, and only on the nine;
        // the route state stays as it was.
        for (const [index, row] of after.prefixes.entries()) {
          const was = before.prefixes[index];
          assert.equal(row.id, was.id);
          assert.equal(row.route_active, was.route_active);
          assert.equal(row.city_id, null);
          if (nine.includes(row.id)) {
            assert.equal(was.subdivision_code, "NKT");
            assert.equal(row.subdivision_code, "KI");
            assert.ok(row.updated_at > was.updated_at, row.id);
          } else assert.deepEqual(row, was);
        }
        assert.equal((await stored(onKkc)).subdivisionCode, "KKC");
        // Another record of the owner and another account are untouched.
        assert.deepEqual(await snapshot(other), otherBefore);
        assert.deepEqual(await snapshot(asnB), theirsBefore);
        // The list marks none of the record's prefixes any more.
        const listed = (
          await (
            await handlers.list(get(sessionA.token, listPath(record)), record)
          ).json()
        ).data.prefixes as { subdivisionRetired: boolean }[];
        assert.equal(listed.length, 10);
        assert.ok(listed.every((row) => !row.subdivisionRetired));
        // Nothing is left on the code: a second save moves nothing and does
        // not bump the record.
        const again = await move(record, toKwaiTsing, {
          token: sessionA.token,
        });
        assert.equal(again.status, 200);
        assert.deepEqual((await again.json()).data, answer());
        assert.deepEqual(await snapshot(record), after);
      },
    );

    await t.test(
      "Clear: no subdivision keeps the country or region",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64532);
        const nine: string[] = [];
        for (let index = 1; index <= 9; index += 1)
          nine.push(
            await inHongKong(a, record, `100.66.${index}.0/24`, index !== 9, "NKT"),
          );
        const before = await snapshot(record);
        const response = await move(
          record,
          { countryCode: "HK", from: "NKT", to: null },
          { token: sessionA.token },
        );
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).data, answer({ moved: 9 }));
        for (const id of nine)
          assert.deepEqual(await stored(id), {
            countryCode: "HK",
            subdivisionCode: null,
            cityId: null,
            zipcodeId: null,
          });
        assert.deepEqual((await snapshot(record)).counters, {
          revision: before.counters.revision + 1,
          input_revision: before.counters.input_revision + 1,
        });
      },
    );

    await t.test(
      "City, cleared: the prefixes and their private city lose the subdivision (AC1)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64560);
        // Production's record: 42 prefixes on HK-NKT, every one on the
        // private city "Ha Kwai Chung", registered in HK-NKT, no zipcode. The
        // city came from the legacy import, so its map row goes with it.
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        const run = (
          await admin.query(
            "INSERT INTO migration_runs (source_sha256) VALUES (repeat('b', 64)) RETURNING id",
          )
        ).rows[0].id as string;
        await admin.query(
          `INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id)
           VALUES ('Cities', 7, $1, $2, $3)`,
          [o.id, haKwaiChung, run],
        );
        const all: string[] = [];
        for (let index = 1; index <= 42; index += 1)
          all.push(
            await inHongKong(
              o.id,
              record,
              `100.80.${index}.0/24`,
              index <= 40,
              "NKT",
              { cityId: haKwaiChung },
            ),
          );
        const before = await everything(o.id);
        const response = await move(record, clearNkt, { token: o.token });
        assert.equal(response.status, 200);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: 0,
          message: "Prefixes moved.",
          data: answer({ moved: 42, cities: 1 }),
        });
        const after = await everything(o.id);
        // One city, as it was stored, in Hong Kong with no subdivision: a new
        // row, the old one and its map row gone.
        assert.equal(after.cities.length, 1);
        const [moved] = after.cities;
        assert.notEqual(moved.id, haKwaiChung);
        assert.deepEqual(place(moved), {
          country: "HK",
          subdivision: null,
          name: "Ha Kwai Chung",
        });
        assert.deepEqual(after.legacy, []);
        assert.deepEqual(after.zipcodes, []);
        for (const id of all)
          assert.deepEqual(await stored(id), {
            countryCode: "HK",
            subdivisionCode: null,
            cityId: moved.id,
            zipcodeId: null,
          });
        // The route state stays; every one of the 42 was written; the record
        // is bumped once.
        for (const [index, row] of after.prefixes.entries()) {
          const was = before.prefixes[index];
          assert.equal(row.id, was.id);
          assert.equal(row.route_active, was.route_active);
          assert.ok(row.updated_at > was.updated_at, row.id);
        }
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        // One audit for the deleted city, by id only.
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: { asnId: record, cityIds: [haKwaiChung], zipcodeIds: [] },
          },
        ]);
        // No mark is left on the record.
        const listed = (
          await (
            await handlers.list(get(o.token, listPath(record)), record)
          ).json()
        ).data.prefixes as { subdivisionRetired: boolean }[];
        assert.equal(listed.length, 42);
        assert.ok(listed.every((row) => !row.subdivisionRetired));
        // Nothing is on the code any more (AC7): a second save moves nothing,
        // bumps nothing and writes nothing, the audit trail included.
        const again = await move(record, clearNkt, { token: o.token });
        assert.equal(again.status, 200);
        assert.deepEqual((await again.json()).data, answer());
        assert.deepEqual(await everything(o.id), after);
      },
    );

    await t.test(
      "City and zipcode to KI: the entries move with their prefixes (AC2, AC3)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64561);
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", haKwaiChung, "999077");
        const loose = await zipcode(o.id, "HK", "NKT", null, "999078");
        const withBoth = await inHongKong(
          o.id,
          record,
          "100.81.1.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung, zipcodeId: inCity },
        );
        const withZipcode = await inHongKong(
          o.id,
          record,
          "100.81.2.0/24",
          false,
          "NKT",
          { zipcodeId: loose },
        );
        const bare = await inHongKong(
          o.id,
          record,
          "100.81.3.0/24",
          true,
          "NKT",
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({ moved: 3, cities: 1, zipcodes: 2 }),
        );
        const after = await everything(o.id);
        // Each entry is a new row in KI, spelled as it was; the old ones are
        // gone. Nothing is written with the retired code.
        assert.deepEqual(after.cities.map(place), [
          { country: "HK", subdivision: "KI", name: "Ha Kwai Chung" },
        ]);
        const newCity = after.cities[0].id as string;
        const zips = Object.fromEntries(
          after.zipcodes.map((row) => [row.code as string, row]),
        );
        assert.deepEqual(Object.keys(zips).sort(), ["999077", "999078"]);
        assert.deepEqual(place(zips["999077"]), {
          country: "HK",
          subdivision: "KI",
          code: "999077",
        });
        assert.equal(zips["999077"].city_id, newCity);
        assert.deepEqual(place(zips["999078"]), {
          country: "HK",
          subdivision: "KI",
          code: "999078",
        });
        assert.equal(zips["999078"].city_id, null);
        for (const old of [haKwaiChung, inCity, loose])
          assert.ok(
            ![newCity, zips["999077"].id, zips["999078"].id].includes(old),
          );
        assert.deepEqual(await stored(withBoth), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: newCity,
          zipcodeId: zips["999077"].id,
        });
        assert.deepEqual(await stored(withZipcode), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: zips["999078"].id,
        });
        assert.deepEqual(await stored(bare), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: null,
        });
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [haKwaiChung],
              zipcodeIds: [inCity, loose].sort(),
            },
          },
        ]);
      },
    );

    await t.test(
      "Other records: the owner's prefixes on the moving entries move too, each record bumped once (AC4)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64562);
        const second = await asn(o.id, 64563);
        const third = await asn(o.id, 64564);
        const untouched = await asn(o.id, 64565);
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", haKwaiChung, "999077");
        const loose = await zipcode(o.id, "HK", "NKT", null, "999078");
        // This record: one on the city, one on the city-less zipcode.
        const mine = [
          await inHongKong(o.id, record, "100.82.1.0/24", true, "NKT", {
            cityId: haKwaiChung,
          }),
          await inHongKong(o.id, record, "100.82.2.0/24", true, "NKT", {
            zipcodeId: loose,
          }),
        ];
        // The second record: one on the city with its zipcode, one on the
        // city, one on the city-less zipcode; the third: one on the city.
        const onCity = await inHongKong(
          o.id,
          second,
          "100.82.10.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung, zipcodeId: inCity },
        );
        const onLoose = await inHongKong(
          o.id,
          second,
          "100.82.12.0/24",
          true,
          "NKT",
          { zipcodeId: loose },
        );
        const elsewhere = [
          onCity,
          await inHongKong(o.id, second, "100.82.11.0/24", false, "NKT", {
            cityId: haKwaiChung,
          }),
          onLoose,
          await inHongKong(o.id, third, "100.82.20.0/24", true, "NKT", {
            cityId: haKwaiChung,
          }),
        ];
        // They stay: a bare prefix of the second record on the code, and the
        // untouched record's on the code and on KKC.
        const stays = [
          await inHongKong(o.id, second, "100.82.13.0/24", true, "NKT"),
          await inHongKong(o.id, untouched, "100.82.30.0/24", true, "NKT"),
          await inHongKong(o.id, untouched, "100.82.31.0/24", true, "KKC"),
        ];
        // Another account's same-named city and zipcode, on the same code.
        const other = await owner();
        const otherRecord = await asn(other.id, 64562);
        const theirCity = await city(other.id, "HK", "NKT", "Ha Kwai Chung");
        const theirZip = await zipcode(
          other.id,
          "HK",
          "NKT",
          theirCity,
          "999077",
        );
        await inHongKong(other.id, otherRecord, "100.82.1.0/24", true, "NKT", {
          cityId: theirCity,
          zipcodeId: theirZip,
        });
        const before = await everything(o.id);
        const theirsBefore = await everything(other.id);

        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({
            moved: 6,
            cities: 1,
            zipcodes: 2,
            elsewhere: 4,
            elsewhereRecords: 2,
          }),
        );
        const after = await everything(o.id);
        const newCity = after.cities[0].id as string;
        assert.deepEqual(after.cities.map(place), [
          { country: "HK", subdivision: "KI", name: "Ha Kwai Chung" },
        ]);
        const zips = Object.fromEntries(
          after.zipcodes.map((row) => [row.code as string, row.id as string]),
        );
        for (const id of [...mine, ...elsewhere])
          assert.equal((await stored(id)).subdivisionCode, "KI", id);
        assert.deepEqual(await stored(onCity), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: newCity,
          zipcodeId: zips["999077"],
        });
        assert.deepEqual(await stored(onLoose), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: zips["999078"],
        });
        for (const id of stays)
          assert.deepEqual(
            after.prefixes.find((row) => row.id === id),
            before.prefixes.find((row) => row.id === id),
          );
        // This record and the two others it reached once each; the
        // untouched record not at all; the other account not at all.
        assert.deepEqual(
          after.records,
          bumpedOnce(before, [record, second, third]),
        );
        assert.deepEqual(await everything(other.id), theirsBefore);
      },
    );

    await t.test(
      "Merge: a same-named city and same-code zipcode in the target take the moved ones in (AC5)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64566);
        // Already in KI, spelled their own way.
        const existing = await city(o.id, "HK", "KI", "ha kwai chung");
        const existingZip = await zipcode(o.id, "HK", "KI", existing, "999077");
        const existingTsingYi = await city(o.id, "HK", "KI", "TSING YI");
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", haKwaiChung, "999077");
        const tsingYi = await city(o.id, "HK", "NKT", "Tsing Yi");
        const withBoth = await inHongKong(
          o.id,
          record,
          "100.83.1.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung, zipcodeId: inCity },
        );
        const withCity = await inHongKong(
          o.id,
          record,
          "100.83.2.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung },
        );
        const onTsingYi = await inHongKong(
          o.id,
          record,
          "100.83.3.0/24",
          false,
          "NKT",
          { cityId: tsingYi },
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        // The moved ones as they were stored: cities first, then zipcodes,
        // each named by its old city (ticket 4).
        assert.deepEqual(
          (await response.json()).data,
          answer({
            moved: 3,
            cities: 2,
            zipcodes: 1,
            merged: ["Ha Kwai Chung", "Tsing Yi", "999077 (Ha Kwai Chung)"],
          }),
        );
        assert.deepEqual(await stored(withBoth), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: existing,
          zipcodeId: existingZip,
        });
        assert.deepEqual(await stored(withCity), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: existing,
          zipcodeId: null,
        });
        assert.deepEqual(await stored(onTsingYi), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: existingTsingYi,
          zipcodeId: null,
        });
        // Only the existing rows are left, untouched; the old ones are gone
        // and nothing new was made.
        const after = await everything(o.id);
        assert.deepEqual(
          after.cities,
          before.cities.filter((row) =>
            [existing, existingTsingYi].includes(row.id),
          ),
        );
        assert.deepEqual(
          after.zipcodes,
          before.zipcodes.filter((row) => row.id === existingZip),
        );
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [haKwaiChung, tsingYi].sort(),
              zipcodeIds: [inCity],
            },
          },
        ]);
      },
    );

    await t.test(
      "A soft-deleted record keeps the old city and zipcode, which then stay",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64567);
        const deleted = await asn(o.id, 64568);
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", haKwaiChung, "999077");
        const live = await inHongKong(
          o.id,
          record,
          "100.84.1.0/24",
          true,
          "NKT",
          {
            cityId: haKwaiChung,
            zipcodeId: inCity,
          },
        );
        const gone = await inHongKong(
          o.id,
          deleted,
          "100.84.1.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung, zipcodeId: inCity },
        );
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
          [deleted],
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({ moved: 1, cities: 1, zipcodes: 1 }),
        );
        const after = await everything(o.id);
        const newCity = after.cities.find((row) => row.id !== haKwaiChung);
        const newZip = after.zipcodes.find((row) => row.id !== inCity);
        assert.deepEqual(place(newCity!), {
          country: "HK",
          subdivision: "KI",
          name: "Ha Kwai Chung",
        });
        assert.deepEqual(place(newZip!), {
          country: "HK",
          subdivision: "KI",
          code: "999077",
        });
        assert.equal(newZip!.city_id, newCity!.id);
        assert.deepEqual(await stored(live), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: newCity!.id,
          zipcodeId: newZip!.id,
        });
        // The deleted record's prefix keeps them, so the old rows stay as
        // they were, and nothing is deleted or audited.
        assert.deepEqual(
          after.prefixes.find((row) => row.id === gone),
          before.prefixes.find((row) => row.id === gone),
        );
        assert.deepEqual(
          after.cities.find((row) => row.id === haKwaiChung),
          before.cities.find((row) => row.id === haKwaiChung),
        );
        assert.deepEqual(
          after.zipcodes.find((row) => row.id === inCity),
          before.zipcodes.find((row) => row.id === inCity),
        );
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), []);
      },
    );

    await t.test(
      "An idle zipcode under a moving city moves with it; other entries on the code stay",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64569);
        const haKwaiChung = await city(o.id, "HK", "NKT", "Ha Kwai Chung");
        // No prefix uses it, but it is registered under the moving city.
        const idle = await zipcode(o.id, "HK", "NKT", haKwaiChung, "999077");
        // On the code too, but neither used by a moving prefix nor under a
        // moving city: they stay, marked, for the owner to delete.
        const loose = await zipcode(o.id, "HK", "NKT", null, "999078");
        const kwaiFong = await city(o.id, "HK", "NKT", "Kwai Fong");
        const kwaiFongZip = await zipcode(
          o.id,
          "HK",
          "NKT",
          kwaiFong,
          "999079",
        );
        const onCity = await inHongKong(
          o.id,
          record,
          "100.85.1.0/24",
          true,
          "NKT",
          { cityId: haKwaiChung },
        );
        const before = await everything(o.id);
        const response = await move(record, clearNkt, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({ moved: 1, cities: 1, zipcodes: 1 }),
        );
        const after = await everything(o.id);
        const stayed = [loose, kwaiFong, kwaiFongZip];
        const newCity = after.cities.find((row) => !stayed.includes(row.id));
        const newZip = after.zipcodes.find((row) => !stayed.includes(row.id));
        assert.deepEqual(place(newCity!), {
          country: "HK",
          subdivision: null,
          name: "Ha Kwai Chung",
        });
        assert.deepEqual(place(newZip!), {
          country: "HK",
          subdivision: null,
          code: "999077",
        });
        assert.equal(newZip!.city_id, newCity!.id);
        assert.deepEqual(await stored(onCity), {
          countryCode: "HK",
          subdivisionCode: null,
          cityId: newCity!.id,
          zipcodeId: null,
        });
        assert.deepEqual(
          after.cities.filter((row) => row.id !== newCity!.id),
          before.cities.filter((row) => row.id === kwaiFong),
        );
        assert.deepEqual(
          after.zipcodes.filter((row) => row.id !== newZip!.id),
          before.zipcodes.filter((row) =>
            [loose, kwaiFongZip].includes(row.id),
          ),
        );
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [haKwaiChung],
              zipcodeIds: [idle],
            },
          },
        ]);
      },
    );

    await t.test(
      "A fault after the first write rolls the whole move back (AC6)",
      { timeout: 30_000 },
      async (sub) => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64570);
        await inHongKong(o.id, record, "100.86.1.0/24", true, "NKT");
        await withEntries(o.id, record, 64571);
        const second = (
          await admin.query(
            "SELECT id FROM user_asns WHERE user_id = $1 AND as_number = 64571",
            [o.id],
          )
        ).rows[0].id as string;
        const before = await everything(o.id);
        // The other record's bump is the move's last write: every city,
        // zipcode, prefix and this record's counters are written by then.
        const logged = sub.mock.method(console, "error", () => undefined);
        await admin.query(
          `ALTER TABLE user_asns ADD CONSTRAINT replace_fault
             CHECK (id <> '${second}'::uuid) NOT VALID`,
        );
        try {
          const response = await move(record, toKwaiTsing, { token: o.token });
          assert.equal(response.status, 503);
          noStore(response);
          assert.equal((await response.json()).code, "unavailable");
          assert.deepEqual(
            logged.mock.calls.map((call) => call.arguments),
            [["[catalog] request failed (23514)"]],
          );
        } finally {
          await admin.query(
            "ALTER TABLE user_asns DROP CONSTRAINT replace_fault",
          );
        }
        assert.deepEqual(await everything(o.id), before);
        // Without the fault the same save runs.
        const again = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(again.status, 200);
        assert.deepEqual(
          (await again.json()).data,
          answer({
            moved: 3,
            cities: 1,
            zipcodes: 1,
            elsewhere: 1,
            elsewhereRecords: 1,
          }),
        );
      },
    );

    /*
     * Ticket 4 (review of Replace…, 2026-12-10): a zipcode only a deleted
     * record still uses stays where it is, a merged zipcode is named by its
     * old city, the other merges and moves the tests had not reached, and
     * two guards that only an injected fault can reach: the record's
     * prefixes gone from the code once locked, and an update that misses a
     * locked prefix.
     */
    await t.test(
      "A zipcode only a deleted record's prefix uses stays under its old city, neither copied nor counted (ticket 4, AC5)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64572);
        const deleted = await asn(o.id, 64573);
        const kwaiChung = await city(o.id, "HK", "NKT", "Kwai Chung");
        // Held by the deleted record's prefix, and by nothing else.
        const held = await zipcode(o.id, "HK", "NKT", kwaiChung, "999077");
        // No prefix at all: it still moves with its city (owner's decision,
        // 2026-12-10).
        const idle = await zipcode(o.id, "HK", "NKT", kwaiChung, "999078");
        const live = await inHongKong(
          o.id,
          record,
          "100.87.1.0/24",
          true,
          "NKT",
          { cityId: kwaiChung },
        );
        const gone = await inHongKong(
          o.id,
          deleted,
          "100.87.2.0/24",
          true,
          "NKT",
          { cityId: kwaiChung, zipcodeId: held },
        );
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
          [deleted],
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        // The city and the idle zipcode; the held one is not counted.
        assert.deepEqual(
          (await response.json()).data,
          answer({ moved: 1, cities: 1, zipcodes: 1 }),
        );
        const after = await everything(o.id);
        const newCity = after.cities.find((row) => row.id !== kwaiChung);
        assert.deepEqual(place(newCity!), {
          country: "HK",
          subdivision: "KI",
          name: "Kwai Chung",
        });
        // In KI, only the idle zipcode's new row, under the new city.
        const made = after.zipcodes.filter((row) => row.id !== held);
        assert.equal(made.length, 1);
        assert.deepEqual(place(made[0]), {
          country: "HK",
          subdivision: "KI",
          code: "999078",
        });
        assert.equal(made[0].city_id, newCity!.id);
        assert.deepEqual(await stored(live), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: newCity!.id,
          zipcodeId: null,
        });
        // The held zipcode stays under the old city, which stays for the
        // deleted record's prefix, as that prefix does.
        for (const [rows, id] of [
          ["zipcodes", held],
          ["cities", kwaiChung],
          ["prefixes", gone],
        ] as const)
          assert.deepEqual(
            after[rows].find((row) => row.id === id),
            before[rows].find((row) => row.id === id),
            rows,
          );
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        // Only the idle zipcode's old row went.
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: { asnId: record, cityIds: [], zipcodeIds: [idle] },
          },
        ]);
      },
    );

    await t.test(
      "A merged zipcode is named by its old city, one of no city by its code (ticket 4, AC6)",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64574);
        // Already in KI, spelled their own way: Kwai Chung with its 999077,
        // and a 999077 of no city.
        const existing = await city(o.id, "HK", "KI", "KWAI CHUNG");
        const existingInCity = await zipcode(
          o.id,
          "HK",
          "KI",
          existing,
          "999077",
        );
        const existingLoose = await zipcode(o.id, "HK", "KI", null, "999077");
        const kwaiChung = await city(o.id, "HK", "NKT", "Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", kwaiChung, "999077");
        const loose = await zipcode(o.id, "HK", "NKT", null, "999077");
        const onCity = await inHongKong(
          o.id,
          record,
          "100.88.1.0/24",
          true,
          "NKT",
          { cityId: kwaiChung, zipcodeId: inCity },
        );
        const onLoose = await inHongKong(
          o.id,
          record,
          "100.88.2.0/24",
          true,
          "NKT",
          { zipcodeId: loose },
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        // Cities first, then zipcodes, each sorted by the text shown; the
        // city in brackets is the old one, as it was stored.
        const data = (await response.json()).data;
        assert.deepEqual(
          data,
          answer({
            moved: 2,
            cities: 1,
            zipcodes: 2,
            merged: ["Kwai Chung", "999077", "999077 (Kwai Chung)"],
          }),
        );
        assert.equal(
          retiredMoveResultMessage(data, "Kwai Tsing (KI)"),
          "Moved 2 prefixes, 1 city and 2 zipcodes to Kwai Tsing (KI). Kwai Chung, 999077 and 999077 (Kwai Chung) were merged into the existing ones.",
        );
        assert.deepEqual(await stored(onCity), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: existing,
          zipcodeId: existingInCity,
        });
        assert.deepEqual(await stored(onLoose), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: existingLoose,
        });
        const after = await everything(o.id);
        assert.deepEqual(
          after.cities,
          before.cities.filter((row) => row.id === existing),
        );
        assert.deepEqual(
          after.zipcodes,
          before.zipcodes.filter((row) =>
            [existingInCity, existingLoose].includes(row.id),
          ),
        );
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [kwaiChung],
              zipcodeIds: [inCity, loose].sort(),
            },
          },
        ]);
      },
    );

    await t.test(
      "Clear: a same-named city and same-code zipcode with no subdivision take the moved ones in",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64575);
        // Already in Hong Kong with no subdivision.
        const existing = await city(o.id, "HK", null, "kwai chung");
        const existingZip = await zipcode(o.id, "HK", null, existing, "999077");
        const kwaiChung = await city(o.id, "HK", "NKT", "Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", kwaiChung, "999077");
        const onBoth = await inHongKong(
          o.id,
          record,
          "100.89.1.0/24",
          true,
          "NKT",
          { cityId: kwaiChung, zipcodeId: inCity },
        );
        const before = await everything(o.id);
        const response = await move(record, clearNkt, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({
            moved: 1,
            cities: 1,
            zipcodes: 1,
            merged: ["Kwai Chung", "999077 (Kwai Chung)"],
          }),
        );
        assert.deepEqual(await stored(onBoth), {
          countryCode: "HK",
          subdivisionCode: null,
          cityId: existing,
          zipcodeId: existingZip,
        });
        const after = await everything(o.id);
        assert.deepEqual(
          after.cities,
          before.cities.filter((row) => row.id === existing),
        );
        assert.deepEqual(
          after.zipcodes,
          before.zipcodes.filter((row) => row.id === existingZip),
        );
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [kwaiChung],
              zipcodeIds: [inCity],
            },
          },
        ]);
      },
    );

    await t.test(
      "A zipcode of no city and one spelled in another case merge too",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64576);
        const existing = await city(o.id, "HK", "KI", "TSING YI");
        const existingInCity = await zipcode(
          o.id,
          "HK",
          "KI",
          existing,
          "SW1A 1AA",
        );
        const existingLoose = await zipcode(o.id, "HK", "KI", null, "999078");
        const tsingYi = await city(o.id, "HK", "NKT", "Tsing Yi");
        const inCity = await zipcode(o.id, "HK", "NKT", tsingYi, "sw1a 1aa");
        const loose = await zipcode(o.id, "HK", "NKT", null, "999078");
        const onCity = await inHongKong(
          o.id,
          record,
          "100.90.1.0/24",
          true,
          "NKT",
          { cityId: tsingYi, zipcodeId: inCity },
        );
        const onLoose = await inHongKong(
          o.id,
          record,
          "100.90.2.0/24",
          false,
          "NKT",
          { zipcodeId: loose },
        );
        const before = await everything(o.id);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        // Each as it was stored, its city's name too.
        assert.deepEqual(
          (await response.json()).data,
          answer({
            moved: 2,
            cities: 1,
            zipcodes: 2,
            merged: ["Tsing Yi", "999078", "sw1a 1aa (Tsing Yi)"],
          }),
        );
        assert.deepEqual(await stored(onCity), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: existing,
          zipcodeId: existingInCity,
        });
        assert.deepEqual(await stored(onLoose), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: existingLoose,
        });
        const after = await everything(o.id);
        assert.deepEqual(
          after.cities,
          before.cities.filter((row) => row.id === existing),
        );
        assert.deepEqual(
          after.zipcodes,
          before.zipcodes.filter((row) =>
            [existingInCity, existingLoose].includes(row.id),
          ),
        );
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: {
              asnId: record,
              cityIds: [tsingYi],
              zipcodeIds: [inCity, loose].sort(),
            },
          },
        ]);
      },
    );

    await t.test(
      "Only a zipcode of no city moves: a new row, the old one and its map row gone, audited by id",
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64577);
        // From the legacy import, so its map row goes with it.
        const loose = await zipcode(o.id, "HK", "NKT", null, "999077");
        const run = (
          await admin.query(
            "INSERT INTO migration_runs (source_sha256) VALUES (repeat('c', 64)) RETURNING id",
          )
        ).rows[0].id as string;
        await admin.query(
          `INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id)
           VALUES ('Zipcodes', 11, $1, $2, $3)`,
          [o.id, loose, run],
        );
        const bare = await inHongKong(
          o.id,
          record,
          "100.91.1.0/24",
          true,
          "NKT",
        );
        const onLoose = await inHongKong(
          o.id,
          record,
          "100.91.2.0/24",
          true,
          "NKT",
          { zipcodeId: loose },
        );
        const before = await everything(o.id);
        assert.equal(before.legacy.length, 1);
        const response = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(response.status, 200);
        assert.deepEqual(
          (await response.json()).data,
          answer({ moved: 2, zipcodes: 1 }),
        );
        const after = await everything(o.id);
        assert.deepEqual(after.cities, []);
        assert.equal(after.zipcodes.length, 1);
        const [moved] = after.zipcodes;
        assert.notEqual(moved.id, loose);
        assert.deepEqual(place(moved), {
          country: "HK",
          subdivision: "KI",
          code: "999077",
        });
        assert.equal(moved.city_id, null);
        assert.deepEqual(await stored(onLoose), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: moved.id,
        });
        assert.deepEqual(await stored(bare), {
          countryCode: "HK",
          subdivisionCode: "KI",
          cityId: null,
          zipcodeId: null,
        });
        assert.deepEqual(after.legacy, []);
        assert.deepEqual(after.records, bumpedOnce(before, [record]));
        assert.deepEqual(auditsSince(before, after), [
          {
            action: "replace_delete_locations",
            metadata: { asnId: record, cityIds: [], zipcodeIds: [loose] },
          },
        ]);
      },
    );

    // Resolves once another backend waits on a lock `pid` holds. `admin` asks
    // outside any transaction, so every look sees the live activity.
    async function blockedBy(pid: number): Promise<void> {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const { rows } = await admin.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [pid],
        );
        if (rows[0].n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Nothing waited for the held rows.");
    }

    await t.test(
      "Gone once locked: the record's prefixes left the code while the move waited for them, so nothing changes (ticket 4, AC7)",
      { timeout: 30_000 },
      async () => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64578);
        const other = await asn(o.id, 64579);
        const kwaiChung = await city(o.id, "HK", "NKT", "Kwai Chung");
        const inCity = await zipcode(o.id, "HK", "NKT", kwaiChung, "999077");
        const mine = [
          await inHongKong(o.id, record, "100.92.1.0/24", true, "NKT", {
            cityId: kwaiChung,
            zipcodeId: inCity,
          }),
          await inHongKong(o.id, record, "100.92.2.0/24", false, "NKT"),
        ];
        // Another live record on the same city and zipcode: its prefix is
        // locked with the record's, and would move with them.
        await inHongKong(o.id, other, "100.92.3.0/24", true, "NKT", {
          cityId: kwaiChung,
          zipcodeId: inCity,
        });
        const before = await everything(o.id);
        // A second connection holds the record's prefixes: the move reads
        // them on the code, locks the other record, then waits for them.
        // Meanwhile they leave the code, and the city and zipcode on it.
        const holder = await pool!.connect();
        let committed = false;
        let response: Response;
        try {
          await holder.query("BEGIN");
          await holder.query(
            "SELECT id FROM prefixes WHERE user_asn_id = $1 ORDER BY id FOR UPDATE",
            [record],
          );
          const pid = (await holder.query("SELECT pg_backend_pid() AS pid"))
            .rows[0].pid as number;
          const pending = move(record, toKwaiTsing, { token: o.token });
          await blockedBy(pid);
          await holder.query(
            `UPDATE prefixes
                SET subdivision_code = 'KKC', city_id = NULL, zipcode_id = NULL
              WHERE id = ANY($1::uuid[])`,
            [mine],
          );
          await holder.query("COMMIT");
          committed = true;
          response = await pending;
        } finally {
          if (!committed) await holder.query("ROLLBACK");
          holder.release();
        }
        assert.equal(response.status, 200);
        const data = (await response.json()).data;
        assert.deepEqual(data, answer());
        assert.equal(
          retiredMoveResultMessage(data, "Kwai Tsing (KI)"),
          "No prefix is on that subdivision any more. Nothing changed.",
        );
        // Only the holder's change: the other record's prefix, the city and
        // the zipcode, every counter (the other record's too) and the audit
        // trail are as they were.
        assert.deepEqual(await everything(o.id), {
          ...before,
          prefixes: before.prefixes.map((row) =>
            mine.includes(row.id)
              ? {
                  ...row,
                  subdivision_code: "KKC",
                  city_id: null,
                  zipcode_id: null,
                }
              : row,
          ),
        });
      },
    );

    await t.test(
      "An update that misses a locked prefix rolls the whole move back (ticket 4, AC8)",
      { timeout: 30_000 },
      async (sub) => {
        await retiredHongKong();
        const o = await owner();
        const record = await asn(o.id, 64580);
        const skipped = await inHongKong(
          o.id,
          record,
          "100.93.1.0/24",
          true,
          "NKT",
        );
        await withEntries(o.id, record, 64581);
        const before = await everything(o.id);
        const logged = sub.mock.method(console, "error", () => undefined);
        // The injected fault: the update leaves one locked prefix as it was.
        await admin.query(
          `CREATE FUNCTION replace_skip() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             IF OLD.id = '${skipped}'::uuid THEN RETURN NULL; END IF;
             RETURN NEW;
           END $$`,
        );
        await admin.query(
          "CREATE TRIGGER replace_skip BEFORE UPDATE ON prefixes FOR EACH ROW EXECUTE FUNCTION replace_skip()",
        );
        try {
          const response = await move(record, toKwaiTsing, { token: o.token });
          assert.equal(response.status, 503);
          noStore(response);
          assert.equal((await response.json()).code, "unavailable");
          assert.deepEqual(
            logged.mock.calls.map((call) => call.arguments),
            [["[catalog] request failed (Error)"]],
          );
        } finally {
          await admin.query("DROP TRIGGER replace_skip ON prefixes");
          await admin.query("DROP FUNCTION replace_skip()");
        }
        assert.deepEqual(await everything(o.id), before);
        // Without the fault the same save runs.
        const again = await move(record, toKwaiTsing, { token: o.token });
        assert.equal(again.status, 200);
        assert.deepEqual(
          (await again.json()).data,
          answer({
            moved: 3,
            cities: 1,
            zipcodes: 1,
            elsewhere: 1,
            elsewhereRecords: 1,
          }),
        );
      },
    );

    await t.test(
      "Retired target: the retired refusal, and nothing changes",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64535);
        await inHongKong(a, record, "100.69.1.0/24", true, "NKT");
        await inHongKong(a, record, "100.69.2.0/24", false, "NKT");
        await withEntries(a, record, 64635);
        const before = await everything(a);
        const response = await move(
          record,
          { countryCode: "HK", from: "NKT", to: "NIS" },
          { token: sessionA.token },
        );
        assert.equal(response.status, 400);
        noStore(response);
        assert.deepEqual(await response.json(), {
          code: "invalid_request",
          reason: "retired_code",
          message: locationRetiredMessage,
        });
        assert.deepEqual(await everything(a), before);
      },
    );

    await t.test(
      "Retired country or region: the retired refusal, and nothing changes",
      async () => {
        // The whole of AN retired, SM in it too, and a city with its zipcode
        // made there while both were valid: a move would write new ones with
        // the retired country or region, so it is refused like a retired
        // target, whichever `to` it names.
        await admin.query(
          `INSERT INTO countries (code, name, retired_at) VALUES
             ('AN', 'Netherlands Antilles', clock_timestamp())
           ON CONFLICT (code) DO UPDATE
             SET retired_at = coalesce(countries.retired_at, clock_timestamp())`,
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name) VALUES
             ('AN', 'SM', 'Sint Maarten'),
             ('AN', 'BO', 'Bonaire')
           ON CONFLICT DO NOTHING`,
        );
        await admin.query(
          `UPDATE subdivisions
              SET retired_at = CASE WHEN code = 'SM'
                                    THEN coalesce(retired_at, clock_timestamp()) END
            WHERE country_code = 'AN' AND code IN ('SM', 'BO')`,
        );
        const record = await asn(a, 64543);
        const other = await asn(a, 64643);
        const philipsburg = await city(a, "AN", "SM", "Philipsburg");
        const code = await zipcode(a, "AN", "SM", philipsburg, "99999");
        const onCity = await prefix(a, record, "100.76.1.0/24");
        const elsewhere = await prefix(a, other, "100.76.2.0/24");
        await admin.query(
          `UPDATE prefixes
              SET route_active = true, country_code = 'AN',
                  subdivision_code = 'SM', city_id = $2,
                  zipcode_id = CASE WHEN id = $3 THEN $4::uuid END
            WHERE id IN ($1, $3)`,
          [elsewhere, philipsburg, onCity, code],
        );
        const before = await everything(a);
        for (const to of ["BO", null]) {
          const response = await move(
            record,
            { countryCode: "AN", from: "SM", to },
            { token: sessionA.token },
          );
          assert.equal(response.status, 400, String(to));
          noStore(response);
          assert.deepEqual(await response.json(), {
            code: "invalid_request",
            reason: "retired_code",
            message: locationRetiredMessage,
          });
        }
        assert.deepEqual(await everything(a), before);
      },
    );

    await t.test(
      "Wrong target: another country's, an unknown or the same code is a 400",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64536);
        await inHongKong(a, record, "100.70.1.0/24", true, "NKT");
        await withEntries(a, record, 64636);
        const before = await everything(a);
        for (const body of [
          // California is the United States', so Hong Kong has no `CA`.
          { countryCode: "HK", from: "NKT", to: "CA" },
          { countryCode: "HK", from: "NKT", to: "ZZZ" },
          { countryCode: "HK", from: "NKT", to: "NKT" },
          // An unknown retired code or country or region, and bad shapes.
          { countryCode: "HK", from: "ZZZ", to: "KI" },
          { countryCode: "ZZ", from: "NKT", to: "KI" },
          { countryCode: "HK", from: "NKT" },
          { ...toKwaiTsing, extra: true },
        ]) {
          const response = await move(record, body, { token: sessionA.token });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          // Only the retired refusal carries a reason.
          assert.deepEqual(
            await response.json(),
            { code: "invalid_request", message: retiredMoveInvalidMessage },
            JSON.stringify(body),
          );
        }
        assert.deepEqual(await everything(a), before);
      },
    );

    await t.test(
      "Restored meanwhile: a code that is not retired is a 409",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64537);
        await inHongKong(a, record, "100.71.1.0/24", true, "NKT");
        await inHongKong(a, record, "100.71.2.0/24", true, "KKC");
        await withEntries(a, record, 64637);
        const before = await everything(a);
        const refused = async (body: Record<string, unknown>) => {
          const response = await move(record, body, { token: sessionA.token });
          assert.equal(response.status, 409, JSON.stringify(body));
          noStore(response);
          assert.deepEqual(await response.json(), {
            code: "conflict",
            message: retiredMoveRestoredMessage,
          });
          assert.deepEqual(await everything(a), before);
        };
        // A sync restored HK-NKT after the page listed it as retired.
        await admin.query(
          "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'HK' AND code = 'NKT'",
        );
        try {
          await refused(toKwaiTsing);
          await refused({ countryCode: "HK", from: "NKT", to: null });
        } finally {
          await retiredHongKong();
        }
        // A code that was never retired answers the same way.
        await refused({ countryCode: "HK", from: "KKC", to: "KI" });
      },
    );

    await t.test(
      "Not owner or deleted: a 404 like every record route, and nothing changes",
      async () => {
        await retiredHongKong();
        const theirs = await asn(b, 64538);
        await inHongKong(b, theirs, "100.72.1.0/24", true, "NKT");
        await withEntries(b, theirs, 64638);
        const deleted = await asn(a, 64539);
        await inHongKong(a, deleted, "100.72.2.0/24", true, "NKT");
        await withEntries(a, deleted, 64639);
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
          [deleted],
        );
        const theirsBefore = await everything(b);
        const mineBefore = await everything(a);
        // The prefix list's 404, byte for byte.
        const listMiss = await (
          await handlers.list(get(sessionA.token, listPath(theirs)), theirs)
        ).text();
        assert.equal(JSON.parse(listMiss).code, "not_found");
        for (const target of [theirs, deleted, randomUUID()]) {
          const response = await move(target, toKwaiTsing, {
            token: sessionA.token,
          });
          assert.equal(response.status, 404);
          noStore(response);
          assert.equal(await response.text(), listMiss);
        }
        // The record is resolved before the body's codes are judged, so a
        // foreign record is a 404 whatever the body names.
        const foreignWrong = await move(
          theirs,
          { countryCode: "HK", from: "KKC", to: "NIS" },
          { token: sessionA.token },
        );
        assert.equal(foreignWrong.status, 404);
        assert.deepEqual(await everything(b), theirsBefore);
        assert.deepEqual(await everything(a), mineBefore);
        // A malformed record id is a 400, after authentication.
        for (const bad of ["not-a-uuid", theirs.toUpperCase(), ""]) {
          const response = await handlers.replaceRetiredSubdivision(
            post(bad, toKwaiTsing, { token: sessionA.token }),
            bad,
          );
          assert.equal(response.status, 400);
        }
        // The owner can move their own, which proves the 404s were ownership.
        const own = await move(theirs, toKwaiTsing, { token: sessionB.token });
        assert.equal(own.status, 200);
        assert.deepEqual(
          (await own.json()).data,
          answer({
            moved: 3,
            cities: 1,
            zipcodes: 1,
            elsewhere: 1,
            elsewhereRecords: 1,
          }),
        );
      },
    );

    await t.test(
      "Lock: a move waits for a dictionary apply to commit, then runs",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64540);
        const three: string[] = [];
        for (let index = 1; index <= 3; index += 1)
          three.push(
            await inHongKong(a, record, `100.73.${index}.0/24`, true, "NKT"),
          );
        const response = await waitsForApply(admin, () =>
          move(record, toKwaiTsing, { token: sessionA.token }),
        );
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).data, answer({ moved: 3 }));
        for (const id of three)
          assert.equal((await stored(id)).subdivisionCode, "KI");
      },
    );

    await t.test(
      "Lock: a move that outwaits the lock timeout is a redacted 503 and writes nothing",
      { timeout: 30_000 },
      async (sub) => {
        await retiredHongKong();
        const record = await asn(a, 64541);
        await inHongKong(a, record, "100.74.1.0/24", true, "NKT");
        await withEntries(a, record, 64641);
        const before = await everything(a);
        const logged = sub.mock.method(console, "error", () => undefined);
        await admin.query("BEGIN");
        try {
          await admin.query(dictionaryLockExclusive);
          const started = performance.now();
          const response = await move(record, toKwaiTsing, {
            token: sessionA.token,
          });
          const waited = performance.now() - started;
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.ok(!text.includes("lock timeout"));
          assert.equal(JSON.parse(text).code, "unavailable");
          assert.ok(waited >= 9_500, `gave up after ${Math.round(waited)} ms`);
          assert.deepEqual(
            logged.mock.calls.map((call) => call.arguments),
            [["[catalog] request failed (55P03)"]],
          );
        } finally {
          await admin.query("ROLLBACK");
        }
        assert.deepEqual(await everything(a), before);
      },
    );

    await t.test(
      "a move needs the exact origin, a session that may write, and bounded JSON",
      async () => {
        await retiredHongKong();
        const record = await asn(a, 64542);
        await inHongKong(a, record, "100.75.1.0/24", true, "NKT");
        await withEntries(a, record, 64642);
        const before = await everything(a);
        const expect = async (
          response: Response,
          status: number,
          code?: string,
        ) => {
          assert.equal(response.status, status);
          noStore(response);
          if (code) assert.equal((await response.json()).code, code);
        };
        for (const wrong of ["null", "https://catalog.example.evil"])
          await expect(
            await move(record, toKwaiTsing, {
              token: sessionA.token,
              origin: wrong,
            }),
            403,
            "origin_not_allowed",
          );
        // No cookie: 401 with the right origin, 403 first with a wrong one, and
        // 401 before any validation of the body.
        await expect(await move(record, toKwaiTsing), 401);
        await expect(
          await move(record, toKwaiTsing, { origin: "https://evil.example" }),
          403,
          "origin_not_allowed",
        );
        await expect(await move(record, { countryCode: "HK" }), 401);
        // A session that has not finished two-step may not write.
        const limited = await store.issueSession(
          a,
          "password_verified",
          fixture,
        );
        await expect(
          await move(record, toKwaiTsing, { token: limited.token }),
          403,
        );
        await expect(
          await move(record, toKwaiTsing, {
            token: sessionA.token,
            contentType: "text/plain",
          }),
          400,
        );
        await expect(
          await move(record, "{not json", { token: sessionA.token }),
          400,
        );
        await expect(
          await move(
            record,
            { ...toKwaiTsing, pad: "x".repeat(9000) },
            { token: sessionA.token },
          ),
          413,
          "body_too_large",
        );
        assert.deepEqual(await everything(a), before);
      },
    );

    await t.test(
      "two accounts annotating the same network stay independent",
      async () => {
        const mine = await stored(targetA);
        assert.equal(
          (
            await setLocation(
              asnB,
              targetB,
              { countryCode: "CA", subdivisionCode: "ON" },
              { token: sessionB.token },
            )
          ).status,
          200,
        );
        assert.deepEqual(await stored(targetA), mine);
        assert.deepEqual(await stored(targetB), {
          countryCode: "CA",
          subdivisionCode: "ON",
          cityId: null,
          zipcodeId: null,
        });
        // And the reverse direction, back to the shared dictionary values.
        assert.equal(
          (
            await setLocation(
              asnB,
              targetB,
              { countryCode: "US", subdivisionCode: "CA", cityId: cityB },
              { token: sessionB.token },
            )
          ).status,
          200,
        );
        assert.deepEqual(await stored(targetA), mine);
      },
    );

    await t.test(
      "limited, revoked, stale, disabled and anonymous sessions write nothing",
      async () => {
        const id = await user();
        const target = await asn(id, 64520);
        const prefixId = await prefix(id, target, "203.0.113.0/24");
        const myCity = await city(id, "US", "CA", "Owned");
        const session = await full(id);
        const initial = await setLocation(
          target,
          prefixId,
          { countryCode: "US", subdivisionCode: "CA" },
          { token: session.token },
        );
        assert.equal(initial.status, 200);

        const expectBlocked = async (
          token: string | undefined,
          status: number,
        ) => {
          const response = await setLocation(
            target,
            prefixId,
            { countryCode: "US", subdivisionCode: "NY", cityId: myCity },
            { token },
          );
          assert.equal(response.status, status);
          noStore(response);
          assert.deepEqual(await stored(prefixId), {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: null,
            zipcodeId: null,
          });
        };

        const limited = await store.issueSession(
          id,
          "password_verified",
          fixture,
        );
        await expectBlocked(limited.token, 403);

        assert.equal(await store.revokeCurrentSession(session.token), true);
        await expectBlocked(session.token, 401);

        const fresh = await full(id);
        await admin.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
          [id],
        );
        await expectBlocked(fresh.token, 401);

        const disabled = await full(id);
        await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
          id,
        ]);
        await expectBlocked(disabled.token, 401);
        await admin.query("UPDATE users SET status='active' WHERE id=$1", [id]);

        const deleted = await full(id);
        await admin.query(
          "UPDATE users SET deleted_at = clock_timestamp() WHERE id=$1",
          [id],
        );
        await expectBlocked(deleted.token, 401);
        await admin.query("UPDATE users SET deleted_at = NULL WHERE id=$1", [
          id,
        ]);

        // A malformed cookie is not a session.
        await expectBlocked("bad", 401);

        // No cookie at all: 401 with a correct Origin, 403 before the cookie
        // check when the Origin is wrong, so there is no validation oracle.
        const anonymous = await setLocation(
          target,
          prefixId,
          { countryCode: "US" },
          {},
        );
        assert.equal(anonymous.status, 401);
        noStore(anonymous);
        const anonymousWrongOrigin = await setLocation(
          target,
          prefixId,
          { countryCode: "US" },
          { origin: "https://evil.example" },
        );
        assert.equal(anonymousWrongOrigin.status, 403);
        assert.equal(
          (await anonymousWrongOrigin.json()).code,
          "origin_not_allowed",
        );
        // Authentication precedes validation: an anonymous caller with an
        // invalid body still gets 401, never a 400 shape oracle.
        assert.equal(
          (await setLocation(target, prefixId, { cityId: myCity }, {})).status,
          401,
        );
        assert.deepEqual(await stored(prefixId), {
          countryCode: "US",
          subdivisionCode: "CA",
          cityId: null,
          zipcodeId: null,
        });
      },
    );

    await t.test(
      "writes require the exact origin and bounded JSON",
      async () => {
        const id = await user();
        const target = await asn(id, 64521);
        const prefixId = await prefix(id, target, "203.0.113.128/25");
        const session = await full(id);
        for (const wrong of [
          "null",
          "https://catalog.example.evil",
          "http://catalog.example",
          "https://other.example",
        ]) {
          const response = await setLocation(
            target,
            prefixId,
            { countryCode: "US" },
            { token: session.token, origin: wrong },
          );
          assert.equal(response.status, 403, `origin ${wrong}`);
          noStore(response);
          assert.equal((await response.json()).code, "origin_not_allowed");
        }
        const missingOrigin = await handlers.setLocation(
          new Request(locationPath(target, prefixId), {
            method: "PUT",
            headers: {
              cookie: `geofeed_pg_session=${session.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ countryCode: "US" }),
          }),
          target,
          prefixId,
        );
        assert.equal(missingOrigin.status, 403);

        const wrongType = await setLocation(
          target,
          prefixId,
          { countryCode: "US" },
          { token: session.token, contentType: "text/plain" },
        );
        assert.equal(wrongType.status, 400);
        const notJson = await setLocation(target, prefixId, "{not json", {
          token: session.token,
        });
        assert.equal(notJson.status, 400);
        const oversized = await setLocation(
          target,
          prefixId,
          { countryCode: "US", pad: "x".repeat(9000) },
          { token: session.token },
        );
        assert.equal(oversized.status, 413);
        noStore(oversized);
        assert.equal((await oversized.json()).code, "body_too_large");
        assert.deepEqual(await stored(prefixId), noLocation);

        // The same write with the exact Origin succeeds, which proves the
        // rejections above were the gate and not the payload.
        assert.equal(
          (
            await setLocation(
              target,
              prefixId,
              { countryCode: "US" },
              { token: session.token },
            )
          ).status,
          200,
        );
      },
    );

    await t.test(
      "infrastructure faults are sanitized and uncached",
      async () => {
        // Connection acquisition fails: the pool is closed before the handler runs.
        const deadPool = createPostgresPool({
          ...config,
          searchPath: name,
        });
        await deadPool.end();
        const dead = prefixHandlers(() => ({
          prefixes: new PostgresPrefixes(new PostgresIdentityStore(deadPool)),
          origin,
        }));
        const deadList = await dead.list(
          get(sessionA.token, listPath(asnA)),
          asnA,
        );
        assert.equal(deadList.status, 503);
        noStore(deadList);
        assert.equal((await deadList.json()).code, "unavailable");
        const deadWrite = await dead.setLocation(
          put(asnA, targetA, fullLocation, { token: sessionA.token }),
          asnA,
          targetA,
        );
        assert.equal(deadWrite.status, 503);
        noStore(deadWrite);
        assert.equal((await deadWrite.json()).code, "unavailable");
        const deadMove = await dead.replaceRetiredSubdivision(
          post(asnA, toKwaiTsing, { token: sessionA.token }),
          asnA,
        );
        assert.equal(deadMove.status, 503);
        noStore(deadMove);
        assert.equal((await deadMove.json()).code, "unavailable");

        const broken = prefixHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        for (const response of [
          await broken.setLocation(
            put(asnA, targetA, fullLocation, { token: sessionA.token }),
            asnA,
            targetA,
          ),
          await broken.list(get(sessionA.token, listPath(asnA)), asnA),
          await broken.replaceRetiredSubdivision(
            post(asnA, toKwaiTsing, { token: sessionA.token }),
            asnA,
          ),
        ]) {
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.ok(!text.includes("secret"));
          assert.ok(!text.includes("postgres://"));
          assert.equal(JSON.parse(text).code, "unavailable");
        }
      },
    );
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    admin.release();
    await root.end();
  }
});
