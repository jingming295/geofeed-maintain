import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { copyFileSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  migrateConnection,
  migrationErrorMessage,
  quoteSchema,
} from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresLocations } from "../../src/infra/db/locations";
import { seedLocations } from "../../src/infra/db/location-seed";
import {
  locationTextMaxLength,
  parseCityInput,
  parseCountryCode,
  parseListFilter,
  parseSubdivisionCode,
  parseZipcodeInput,
} from "../../src/modules/catalog/domain/location";
import { locationHandlers } from "../../src/server/catalog/location-http";
import {
  duplicateCityCopy,
  duplicateZipcodeCopy,
  locationInvalidMessage,
  locationRetiredMessage,
} from "../../src/modules/catalog/messages";
import { fixture, invalid, noStore } from "./catalog-fixture";
import locations from "../../seed/locations.json";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const publicPath = (suffix: string) =>
  `https://catalog.example/api/locations/${suffix}`;
const managePath = (suffix: string) =>
  `https://catalog.example/api/manage/${suffix}`;

test(
  "PostgreSQL public dictionary and private locations",
  { timeout: 150_000 },
  async (t) => {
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
      const database = new PostgresLocations(store, pool);
      const handlers = locationHandlers(() => ({
        locations: database,
        origin,
      }));

      // Only the dictionary rows this suite needs; the full seed gets its own
      // schema in the idempotency test.
      await admin.query(
        "INSERT INTO countries VALUES ('US', 'United States'), ('CA', 'Canada')",
      );
      await admin.query(
        `INSERT INTO subdivisions (country_code, code, name) VALUES
           ('US', 'CA', 'California'),
           ('US', 'NY', 'New York'),
           ('CA', 'ON', 'Ontario')`,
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
      const get = (url: string, token?: string) =>
        new Request(
          url,
          token
            ? { headers: { cookie: `geofeed_pg_session=${token}` } }
            : undefined,
        );
      const post = (
        url: string,
        body: BodyInit | null,
        options: {
          token?: string;
          origin?: string;
          contentType?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          origin: options.origin ?? origin,
          "content-type": options.contentType ?? "application/json",
        };
        if (options.token)
          headers.cookie = `geofeed_pg_session=${options.token}`;
        return new Request(url, { method: "POST", headers, body });
      };
      const counted = async (table: "cities" | "zipcodes", id: string) =>
        Number(
          (
            await admin.query(
              `SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`,
              [id],
            )
          ).rows[0].n,
        );
      const addCity = (
        body: BodyInit | null,
        options?: Parameters<typeof post>[2],
      ) => handlers.addCity(post(managePath("cities"), body, options));
      const addZipcode = (
        body: BodyInit | null,
        options?: Parameters<typeof post>[2],
      ) => handlers.addZipcode(post(managePath("zipcodes"), body, options));
      const listCities = (token?: string) =>
        handlers.cities(get(managePath("cities"), token));
      const listZipcodes = (token?: string, query = "") =>
        handlers.zipcodes(get(managePath(`zipcodes${query}`), token));

      const a = await user();
      const b = await user();
      const sessionA = await full(a);
      const sessionB = await full(b);

      await t.test("normalization accepts only sanctioned shapes", () => {
        assert.equal(parseCountryCode(" us "), "US");
        assert.equal(parseCountryCode("Ca"), "CA");
        for (const value of [
          "USA",
          "U",
          "",
          "  ",
          "U1",
          "12",
          "ÜS",
          // Unicode upper-casing can expand one character into two ASCII
          // letters ("ß" -> "SS", "ﬁ" -> "FI"); the raw input must be ASCII.
          "ß",
          "ﬁ",
          1,
          null,
          undefined,
          ["US"],
        ])
          invalid(() => parseCountryCode(value));

        assert.equal(parseSubdivisionCode(" ca "), "ca");
        assert.equal(parseSubdivisionCode("07"), "07");
        for (const value of ["", "   ", 7, null, undefined])
          invalid(() => parseSubdivisionCode(value));
      });

      await t.test(
        "city and zipcode input allow only their declared fields",
        () => {
          assert.deepEqual(
            parseCityInput({ name: " Springfield ", countryCode: "us" }),
            {
              name: "Springfield",
              countryCode: "US",
              subdivisionCode: null,
            },
          );
          assert.deepEqual(
            parseCityInput({
              name: "Springfield",
              countryCode: "US",
              subdivisionCode: "CA",
            }),
            {
              name: "Springfield",
              countryCode: "US",
              subdivisionCode: "CA",
            },
          );
          for (const body of [
            {},
            { name: "X" },
            { countryCode: "US" },
            { name: "", countryCode: "US" },
            { name: "   ", countryCode: "US" },
            { name: 1, countryCode: "US" },
            { name: "X", countryCode: "US", subdivisionCode: null },
            { name: "X", countryCode: "US", subdivisionCode: "" },
            { name: "X", countryCode: "USA" },
            { name: "X".repeat(locationTextMaxLength + 1), countryCode: "US" },
            { name: "X", countryCode: "US", userId: "someone" },
            { name: "X", countryCode: "US", id: randomUUID() },
          ])
            invalid(() => parseCityInput(body));

          const cityId = randomUUID();
          assert.deepEqual(
            parseZipcodeInput({ code: " 90210 ", countryCode: "us" }),
            {
              code: "90210",
              countryCode: "US",
              subdivisionCode: null,
              cityId: null,
            },
          );
          assert.deepEqual(
            parseZipcodeInput({
              code: "90210",
              countryCode: "US",
              subdivisionCode: "CA",
              cityId,
            }),
            {
              code: "90210",
              countryCode: "US",
              subdivisionCode: "CA",
              cityId,
            },
          );
          for (const body of [
            {},
            { code: "90210" },
            { countryCode: "US" },
            { code: "", countryCode: "US" },
            { code: "  ", countryCode: "US" },
            { code: "X".repeat(locationTextMaxLength + 1), countryCode: "US" },
            { code: "90210", countryCode: "US", cityId: "not-a-uuid" },
            { code: "90210", countryCode: "US", cityId: cityId.toUpperCase() },
            { code: "90210", countryCode: "US", cityId: null },
            { code: "90210", countryCode: "US", cityId: 1 },
            { code: "90210", countryCode: "US", userId: "someone" },
          ])
            invalid(() => parseZipcodeInput(body));
        },
      );

      await t.test("the zipcode list filter is strictly one cityId", () => {
        const cityId = randomUUID();
        assert.deepEqual(
          parseListFilter(
            new URL(`https://x/api/manage/zipcodes?cityId=${cityId}`),
          ),
          { cityId },
        );
        assert.deepEqual(
          parseListFilter(new URL("https://x/api/manage/zipcodes")),
          { cityId: null },
        );
        for (const search of [
          "?cityId=bad",
          `?cityId=${cityId}&cityId=${cityId}`,
          "?city=" + cityId,
          "?limit=5",
        ])
          invalid(() =>
            parseListFilter(new URL(`https://x/api/manage/zipcodes${search}`)),
          );
      });

      await t.test(
        "countries and subdivisions are readable anonymously and never writable",
        async () => {
          // Read the route modules themselves: adding `export const POST` to a
          // public dictionary route must fail this test.
          for (const file of [
            "src/app/api/locations/countries/route.ts",
            "src/app/api/locations/subdivisions/route.ts",
          ]) {
            const source = readFileSync(file, "utf8");
            // Either export shape serves a GET-only route: the plain handler
            // reference or the public-read-budget wrapper around it.
            assert.match(
              source,
              /export\s+(const\s+GET|async\s+function\s+GET)/,
              file,
            );
            assert.doesNotMatch(
              source,
              /export\s+(const|async\s+function)\s+(POST|PUT|PATCH|DELETE)/,
              file,
            );
          }

          const countries = await handlers.countries();
          assert.equal(countries.status, 200);
          noStore(countries);
          const countryBody = await countries.json();
          assert.equal(countryBody.code, 0);
          assert.deepEqual(
            countryBody.data.countries.map((row: { code: string }) => row.code),
            ["CA", "US"],
          );
          assert.deepEqual(Object.keys(countryBody.data.countries[0]).sort(), [
            "code",
            "name",
            "retired",
          ]);

          const subdivisions = await handlers.subdivisions(
            get(publicPath("subdivisions?country=us")),
          );
          assert.equal(subdivisions.status, 200);
          noStore(subdivisions);
          const subdivisionBody = await subdivisions.json();
          assert.deepEqual(
            subdivisionBody.data.subdivisions.map(
              (row: { code: string }) => row.code,
            ),
            ["CA", "NY"],
          );
          assert.deepEqual(
            Object.keys(subdivisionBody.data.subdivisions[0]).sort(),
            ["code", "name", "retired"],
          );
          // Nothing is retired in this dictionary yet (epic 10, story 3).
          assert.ok(
            [
              ...countryBody.data.countries,
              ...subdivisionBody.data.subdivisions,
            ].every((row: { retired: boolean }) => row.retired === false),
          );

          // Unknown countries are an empty dictionary, not an error.
          const unknown = await handlers.subdivisions(
            get(publicPath("subdivisions?country=ZZ")),
          );
          assert.equal(unknown.status, 200);
          assert.deepEqual((await unknown.json()).data.subdivisions, []);

          for (const search of [
            "",
            "?country=",
            "?country=USA",
            "?country=US&country=CA",
            "?country=US&x=1",
          ]) {
            const response = await handlers.subdivisions(
              get(publicPath(`subdivisions${search}`)),
            );
            assert.equal(
              response.status,
              400,
              `query ${JSON.stringify(search)}`,
            );
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
        },
      );

      await t.test(
        "a city is owned by its creator and appears only in that list",
        async () => {
          const cityId = randomUUID();
          const created = await addCity(
            JSON.stringify({
              name: " Springfield ",
              countryCode: " us ",
              subdivisionCode: "CA",
            }),
            { token: sessionA.token },
          );
          assert.equal(created.status, 201);
          noStore(created);
          const body = await created.json();
          assert.equal(body.code, 0);
          const city = body.data.city;
          assert.deepEqual(Object.keys(city).sort(), [
            "countryCode",
            "id",
            "name",
            "subdivisionCode",
            "subdivisionRetired",
          ]);
          assert.equal(city.subdivisionRetired, false);
          assert.equal(city.name, "Springfield");
          assert.equal(city.countryCode, "US");
          assert.equal(city.subdivisionCode, "CA");
          assert.notEqual(city.id, cityId);

          const noSubdivision = await addCity(
            JSON.stringify({ name: "Harbor", countryCode: "US" }),
            { token: sessionA.token },
          );
          assert.equal(noSubdivision.status, 201);
          assert.equal(
            (await noSubdivision.json()).data.city.subdivisionCode,
            null,
          );

          const rows = (
            await admin.query(
              "SELECT id, name, country_code, subdivision_code FROM cities WHERE user_id=$1 ORDER BY name",
              [a],
            )
          ).rows;
          assert.deepEqual(
            rows.map((row) => [
              row.name,
              row.country_code,
              row.subdivision_code,
            ]),
            [
              ["Harbor", "US", null],
              ["Springfield", "US", "CA"],
            ],
          );
          assert.equal(await counted("cities", b), 0);

          const mine = await listCities(sessionA.token);
          assert.equal(mine.status, 200);
          noStore(mine);
          const mineBody = await mine.json();
          assert.deepEqual(
            mineBody.data.cities.map((row: { name: string }) => row.name),
            ["Harbor", "Springfield"],
          );
          assert.deepEqual(
            mineBody.data.cities.map((row: { id: string }) => row.id),
            rows.map((row) => row.id),
          );
          const theirs = await listCities(sessionB.token);
          assert.equal(theirs.status, 200);
          assert.deepEqual((await theirs.json()).data.cities, []);
        },
      );

      await t.test(
        "a wrong or unknown hierarchy is rejected before any write",
        async () => {
          const before = await counted("cities", a);
          for (const body of [
            // Ontario exists but belongs to Canada, not the United States.
            { name: "Wrong", countryCode: "US", subdivisionCode: "ON" },
            // A known country with an unknown subdivision.
            { name: "Unknown", countryCode: "US", subdivisionCode: "ZZ" },
            // The stored code is verbatim, so a lower-cased known code misses.
            { name: "Case", countryCode: "US", subdivisionCode: "ca" },
            // A country that is not in the public dictionary.
            { name: "Nowhere", countryCode: "ZZ" },
            { name: "Nowhere", countryCode: "ZZ", subdivisionCode: "CA" },
          ]) {
            const response = await addCity(JSON.stringify(body), {
              token: sessionA.token,
            });
            assert.equal(response.status, 400, JSON.stringify(body));
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
          assert.equal(await counted("cities", a), before);
          assert.equal(await counted("cities", b), 0);
        },
      );

      await t.test(
        "a zipcode stores its own country and subdivision with an owned city",
        async () => {
          const city = (
            await admin.query(
              "SELECT id FROM cities WHERE user_id=$1 AND name='Springfield'",
              [a],
            )
          ).rows[0].id as string;

          const created = await addZipcode(
            JSON.stringify({
              code: " 90210 ",
              countryCode: "US",
              subdivisionCode: "CA",
              cityId: city,
            }),
            { token: sessionA.token },
          );
          assert.equal(created.status, 201);
          noStore(created);
          const body = await created.json();
          assert.deepEqual(Object.keys(body.data.zipcode).sort(), [
            "cityId",
            "code",
            "countryCode",
            "id",
            "subdivisionCode",
            "subdivisionRetired",
          ]);
          assert.equal(body.data.zipcode.subdivisionRetired, false);
          assert.equal(body.data.zipcode.code, "90210");
          assert.equal(body.data.zipcode.cityId, city);

          const stored = (
            await admin.query(
              "SELECT country_code, subdivision_code, city_id, code FROM zipcodes WHERE user_id=$1",
              [a],
            )
          ).rows[0];
          assert.equal(stored.country_code, "US");
          assert.equal(stored.subdivision_code, "CA");
          assert.equal(stored.city_id, city);

          // Country only: no subdivision and no city.
          const countryOnly = await addZipcode(
            JSON.stringify({ code: "00000", countryCode: "US" }),
            { token: sessionA.token },
          );
          assert.equal(countryOnly.status, 201);
          const countryOnlyBody = await countryOnly.json();
          assert.equal(countryOnlyBody.data.zipcode.subdivisionCode, null);
          assert.equal(countryOnlyBody.data.zipcode.cityId, null);

          // Subdivision without a city.
          const subdivisionOnly = await addZipcode(
            JSON.stringify({
              code: "10001",
              countryCode: "US",
              subdivisionCode: "NY",
            }),
            { token: sessionA.token },
          );
          assert.equal(subdivisionOnly.status, 201);

          // The same code in another place (here: no subdivision and no city
          // instead of Springfield, US/CA) is another zipcode. The identical
          // one is refused: see "an identical city or zipcode is a 409".
          const elsewhere = await addZipcode(
            JSON.stringify({ code: "90210", countryCode: "US" }),
            { token: sessionA.token },
          );
          assert.equal(elsewhere.status, 201);
          assert.equal(await counted("zipcodes", a), 4);

          const mine = await listZipcodes(sessionA.token);
          assert.equal(mine.status, 200);
          noStore(mine);
          assert.deepEqual(
            (await mine.json()).data.zipcodes.map(
              (row: { code: string }) => row.code,
            ),
            ["00000", "10001", "90210", "90210"],
          );
          const theirs = await listZipcodes(sessionB.token);
          assert.deepEqual((await theirs.json()).data.zipcodes, []);
        },
      );

      await t.test(
        "another account's city is indistinguishable from an unknown id",
        async () => {
          const cityB = (
            await admin.query(
              `INSERT INTO cities (user_id, country_code, subdivision_code, name)
               VALUES ($1,'US','CA','Riverside') RETURNING id`,
              [b],
            )
          ).rows[0].id as string;
          const before = await counted("zipcodes", a);
          const payload = (cityId: string) =>
            JSON.stringify({
              code: "90001",
              countryCode: "US",
              subdivisionCode: "CA",
              cityId,
            });

          const foreign = await addZipcode(payload(cityB), {
            token: sessionA.token,
          });
          const unknown = await addZipcode(payload(randomUUID()), {
            token: sessionA.token,
          });
          assert.equal(foreign.status, 404);
          assert.equal(unknown.status, 404);
          noStore(foreign);
          noStore(unknown);
          assert.equal(foreign.headers.get("cache-control"), "no-store");
          const foreignBody = await foreign.text();
          const unknownBody = await unknown.text();
          assert.equal(foreignBody, unknownBody);
          assert.equal(JSON.parse(foreignBody).code, "not_found");
          // Nothing about the city's owner or existence leaks through the body.
          assert.ok(!foreignBody.includes(cityB));
          assert.ok(!foreignBody.includes(b));
          assert.equal(await counted("zipcodes", a), before);

          // The same city submitted by its owner is accepted, which proves the
          // rejection above was ownership and not the id shape.
          const owned = await addZipcode(payload(cityB), {
            token: sessionB.token,
          });
          assert.equal(owned.status, 201);
          assert.equal((await owned.json()).data.zipcode.cityId, cityB);
        },
      );

      await t.test(
        "a city must match the submitted country and subdivision",
        async () => {
          const city = (
            await admin.query(
              "SELECT id FROM cities WHERE user_id=$1 AND name='Springfield'",
              [a],
            )
          ).rows[0].id as string;
          const before = await counted("zipcodes", a);
          for (const body of [
            // Springfield is in US/CA, not US/NY.
            {
              code: "11111",
              countryCode: "US",
              subdivisionCode: "NY",
              cityId: city,
            },
            // A city in US/CA cannot be filed under Canada.
            {
              code: "11111",
              countryCode: "CA",
              subdivisionCode: "ON",
              cityId: city,
            },
            // Or under a country-only zipcode.
            { code: "11111", countryCode: "US", cityId: city },
          ]) {
            const response = await addZipcode(JSON.stringify(body), {
              token: sessionA.token,
            });
            assert.equal(response.status, 400, JSON.stringify(body));
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
          assert.equal(await counted("zipcodes", a), before);

          // Unknown country and subdivision are 400 even with a valid city.
          for (const body of [
            { code: "11111", countryCode: "ZZ" },
            {
              code: "11111",
              countryCode: "US",
              subdivisionCode: "ZZ",
              cityId: city,
            },
          ]) {
            const response = await addZipcode(JSON.stringify(body), {
              token: sessionA.token,
            });
            assert.equal(response.status, 400, JSON.stringify(body));
          }
          assert.equal(await counted("zipcodes", a), before);
        },
      );

      await t.test(
        "the city filter narrows to owned rows without an ownership oracle",
        async () => {
          const cityA = (
            await admin.query(
              "SELECT id FROM cities WHERE user_id=$1 AND name='Springfield'",
              [a],
            )
          ).rows[0].id as string;
          const filtered = await listZipcodes(
            sessionA.token,
            `?cityId=${cityA}`,
          );
          assert.equal(filtered.status, 200);
          noStore(filtered);
          const rows = (await filtered.json()).data.zipcodes as {
            code: string;
            cityId: string;
          }[];
          assert.deepEqual(
            rows.map((row) => row.code),
            ["90210"],
          );
          assert.ok(rows.every((row) => row.cityId === cityA));

          // A foreign city id matches no owned row: an empty list, not a 404,
          // so the filter reveals nothing about another account.
          const cityB = (
            await admin.query(
              "SELECT id FROM cities WHERE user_id=$1 AND name='Riverside'",
              [b],
            )
          ).rows[0].id as string;
          const foreignFilter = await listZipcodes(
            sessionA.token,
            `?cityId=${cityB}`,
          );
          assert.equal(foreignFilter.status, 200);
          assert.deepEqual((await foreignFilter.json()).data.zipcodes, []);

          const malformed = await listZipcodes(sessionA.token, "?cityId=bad");
          assert.equal(malformed.status, 400);
          noStore(malformed);
        },
      );

      await t.test(
        "an identical city or zipcode is a 409 and adds nothing",
        async () => {
          // Owner's decision, 2026-11-21: one city per name and place, one
          // zipcode per code and place (the city included), ignoring case, per
          // account. A fresh account, so the counts below are its own.
          const c = await user();
          const session = await full(c);
          const city = (body: Record<string, string>) =>
            addCity(JSON.stringify(body), { token: session.token });
          const zip = (body: Record<string, string>) =>
            addZipcode(JSON.stringify(body), { token: session.token });
          const idOf = async (response: Response, kind: "city" | "zipcode") => {
            assert.equal(response.status, 201);
            return (await response.json()).data[kind].id as string;
          };
          // The 409 names the entry it hit, as stored (2026-11-22, item 13).
          const refused = async (
            response: Response,
            code: "duplicate_city" | "duplicate_zipcode",
            existing: string,
          ) => {
            assert.equal(response.status, 409);
            noStore(response);
            assert.deepEqual(await response.json(), {
              code,
              message:
                code === "duplicate_city"
                  ? duplicateCityCopy(existing)
                  : duplicateZipcodeCopy(existing),
              existing,
            });
          };

          // Account A already has Springfield in US/CA: another account's
          // city is no duplicate.
          const springfield = await idOf(
            await city({
              name: "Springfield",
              countryCode: "US",
              subdivisionCode: "CA",
            }),
            "city",
          );
          // The same name, ignoring case and surrounding spaces, is refused.
          for (const name of ["Springfield", "springfield", " SPRINGFIELD "])
            await refused(
              await city({ name, countryCode: "US", subdivisionCode: "CA" }),
              "duplicate_city",
              "Springfield",
            );
          // Without a subdivision is another place, and both "none" match.
          await idOf(
            await city({ name: "Springfield", countryCode: "US" }),
            "city",
          );
          await refused(
            await city({ name: "springfield", countryCode: "US" }),
            "duplicate_city",
            "Springfield",
          );
          // Another subdivision or country or region is another place too.
          const newYork = await idOf(
            await city({
              name: "Springfield",
              countryCode: "US",
              subdivisionCode: "NY",
            }),
            "city",
          );
          await idOf(
            await city({
              name: "Springfield",
              countryCode: "CA",
              subdivisionCode: "ON",
            }),
            "city",
          );
          assert.equal(await counted("cities", c), 4);
          // The refused adds left the stored spelling as it was.
          assert.deepEqual(
            (
              await admin.query(
                "SELECT DISTINCT name FROM cities WHERE user_id = $1",
                [c],
              )
            ).rows,
            [{ name: "Springfield" }],
          );

          const inSpringfield = {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: springfield,
          };
          await idOf(
            await zip({ code: "SW1A 1AA", ...inSpringfield }),
            "zipcode",
          );
          await refused(
            await zip({ code: "sw1a 1aa", ...inSpringfield }),
            "duplicate_zipcode",
            "SW1A 1AA",
          );
          // The same code without the city is another place, and a code
          // without a city matches another without one.
          await idOf(
            await zip({
              code: "SW1A 1AA",
              countryCode: "US",
              subdivisionCode: "CA",
            }),
            "zipcode",
          );
          await refused(
            await zip({
              code: "SW1A 1AA",
              countryCode: "US",
              subdivisionCode: "CA",
            }),
            "duplicate_zipcode",
            "SW1A 1AA",
          );
          await idOf(
            await zip({ code: "sw1a 1aa", countryCode: "US" }),
            "zipcode",
          );
          await refused(
            await zip({ code: "SW1A 1AA", countryCode: "US" }),
            "duplicate_zipcode",
            "sw1a 1aa",
          );
          // The same code under another city.
          await idOf(
            await zip({
              code: "SW1A 1AA",
              countryCode: "US",
              subdivisionCode: "NY",
              cityId: newYork,
            }),
            "zipcode",
          );
          // Account A has 90210 with no subdivision or city; this account may
          // too.
          await idOf(
            await zip({ code: "90210", countryCode: "US" }),
            "zipcode",
          );
          assert.equal(await counted("zipcodes", c), 5);

          // The lists name every entry once.
          assert.equal(
            (await (await listCities(session.token)).json()).data.cities.length,
            4,
          );
          assert.equal(
            (await (await listZipcodes(session.token)).json()).data.zipcodes
              .length,
            5,
          );
        },
      );

      await t.test(
        "two identical adds at once end as one 201 and one 409",
        async () => {
          const c = await user();
          const session = await full(c);
          const cityBody = JSON.stringify({
            name: "Twin Peaks",
            countryCode: "US",
            subdivisionCode: "CA",
          });
          const cities = await Promise.all([
            addCity(cityBody, { token: session.token }),
            addCity(cityBody, { token: session.token }),
          ]);
          assert.deepEqual(
            cities.map((response) => response.status).sort(),
            [201, 409],
          );
          const cityLoser = cities.find((response) => response.status === 409);
          const cityRefusal = await cityLoser!.json();
          assert.equal(cityRefusal.code, "duplicate_city");
          // The loser's read after its savepoint sees the winner's row.
          assert.equal(cityRefusal.existing, "Twin Peaks");
          assert.equal(await counted("cities", c), 1);

          const zipBody = JSON.stringify({ code: "94110", countryCode: "US" });
          const zipcodes = await Promise.all([
            addZipcode(zipBody, { token: session.token }),
            addZipcode(zipBody, { token: session.token }),
          ]);
          assert.deepEqual(
            zipcodes.map((response) => response.status).sort(),
            [201, 409],
          );
          const zipLoser = zipcodes.find((response) => response.status === 409);
          const zipRefusal = await zipLoser!.json();
          assert.equal(zipRefusal.code, "duplicate_zipcode");
          assert.equal(zipRefusal.existing, "94110");
          assert.equal(await counted("zipcodes", c), 1);

          // Two spellings of one name at once, one spaced oddly: they
          // normalise to one and still end as one 201 and one 409.
          const spelled = await Promise.all(
            ["Los  Angeles", "Los Angeles"].map((name) =>
              addCity(JSON.stringify({ name, countryCode: "US" }), {
                token: session.token,
              }),
            ),
          );
          assert.deepEqual(
            spelled.map((response) => response.status).sort(),
            [201, 409],
          );
          assert.equal(
            (await spelled.find((response) => response.status === 409)!.json())
              .existing,
            "Los Angeles",
          );
          assert.equal(await counted("cities", c), 2);
        },
      );

      await t.test(
        "city names and zipcodes are normalised before the unique index",
        async () => {
          // 2026-11-22 review, item 5: NFC, one space per whitespace run,
          // trimmed, then the length and empty checks.
          const c = await user();
          const session = await full(c);
          const city = (body: Record<string, string>) =>
            addCity(JSON.stringify(body), { token: session.token });
          const zip = (body: Record<string, string>) =>
            addZipcode(JSON.stringify(body), { token: session.token });
          const stored = async (table: "cities" | "zipcodes") =>
            (
              await admin.query(
                `SELECT ${table === "cities" ? "name" : "code"} AS v
                   FROM ${table} WHERE user_id = $1`,
                [c],
              )
            ).rows
              .map((row) => row.v as string)
              // Code-unit order, so the collation does not decide.
              .sort();

          // An NFD accent is the NFC name already stored.
          const nfc = "Montr\u00e9al";
          const nfd = "Montre\u0301al";
          const added = await city({ name: nfc, countryCode: "US" });
          assert.equal(added.status, 201);
          const nfdRefusal = await city({ name: nfd, countryCode: "US" });
          assert.equal(nfdRefusal.status, 409);
          noStore(nfdRefusal);
          assert.deepEqual(await nfdRefusal.json(), {
            code: "duplicate_city",
            message: duplicateCityCopy(nfc),
            existing: nfc,
          });

          // Inner runs of whitespace become one space, and the stored
          // spelling is named whatever the case of the add.
          const spaced = await city({
            name: " Santa \t  Clara ",
            countryCode: "US",
          });
          assert.equal(spaced.status, 201);
          assert.equal((await spaced.json()).data.city.name, "Santa Clara");
          for (const name of [
            "Santa Clara",
            "santa   clara",
            "SANTA\u3000CLARA",
          ]) {
            const response = await city({ name, countryCode: "US" });
            assert.equal(response.status, 409);
            assert.equal((await response.json()).existing, "Santa Clara");
          }
          assert.deepEqual(await stored("cities"), [nfc, "Santa Clara"]);

          // Whitespace only, the ideographic space included, is empty.
          for (const name of ["\u3000 ", " \t\n "]) {
            const response = await city({ name, countryCode: "US" });
            assert.equal(response.status, 400);
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
          // The length bound applies to the normalised text.
          const long = await city({
            name: `${"a".repeat(locationTextMaxLength - 1)}    b`,
            countryCode: "US",
          });
          assert.equal(long.status, 400);
          const fits = await city({
            name: `  ${"a".repeat(locationTextMaxLength - 2)}    b  `,
            countryCode: "US",
          });
          assert.equal(fits.status, 201);

          // A zipcode under the same city, by its stored spelling.
          const santaClara = (
            await admin.query(
              "SELECT id FROM cities WHERE user_id = $1 AND name = 'Santa Clara'",
              [c],
            )
          ).rows[0].id as string;
          const inSantaClara = { countryCode: "US", cityId: santaClara };
          const first = await zip({ code: "ab1 2cd", ...inSantaClara });
          assert.equal(first.status, 201);
          const again = await zip({ code: "AB1  2CD", ...inSantaClara });
          assert.equal(again.status, 409);
          noStore(again);
          assert.deepEqual(await again.json(), {
            code: "duplicate_zipcode",
            message: duplicateZipcodeCopy("ab1 2cd"),
            existing: "ab1 2cd",
          });
          const odd = await zip({ code: " CD3\u00a0 4EF ", countryCode: "US" });
          assert.equal(odd.status, 201);
          assert.equal((await odd.json()).data.zipcode.code, "CD3 4EF");
          assert.deepEqual(await stored("zipcodes"), ["CD3 4EF", "ab1 2cd"]);
        },
      );

      await t.test(
        "invisible characters are stripped before the unique index; joiners stay",
        async () => {
          const c = await user();
          const session = await full(c);
          const city = (name: string) =>
            addCity(JSON.stringify({ name, countryCode: "US" }), {
              token: session.token,
            });
          const zip = (code: string) =>
            addZipcode(JSON.stringify({ code, countryCode: "US" }), {
              token: session.token,
            });
          const added = await city("Hong\u200b\u00ad Kong\u2060\ufeff");
          assert.equal(added.status, 201);
          assert.equal((await added.json()).data.city.name, "Hong Kong");
          for (const name of [
            "Hong Kong",
            "Hong\u200b Kong",
            "\u00adHong Kong",
            "Hong\u2060 Kong",
            "\ufeffHong Kong",
            "\u200eHong Kong\u200f",
            "\u202aHong Kong\u202c",
            "\u2067hong kong\u2069",
          ]) {
            const response = await city(name);
            assert.equal(response.status, 409, JSON.stringify(name));
            assert.equal((await response.json()).existing, "Hong Kong");
          }
          const code = await zip("SW1A\u200b 1AA\u200e");
          assert.equal(code.status, 201);
          assert.equal((await code.json()).data.zipcode.code, "SW1A 1AA");
          assert.equal((await zip("sw1a\ufeff 1aa")).status, 409);
          // Nothing visible is empty, joiners included.
          for (const blank of ["\u200b", "\u00ad \u2060", "\u200d\u200c"]) {
            for (const response of [await city(blank), await zip(blank)]) {
              assert.equal(response.status, 400, JSON.stringify(blank));
              noStore(response);
              assert.equal((await response.json()).code, "invalid_request");
            }
          }
          // A joiner inside a name is spelling, and another name without it.
          const joined = "\u0645\u06cc\u200c\u062e";
          const kept = await city(joined);
          assert.equal(kept.status, 201);
          assert.equal((await kept.json()).data.city.name, joined);
          assert.equal((await city("\u0645\u06cc\u062e")).status, 201);
          assert.equal(await counted("cities", c), 3);
          assert.equal(await counted("zipcodes", c), 1);
        },
      );

      await t.test(
        "a duplicate is still a 409 when its stored spelling cannot be read",
        async () => {
          const c = await user();
          const session = await full(c);
          // The store, with the statement named by `failing` refused.
          let failing = "";
          let failures = 0;
          const faulty = new Proxy(store, {
            get(target, key) {
              if (key !== "authorizedWrite") return Reflect.get(target, key);
              const write: typeof store.authorizedWrite = (
                token,
                scope,
                callback,
              ) =>
                target.authorizedWrite(token, scope, (tx, actor) =>
                  callback(
                    {
                      query: (text: string, values?: unknown[]) => {
                        if (failing && text.includes(failing)) {
                          failures++;
                          // A real error inside the transaction, so it is
                          // aborted exactly as a failed read leaves it.
                          return tx.query("SELECT 1/0");
                        }
                        return tx.query(text, values);
                      },
                    } as typeof tx,
                    actor,
                  ),
                );
              return write;
            },
          });
          const broken = locationHandlers(() => ({
            locations: new PostgresLocations(faulty, pool!),
            origin,
          }));
          const add = (action: "addCity" | "addZipcode") =>
            broken[action](
              post(
                managePath(action === "addCity" ? "cities" : "zipcodes"),
                JSON.stringify(
                  action === "addCity"
                    ? { name: "Oakland", countryCode: "US" }
                    : { code: "94601", countryCode: "US" },
                ),
                { token: session.token },
              ),
            );
          for (const [action, table, code] of [
            ["addCity", "cities", "duplicate_city"],
            ["addZipcode", "zipcodes", "duplicate_zipcode"],
          ] as const) {
            failing = "";
            assert.equal((await add(action)).status, 201);
            for (const statement of [
              "AS stored",
              "ROLLBACK TO SAVEPOINT location_add",
            ]) {
              failing = statement;
              const before = failures;
              const response = await add(action);
              assert.equal(failures, before + 1, statement);
              assert.equal(response.status, 409, statement);
              noStore(response);
              const body = await response.json();
              assert.equal(body.code, code);
              assert.equal("existing" in body, false);
              assert.equal(await counted(table, c), 1);
            }
          }
          // The connections went back clean: the next add answers as always.
          failing = "";
          const again = await add("addCity");
          assert.equal(again.status, 409);
          assert.equal((await again.json()).existing, "Oakland");
        },
      );

      await t.test(
        "the migration refuses a database that already holds duplicates",
        async () => {
          // Migrate a fresh schema up to the migration before the indexes,
          // store an identical pair of each, and run the rest: the guard stops
          // before any index exists and says how many groups it found.
          const journal = JSON.parse(
            readFileSync("drizzle/meta/_journal.json", "utf8"),
          ) as { entries: { tag: string }[] };
          const guardIndex = journal.entries.findIndex(
            (entry) => entry.tag === "0024_illegal_cargill",
          );
          assert.ok(guardIndex > 0);
          const folder = await mkdtemp(join(tmpdir(), "geofeed-0024-"));
          const guardName = `catalog_guard_${randomUUID().replaceAll("-", "")}`;
          const guardSchema = quoteSchema(guardName);
          const client = await root.connect();
          try {
            await mkdir(join(folder, "meta"));
            const before = journal.entries.slice(0, guardIndex);
            await writeFile(
              join(folder, "meta/_journal.json"),
              JSON.stringify({ ...journal, entries: before }),
            );
            for (const entry of before)
              copyFileSync(
                join("drizzle", `${entry.tag}.sql`),
                join(folder, `${entry.tag}.sql`),
              );
            await client.query(`CREATE SCHEMA ${guardSchema}`);
            await client.query(`SET search_path TO ${guardSchema}`);
            await migrateConnection(client, guardName, folder);
            await client.query(
              "INSERT INTO countries VALUES ('US', 'United States')",
            );
            const owner = (
              await client.query(
                `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
                 VALUES ($1,'test-only','argon2id','active',$2,'email') RETURNING id`,
                [`${randomUUID()}@example.test`, new Date()],
              )
            ).rows[0].id as string;
            const kept = (
              await client.query(
                `INSERT INTO cities (user_id, country_code, name)
                 VALUES ($1, 'US', 'Harbor'), ($1, 'US', 'harbor') RETURNING id`,
                [owner],
              )
            ).rows.map((row) => row.id as string);
            await client.query(
              `INSERT INTO zipcodes (user_id, country_code, code)
               VALUES ($1, 'US', '94107'), ($1, 'US', '94107')`,
              [owner],
            );

            const indexes = async () =>
              (
                await client.query(
                  `SELECT to_regclass('cities_name_unique') AS cities,
                          to_regclass('zipcodes_code_unique') AS zipcodes`,
                )
              ).rows[0];
            let refusal: unknown;
            await assert.rejects(
              migrateConnection(client, guardName),
              (error: unknown) => {
                refusal = error;
                return (error as { code?: string }).code === "P0001";
              },
            );
            assert.equal(
              migrationErrorMessage(refusal),
              "Migration refused: Duplicate locations: 1 city group(s) and 1 zipcode group(s) are identical ignoring case. Merge them by hand, then migrate again.",
            );
            assert.deepEqual(await indexes(), {
              cities: null,
              zipcodes: null,
            });
            assert.equal(
              (
                await client.query(
                  "SELECT count(*)::int AS n FROM __drizzle_migrations",
                )
              ).rows[0].n,
              guardIndex,
            );

            // Merged by hand, the same migration runs and the rows stay.
            await client.query("DELETE FROM cities WHERE id = $1", [kept[1]]);
            await client.query(
              `DELETE FROM zipcodes WHERE id IN
                 (SELECT id FROM zipcodes ORDER BY id LIMIT 1)`,
            );
            await migrateConnection(client, guardName);
            assert.deepEqual(await indexes(), {
              cities: "cities_name_unique",
              zipcodes: "zipcodes_code_unique",
            });
            assert.deepEqual(
              (await client.query("SELECT id, name FROM cities")).rows,
              [{ id: kept[0], name: "Harbor" }],
            );
            assert.equal(
              (await client.query("SELECT count(*)::int AS n FROM zipcodes"))
                .rows[0].n,
              1,
            );
          } finally {
            await client.query("SET search_path TO public");
            await client.query(`DROP SCHEMA IF EXISTS ${guardSchema} CASCADE`);
            client.release();
            await rm(folder, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        "retired codes stay listed and marked, and nothing new can use them",
        async () => {
          // Epic 10 story 3, on a dictionary an ISO 3166 sync retired parts of:
          // HK-NKT, and the whole of AN. The rows stay; only their state moves.
          await admin.query(
            `INSERT INTO countries (code, name, retired_at) VALUES
               ('HK', 'Hong Kong', NULL),
               ('AN', 'Netherlands Antilles', clock_timestamp())`,
          );
          await admin.query(
            `INSERT INTO subdivisions (country_code, code, name, retired_at) VALUES
               ('HK', 'KKC', 'Kowloon City', NULL),
               ('HK', 'NKT', 'Kwai Tsing District', clock_timestamp()),
               ('AN', 'CU', 'Curaçao', NULL)`,
          );
          // A city and a zipcode the owner made while NKT was still valid.
          const older = (
            await admin.query(
              `INSERT INTO cities (user_id, country_code, subdivision_code, name)
               VALUES ($1, 'HK', 'NKT', 'Kwai Chung') RETURNING id`,
              [a],
            )
          ).rows[0].id as string;
          const olderZip = (
            await admin.query(
              `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
               VALUES ($1, 'HK', 'NKT', $2, '999077') RETURNING id`,
              [a, older],
            )
          ).rows[0].id as string;

          // The public lists keep every entry, so a stored code can be named,
          // and say which are retired.
          const countryBody = await (await handlers.countries()).json();
          assert.deepEqual(
            countryBody.data.countries.map(
              (row: { code: string; retired: boolean }) => [
                row.code,
                row.retired,
              ],
            ),
            [
              ["AN", true],
              ["CA", false],
              ["HK", false],
              ["US", false],
            ],
          );
          const hongKong = await handlers.subdivisions(
            get(publicPath("subdivisions?country=HK")),
          );
          noStore(hongKong);
          assert.deepEqual((await hongKong.json()).data.subdivisions, [
            { code: "KKC", name: "Kowloon City", retired: false },
            { code: "NKT", name: "Kwai Tsing District", retired: true },
          ]);
          // A retired country's subdivisions carry their own state.
          const antilles = await handlers.subdivisions(
            get(publicPath("subdivisions?country=AN")),
          );
          assert.deepEqual((await antilles.json()).data.subdivisions, [
            { code: "CU", name: "Curaçao", retired: false },
          ]);

          // The owner's lists mark the stored retired code, and only it.
          const cities = (await (await listCities(sessionA.token)).json()).data
            .cities as { id: string; subdivisionRetired: boolean }[];
          assert.deepEqual(
            cities.find((row) => row.id === older),
            {
              id: older,
              name: "Kwai Chung",
              countryCode: "HK",
              subdivisionCode: "NKT",
              subdivisionRetired: true,
            },
          );
          assert.ok(
            cities
              .filter((row) => row.id !== older)
              .every((row) => row.subdivisionRetired === false),
          );
          assert.deepEqual(
            (
              await (
                await listZipcodes(sessionA.token, `?cityId=${older}`)
              ).json()
            ).data.zipcodes,
            [
              {
                id: olderZip,
                code: "999077",
                countryCode: "HK",
                subdivisionCode: "NKT",
                subdivisionRetired: true,
                cityId: older,
              },
            ],
          );

          // Nothing new may use a retired code: a 400 with its own reason and
          // sentence, and no row, even beside an older entry that keeps one.
          const cityCount = await counted("cities", a);
          const zipCount = await counted("zipcodes", a);
          const refused: [string, Response][] = [
            [
              "a city on HK-NKT",
              await addCity(
                JSON.stringify({
                  name: "Kwai Fong",
                  countryCode: "HK",
                  subdivisionCode: "NKT",
                }),
                { token: sessionA.token },
              ),
            ],
            [
              "a city in AN",
              await addCity(
                JSON.stringify({ name: "Kralendijk", countryCode: "an" }),
                { token: sessionA.token },
              ),
            ],
            [
              "a city in AN on a valid subdivision",
              await addCity(
                JSON.stringify({
                  name: "Willemstad",
                  countryCode: "AN",
                  subdivisionCode: "CU",
                }),
                { token: sessionA.token },
              ),
            ],
            [
              "a zipcode on HK-NKT",
              await addZipcode(
                JSON.stringify({
                  code: "999078",
                  countryCode: "HK",
                  subdivisionCode: "NKT",
                }),
                { token: sessionA.token },
              ),
            ],
            [
              "a zipcode for the older HK-NKT city",
              await addZipcode(
                JSON.stringify({
                  code: "999079",
                  countryCode: "HK",
                  subdivisionCode: "NKT",
                  cityId: older,
                }),
                { token: sessionA.token },
              ),
            ],
            [
              "a zipcode in AN",
              await addZipcode(
                JSON.stringify({ code: "1000", countryCode: "AN" }),
                { token: sessionA.token },
              ),
            ],
          ];
          for (const [label, response] of refused) {
            assert.equal(response.status, 400, label);
            noStore(response);
            assert.deepEqual(
              await response.json(),
              {
                code: "invalid_request",
                reason: "retired_code",
                message: locationRetiredMessage,
              },
              label,
            );
          }
          assert.equal(await counted("cities", a), cityCount);
          assert.equal(await counted("zipcodes", a), zipCount);

          // An unknown code keeps the hierarchy sentence, and no reason: the
          // retired one is the only refusal that carries one.
          const unknown = await addCity(
            JSON.stringify({
              name: "Nowhere",
              countryCode: "HK",
              subdivisionCode: "ZZZ",
            }),
            { token: sessionA.token },
          );
          assert.equal(unknown.status, 400);
          assert.deepEqual(await unknown.json(), {
            code: "invalid_request",
            message: locationInvalidMessage,
          });

          // A valid code saves as before, and its row says it is not retired.
          const valid = await addCity(
            JSON.stringify({
              name: "Kowloon",
              countryCode: "HK",
              subdivisionCode: "KKC",
            }),
            { token: sessionA.token },
          );
          assert.equal(valid.status, 201);
          assert.equal(
            (await valid.json()).data.city.subdivisionRetired,
            false,
          );
          assert.equal(await counted("cities", a), cityCount + 1);
        },
      );

      await t.test(
        "weak sessions read and write nothing while the dictionary stays public",
        async () => {
          const id = await user();
          const session = await full(id);
          await addCity(JSON.stringify({ name: "Owned", countryCode: "US" }), {
            token: session.token,
          });
          assert.equal(await counted("cities", id), 1);

          const limited = await store.issueSession(
            id,
            "password_verified",
            fixture,
          );
          const expectBlocked = async (token: string, status: number) => {
            const before = await counted("cities", id);
            const read = await listCities(token);
            assert.equal(read.status, status);
            noStore(read);
            const write = await addCity(
              JSON.stringify({ name: "Blocked", countryCode: "US" }),
              { token },
            );
            assert.equal(write.status, status);
            noStore(write);
            const zipRead = await listZipcodes(token);
            assert.equal(zipRead.status, status);
            assert.equal(await counted("cities", id), before);
          };

          await expectBlocked(limited.token, 403);

          // Revoked session.
          assert.equal(await store.revokeCurrentSession(session.token), true);
          await expectBlocked(session.token, 401);

          // Version bump invalidates the cookie without touching this request.
          const fresh = await full(id);
          await admin.query(
            "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
            [id],
          );
          await expectBlocked(fresh.token, 401);
          assert.equal(await counted("cities", id), 1);

          // The public dictionaries never need a session.
          assert.equal((await handlers.countries()).status, 200);
          assert.equal(
            (
              await handlers.subdivisions(
                get(publicPath("subdivisions?country=US")),
              )
            ).status,
            200,
          );

          // A disabled account loses access on the next request.
          const disabled = await full(id);
          await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
            id,
          ]);
          await expectBlocked(disabled.token, 401);
          await admin.query("UPDATE users SET status='active' WHERE id=$1", [
            id,
          ]);

          // A soft-deleted account is treated like a missing one.
          const deleted = await full(id);
          await admin.query(
            "UPDATE users SET deleted_at = clock_timestamp() WHERE id=$1",
            [id],
          );
          await expectBlocked(deleted.token, 401);
          assert.equal((await handlers.countries()).status, 200);
          await admin.query("UPDATE users SET deleted_at = NULL WHERE id=$1", [
            id,
          ]);
        },
      );

      await t.test(
        "reads require a cookie and writes require the origin",
        async () => {
          const anonymousRead = await listCities();
          assert.equal(anonymousRead.status, 401);
          noStore(anonymousRead);
          const anonymousZipcodes = await listZipcodes();
          assert.equal(anonymousZipcodes.status, 401);
          noStore(anonymousZipcodes);

          // Writes check Origin before the cookie, so an anonymous caller with a
          // wrong Origin gets 403 rather than 401 and no validation oracle.
          const id = await user();
          const session = await full(id);
          for (const wrong of [
            "null",
            "https://catalog.example.evil",
            "http://catalog.example",
            "https://other.example",
          ]) {
            const response = await addCity(
              JSON.stringify({ name: "Nope", countryCode: "US" }),
              { token: session.token, origin: wrong },
            );
            assert.equal(response.status, 403, `origin ${wrong}`);
            noStore(response);
            assert.equal((await response.json()).code, "origin_not_allowed");
          }
          const missingOrigin = await handlers.addCity(
            new Request(managePath("cities"), {
              method: "POST",
              headers: {
                cookie: `geofeed_pg_session=${session.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ name: "Nope", countryCode: "US" }),
            }),
          );
          assert.equal(missingOrigin.status, 403);

          const anonymousWrongOrigin = await addZipcode(
            JSON.stringify({ code: "1", countryCode: "US" }),
            { origin: "https://evil.example" },
          );
          assert.equal(anonymousWrongOrigin.status, 403);
          assert.equal(
            (await anonymousWrongOrigin.json()).code,
            "origin_not_allowed",
          );
          assert.equal(await counted("cities", id), 0);
          assert.equal(await counted("zipcodes", id), 0);

          const wrongType = await addCity(
            JSON.stringify({ name: "Nope", countryCode: "US" }),
            { token: session.token, contentType: "text/plain" },
          );
          assert.equal(wrongType.status, 400);
          noStore(wrongType);

          const oversized = await addCity(
            JSON.stringify({
              name: "Nope",
              countryCode: "US",
              pad: "x".repeat(9000),
            }),
            { token: session.token },
          );
          assert.equal(oversized.status, 413);
          noStore(oversized);
          assert.equal((await oversized.json()).code, "body_too_large");
          assert.equal(await counted("cities", id), 0);

          // A malformed cookie is not a session.
          const badCookie = await listCities("bad");
          assert.equal(badCookie.status, 401);
          noStore(badCookie);
        },
      );

      await t.test(
        "infrastructure faults are sanitized and uncached",
        async () => {
          // Connection acquisition fails: the pool is closed before the handler runs.
          const deadPool = createPostgresPool({ ...config, searchPath: name });
          await deadPool.end();
          const dead = locationHandlers(() => ({
            locations: new PostgresLocations(
              new PostgresIdentityStore(deadPool),
              deadPool,
            ),
            origin,
          }));
          const publicRead = await dead.countries();
          assert.equal(publicRead.status, 503);
          noStore(publicRead);
          assert.equal((await publicRead.json()).code, "unavailable");
          const manageRead = await dead.cities(
            get(managePath("cities"), sessionA.token),
          );
          assert.equal(manageRead.status, 503);
          noStore(manageRead);

          const broken = locationHandlers(() => {
            throw new Error("postgres://secret-password@private-host");
          });
          for (const response of [
            await broken.countries(),
            await broken.subdivisions(
              get(publicPath("subdivisions?country=US")),
            ),
            await broken.cities(get(managePath("cities"), sessionA.token)),
            await broken.addCity(
              post(
                managePath("cities"),
                JSON.stringify({ name: "X", countryCode: "US" }),
                {
                  token: sessionA.token,
                },
              ),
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

      await t.test("the public dictionary seed is idempotent", async () => {
        const seedName = `catalog_seed_${randomUUID().replaceAll("-", "")}`;
        const seedSchema = quoteSchema(seedName);
        await admin.query(`CREATE SCHEMA ${seedSchema}`);
        try {
          await migrateConnection(admin, seedName);
          await admin.query(`SET search_path TO ${seedSchema}`);
          const first = await seedLocations(admin);
          assert.deepEqual(first, {
            countries: locations.countries.length,
            subdivisions: locations.subdivisions.length,
          });
          const counts = async () => {
            const row = (
              await admin.query(
                `SELECT (SELECT count(*)::int FROM countries) AS countries,
                        (SELECT count(*)::int FROM subdivisions) AS subdivisions`,
              )
            ).rows[0];
            return {
              countries: Number(row.countries),
              subdivisions: Number(row.subdivisions),
            };
          };
          const before = await counts();
          assert.deepEqual(before, {
            countries: locations.countries.length,
            subdivisions: locations.subdivisions.length,
          });
          // Running it again writes nothing and leaves the counts unchanged.
          assert.deepEqual(await seedLocations(admin), {
            countries: 0,
            subdivisions: 0,
          });
          assert.deepEqual(await counts(), before);
          // The seeded rows keep the geonames admin1 codes the dictionary uses.
          const sample = (
            await admin.query(
              `SELECT s.name FROM subdivisions s
               WHERE s.country_code = 'US' AND s.code = 'CA'`,
            )
          ).rows[0];
          assert.equal(sample.name, "California");
        } finally {
          await admin.query("SET search_path TO public");
          await admin.query(`DROP SCHEMA ${seedSchema} CASCADE`);
          await admin.query(`SET search_path TO ${schema}`);
        }
      });
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
