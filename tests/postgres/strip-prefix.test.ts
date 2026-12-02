import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresStripPrefix } from "../../src/infra/db/strip-prefix";
import { stripPrefixHandlers } from "../../src/server/catalog/http";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";

/*
 * Story 8.5: the inspector card's single-prefix read, by strip index. The
 * suite pins the contract the card leans on — the index addresses the same
 * mouth and CIDR ordering the 8.4 strips draw from (no country or not routed
 * → not indexed), the fields arrive as the `FeedSourceRow` synonyms with the
 * generator's clean semantics applied, the approximation flags answer mask
 * arithmetic and local containment, and every miss (foreign asnId, unknown
 * asnId, index past the end) is one byte-identical 404.
 */

// Test-only verifier, identical to the sibling catalog suites.
const fixture: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now;
    assert.ok(context.userId && context.authVersion > 0);
    if (context.purpose === "full") assert.ok(context.sessionId);
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};

type View = {
  cidr: string;
  country: string;
  countryName: string;
  countryRetired: boolean;
  region: string;
  city: string;
  cityName: string;
  postal: string;
  expandsTo: number;
  childWithin: boolean;
  parentAbove: boolean;
};

test(
  "PostgreSQL strip-prefix reads by index",
  { timeout: 120_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const name = `stripprefix_${randomUUID().replaceAll("-", "")}`;
    const schema = quoteSchema(name);
    let pool: Pool | undefined;
    let created = false;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      await admin.query(`CREATE SCHEMA ${schema}`);
      created = true;
      await admin.query(`SET search_path TO ${schema}`);
      await migrateConnection(admin, name);
      // Built through the production factory, like every suite: spreading a
      // pool's options would silently drop the password.
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const strips = new PostgresStripPrefix(store);
      const handlers = stripPrefixHandlers(() => ({ strips, origin }));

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
        return (await store.rotateSession(limited.token, "full", fixture))
          .token;
      }
      async function asn(userId: string, asNumber: number): Promise<string> {
        return (
          await admin.query(
            "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id",
            [userId, asNumber],
          )
        ).rows[0].id as string;
      }
      const addPrefix = async (
        userId: string,
        asnId: string,
        cidr: string,
        country: string | null,
        options: {
          active?: boolean;
          subdivision?: string;
          city?: string;
          zipcode?: string;
        } = {},
      ) =>
        admin.query(
          `INSERT INTO prefixes
           (user_id, user_asn_id, canonical_cidr, route_active, country_code,
            subdivision_code, city_id, zipcode_id)
         VALUES ($1, $2, $3::cidr, $4, $5, $6, $7, $8)`,
          [
            userId,
            asnId,
            cidr,
            options.active ?? true,
            country,
            options.subdivision ?? null,
            options.city ?? null,
            options.zipcode ?? null,
          ],
        );

      const get = (token: string | undefined, asnId: string, query = "") =>
        new Request(
          `${origin}/api/manage/asns/${asnId}/strip-prefix${query}`,
          token
            ? { headers: { cookie: `geofeed_pg_session=${token}` } }
            : undefined,
        );
      const read = async (
        token: string | undefined,
        asnId: string,
        query = "",
      ) => {
        const response = await handlers.get(get(token, asnId, query), asnId);
        return {
          status: response.status,
          cache: response.headers.get("cache-control"),
          text: await response.text(),
        };
      };
      const view = async (token: string, asnId: string, query: string) => {
        const { status, text } = await read(token, asnId, query);
        assert.equal(status, 200);
        const body = JSON.parse(text) as {
          code: number;
          data: { prefix: View };
        };
        assert.equal(body.code, 0);
        return body.data.prefix;
      };

      const a = await user();
      const b = await user();
      const aTok = await full(a);
      const bTok = await full(b);
      const asnA = await asn(a, 64500);
      const asnB = await asn(b, 64500); // same number, another account

      await admin.query(
        `INSERT INTO countries (code, name) VALUES ('US','United States'), ('JP','Japan')`,
      );
      await admin.query(
        `INSERT INTO subdivisions (country_code, code, name) VALUES ('US','CA','California')`,
      );
      // The city name carries a comma and a line break on purpose: the card's
      // five-column line is unquoted CSV, so the read must clean exactly like
      // the generator's `clean`.
      const city = (
        await admin.query<{ id: string }>(
          `INSERT INTO cities (user_id, country_code, subdivision_code, name)
         VALUES ($1, 'US', 'CA', $2) RETURNING id`,
          [a, "Los,Angeles\r\nGardens"],
        )
      ).rows[0].id;
      const zip = (
        await admin.query<{ id: string }>(
          `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
         VALUES ($1, 'US', 'CA', $2, '900,01') RETURNING id`,
          [a, city],
        )
      ).rows[0].id;

      await t.test(
        "own index hit: fields, order and clean semantics",
        async () => {
          // Seeded out of network order: index 0 must be the lowest CIDR, and
          // the no-country and inactive rows must not occupy any index.
          await addPrefix(a, asnA, "2001:0db8:0000::/48", "JP"); // index 1, canonicalized
          await addPrefix(a, asnA, "198.51.100.0/24", null); // no country: not indexed
          await addPrefix(a, asnA, "198.51.101.0/24", "US", {
            active: false,
          }); // not routed: not indexed
          await addPrefix(a, asnA, "198.51.100.0/22", "US", {
            subdivision: "CA",
            city,
            zipcode: zip,
          }); // index 0, expands to 4 /24s

          const first = await view(aTok, asnA, "?index=0");
          assert.equal(first.cidr, "198.51.100.0/22");
          assert.equal(first.country, "US");
          assert.equal(first.countryName, "United States");
          assert.equal(first.countryRetired, false);
          assert.equal(first.region, "US-CA");
          // Cleaned like the generator: no comma, CR or LF can reach the line.
          assert.equal(first.city, "LosAngelesGardens");
          assert.equal(first.postal, "90001");
          // The title names the stored city as it is stored.
          assert.equal(first.cityName, "Los,Angeles\r\nGardens");

          const second = await view(aTok, asnA, "?index=1");
          assert.equal(second.cidr, "2001:db8::/48"); // database-canonical text
          assert.equal(second.countryName, "Japan");
          assert.equal(second.region, "");
          assert.equal(second.city, "");
          assert.equal(second.cityName, "");
          assert.equal(second.postal, "");
        },
      );

      await t.test(
        "approximation flags: mask arithmetic and containment",
        async () => {
          // A /25 inside the /22: the parent sees a child, the child a parent.
          await addPrefix(a, asnA, "198.51.100.128/25", "US");
          const parent = await view(aTok, asnA, "?index=0");
          assert.equal(parent.cidr, "198.51.100.0/22");
          assert.equal(parent.expandsTo, 4); // 2^(24-22)
          assert.equal(parent.childWithin, true);
          assert.equal(parent.parentAbove, false);

          // The /25 is its own index (198.51.100.128/25 sorts after 198.51.100.0/22).
          const child = await view(aTok, asnA, "?index=1");
          assert.equal(child.cidr, "198.51.100.128/25");
          assert.equal(child.expandsTo, 1); // /24-or-longer never expands
          assert.equal(child.childWithin, false);
          assert.equal(child.parentAbove, true);

          const v6 = await view(aTok, asnA, "?index=2");
          assert.equal(v6.cidr, "2001:db8::/48");
          assert.equal(v6.expandsTo, 1); // IPv6 is published verbatim
        },
      );

      await t.test("every miss is one byte-identical 404", async () => {
        const past = await read(aTok, asnA, "?index=99");
        const foreign = await read(aTok, asnB, "?index=0");
        const unknown = await read(aTok, randomUUID(), "?index=0");
        for (const miss of [past, foreign, unknown]) {
          assert.equal(miss.status, 404);
          assert.equal(miss.cache, "no-store");
        }
        assert.equal(foreign.text, unknown.text);
        assert.equal(past.text, unknown.text);
        // Another account's own record answers for its own rows only.
        await addPrefix(b, asnB, "203.0.113.0/24", "JP");
        assert.equal((await read(bTok, asnB, "?index=0")).status, 200);
      });

      await t.test("query, session and path validation", async () => {
        const bad = [
          "",
          "?index=",
          "?index=-1",
          "?index=01",
          "?index=x",
          "?index=0&index=1",
          "?index=0&limit=5",
          "?limit=5",
        ];
        for (const query of bad) {
          const { status, cache } = await read(aTok, asnA, query);
          assert.equal(status, 400, query);
          assert.equal(cache, "no-store", query);
        }
        // Anonymous callers get 401 before any validation oracle.
        const anonymous = await read(undefined, asnA, "?index=0");
        assert.equal(anonymous.status, 401);
        assert.equal(anonymous.cache, "no-store");
        const malformed = await read(aTok, "not-a-uuid", "?index=0");
        assert.equal(malformed.status, 400);
      });

      await t.test("the adapter answers the same view directly", async () => {
        const direct = await strips.get(aTok, asnA, 0);
        assert.equal(direct.cidr, "198.51.100.0/22");
        assert.equal(direct.city, "LosAngelesGardens");
        assert.equal(direct.expandsTo, 4);
      });

      await t.test(
        "a retired code reads empty on the line, as generation prints it",
        async () => {
          await admin.query(
            `INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('AD','Andorra')`,
          );
          await admin.query(
            `INSERT INTO subdivisions (country_code, code, name)
             VALUES ('HK','NKT','Kwai Tsing District'), ('AD','07','Andorra la Vella')`,
          );
          const vella = (
            await admin.query<{ id: string }>(
              `INSERT INTO cities (user_id, country_code, subdivision_code, name)
               VALUES ($1, 'AD', '07', 'Andorra la Vella') RETURNING id`,
              [a],
            )
          ).rows[0].id;
          const asnC = await asn(a, 64501);
          await addPrefix(a, asnC, "192.0.2.0/24", "AD", {
            subdivision: "07",
            city: vella,
          });
          await addPrefix(a, asnC, "203.0.113.0/24", "HK", {
            subdivision: "NKT",
          });
          const line = (prefix: View) =>
            [
              prefix.cidr,
              prefix.country,
              prefix.region,
              prefix.city,
              prefix.postal,
            ].join(",");
          assert.equal(
            line(await view(aTok, asnC, "?index=0")),
            "192.0.2.0/24,AD,AD-07,Andorra la Vella,",
          );
          assert.equal(
            line(await view(aTok, asnC, "?index=1")),
            "203.0.113.0/24,HK,HK-NKT,,",
          );
          // An ISO 3166 sync retires Andorra as a whole and HK-NKT (epic 10,
          // story 2): the line prints no location at all for the first, city
          // included (review finding A4), and drops just the region of the
          // second, while the title still names where each is stored and
          // marks the retired country (A8).
          await admin.query(
            "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
          );
          await admin.query(
            "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
          );
          const andorra = await view(aTok, asnC, "?index=0");
          assert.equal(line(andorra), "192.0.2.0/24,,,,");
          assert.equal(andorra.countryName, "Andorra");
          assert.equal(andorra.cityName, "Andorra la Vella");
          assert.equal(andorra.countryRetired, true);
          const hongKong = await view(aTok, asnC, "?index=1");
          assert.equal(line(hongKong), "203.0.113.0/24,HK,,,");
          assert.equal(hongKong.countryName, "Hong Kong");
          assert.equal(hongKong.countryRetired, false);
        },
      );
    } finally {
      if (created) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.release();
      await root.end();
    }
  },
);
