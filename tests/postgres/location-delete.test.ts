import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import {
  PostgresLocations,
  resolveLocation,
} from "../../src/infra/db/locations";
import { quoteSchema } from "../../src/infra/db/migrate";
import { locationDeleteGoneMessage } from "../../src/modules/catalog/messages";
import { locationHandlers } from "../../src/server/catalog/location-http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

/*
 * The owner's hard delete of cities and zipcodes (SPEC-location-delete). One
 * subtest per row of the plan's I/O matrix, plus the published-bytes guarantee.
 */

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";

type Kind = "city" | "zipcode";

test(
  "owner hard delete of cities and zipcodes",
  { timeout: 150_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      name = await testSchema(admin, "location_delete_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const locations = new PostgresLocations(store, pool);
      const handlers = locationHandlers(() => ({ locations, origin }));
      const rows = catalogRows(admin, store);

      await admin.query("INSERT INTO countries VALUES ('US', 'United States')");
      await admin.query(
        "INSERT INTO subdivisions (country_code, code, name) VALUES ('US', 'CA', 'California')",
      );

      const count = async (sql: string, values: unknown[] = []) =>
        Number((await admin.query(sql, values)).rows[0].n);
      const exists = (kind: Kind, id: string) =>
        count(
          `SELECT count(*)::int AS n FROM ${kind === "city" ? "cities" : "zipcodes"} WHERE id = $1`,
          [id],
        );
      const audits = (userId: string) =>
        count(
          "SELECT count(*)::int AS n FROM identity_audit_events WHERE target_user_id = $1",
          [userId],
        );

      const newCity = async (userId: string): Promise<string> =>
        (
          await admin.query(
            "INSERT INTO cities (user_id, country_code, name) VALUES ($1,'US',$2) RETURNING id",
            [userId, `City ${randomUUID()}`],
          )
        ).rows[0].id as string;
      const newZipcode = async (
        userId: string,
        cityId: string | null = null,
      ): Promise<string> =>
        (
          await admin.query(
            // A fresh code each time: a zipcode is unique per place of one account.
            "INSERT INTO zipcodes (user_id, country_code, city_id, code) VALUES ($1,'US',$2,$3) RETURNING id",
            [userId, cityId, `Z${randomUUID().slice(0, 8)}`],
          )
        ).rows[0].id as string;
      const newEntry = (kind: Kind, userId: string) =>
        kind === "city" ? newCity(userId) : newZipcode(userId);

      let network = 0;
      const newPrefix = async (
        userId: string,
        asnId: string,
        location: { cityId?: string; zipcodeId?: string } = {},
      ): Promise<string> => {
        network += 1;
        return (
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, city_id, zipcode_id)
           VALUES ($1,$2,$3::cidr,$4,$5,$6) RETURNING id`,
            [
              userId,
              asnId,
              `10.${network >> 8}.${network & 255}.0/24`,
              location.cityId || location.zipcodeId ? "US" : null,
              location.cityId ?? null,
              location.zipcodeId ?? null,
            ],
          )
        ).rows[0].id as string;
      };

      const remove = (
        kind: Kind,
        id: string,
        options: {
          token?: string;
          origin?: string | null;
          body?: string;
          contentType?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          "content-type": options.contentType ?? "application/json",
        };
        if (options.origin !== null) headers.origin = options.origin ?? origin;
        if (options.token)
          headers.cookie = `geofeed_pg_session=${options.token}`;
        const path = kind === "city" ? "cities" : "zipcodes";
        const request = new Request(
          `${origin}/api/manage/${path}/${id}/delete`,
          {
            method: "POST",
            headers,
            body: options.body ?? "{}",
          },
        );
        return kind === "city"
          ? handlers.removeCity(request, id)
          : handlers.removeZipcode(request, id);
      };

      const owner = await rows.user();
      const token = await rows.full(owner);
      const other = await rows.user();
      const otherToken = await rows.full(other);
      let asNumber = 64500;
      const asn = await rows.record(owner, asNumber);

      for (const kind of ["city", "zipcode"] as const) {
        const idKey = kind === "city" ? "cityId" : "zipcodeId";
        const legacyTable = kind === "city" ? "Cities" : "Zipcodes";

        await t.test(
          `${kind}: delete removes the row and its map row with one audit`,
          async () => {
            const id = await newEntry(kind, owner);
            const keep = await newEntry(kind, owner);
            const run = (
              await admin.query(
                "INSERT INTO migration_runs (source_sha256) VALUES (repeat('a', 64)) RETURNING id",
              )
            ).rows[0].id as string;
            const map = (legacyId: number, target: string) =>
              admin.query(
                "INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id) VALUES ($1,$2,$3,$4,$5)",
                [legacyTable, legacyId, owner, target, run],
              );
            await map(71, id);
            await map(72, keep);
            const before = await audits(owner);

            const response = await remove(kind, id, { token });
            assert.equal(response.status, 200);
            noStore(response);
            assert.deepEqual(await response.json(), {
              code: 0,
              message: kind === "city" ? "City deleted." : "Zipcode deleted.",
              data: { [idKey]: id },
            });

            assert.equal(await exists(kind, id), 0);
            assert.equal(await exists(kind, keep), 1);
            assert.equal(
              await count(
                "SELECT count(*)::int AS n FROM legacy_id_map WHERE target_id = $1",
                [id],
              ),
              0,
            );
            assert.equal(
              await count(
                "SELECT count(*)::int AS n FROM legacy_id_map WHERE target_id = $1",
                [keep],
              ),
              1,
            );

            assert.equal(await audits(owner), before + 1);
            const audit = (
              await admin.query(
                `SELECT actor_user_id, action, metadata FROM identity_audit_events
                WHERE target_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
                [owner],
              )
            ).rows[0];
            assert.equal(audit.actor_user_id, owner);
            assert.equal(audit.action, `hard_delete_${kind}`);
            // The id and nothing else: never the name or the zipcode value.
            assert.deepEqual(audit.metadata, { [idKey]: id });
          },
        );

        await t.test(
          `${kind}: unknown, foreign and repeated ids are one 404 with nothing written`,
          async () => {
            const foreign = await newEntry(kind, other);
            const repeated = await newEntry(kind, owner);
            assert.equal((await remove(kind, repeated, { token })).status, 200);
            const before = await audits(owner);

            const bodies: string[] = [];
            for (const id of [randomUUID(), foreign, repeated]) {
              const response = await remove(kind, id, { token });
              assert.equal(response.status, 404);
              noStore(response);
              bodies.push(await response.text());
            }
            assert.equal(bodies[0], bodies[1]);
            assert.equal(bodies[1], bodies[2]);
            assert.deepEqual(JSON.parse(bodies[0]), {
              code: "not_found",
              message: locationDeleteGoneMessage,
            });

            assert.equal(await exists(kind, foreign), 1);
            assert.equal(await audits(owner), before);
            assert.equal(await audits(other), 0);
          },
        );

        await t.test(`${kind}: a malformed id is 400`, async () => {
          const id = await newEntry(kind, owner);
          for (const bad of ["not-a-uuid", id.toUpperCase(), `${id}x`]) {
            const response = await remove(kind, bad, { token });
            assert.equal(response.status, 400, bad);
            noStore(response);
            assert.equal((await response.json()).code, "invalid_request");
          }
          assert.equal(await exists(kind, id), 1);
        });

        await t.test(
          `${kind}: Origin precedes the cookie, the cookie the body, the body the path`,
          async () => {
            const id = await newEntry(kind, owner);
            const before = await audits(owner);

            // Origin first: an anonymous caller with an oversized body still gets 403.
            for (const wrong of [
              null,
              "null",
              "https://catalog.example.evil",
              "http://catalog.example",
            ]) {
              const response = await remove(kind, id, {
                origin: wrong,
                body: "x".repeat(9000),
              });
              assert.equal(response.status, 403, String(wrong));
              noStore(response);
              assert.equal((await response.json()).code, "origin_not_allowed");
            }

            // Cookie before body and path.
            const anonymous = await remove(kind, "not-a-uuid", { body: "[" });
            assert.equal(anonymous.status, 401);
            noStore(anonymous);

            // Body before path: too large wins over a malformed id.
            const beforePath = await remove(kind, "not-a-uuid", {
              token,
              body: "x".repeat(9000),
            });
            assert.equal(beforePath.status, 413);
            noStore(beforePath);
            assert.equal((await beforePath.json()).code, "body_too_large");

            for (const options of [
              { body: JSON.stringify({ id }) },
              { body: JSON.stringify({ userId: other }) },
              { body: "[]" },
              { body: "not json" },
              { body: "{}", contentType: "text/plain" },
            ]) {
              const response = await remove(kind, id, { token, ...options });
              assert.equal(response.status, 400, JSON.stringify(options));
              noStore(response);
            }

            assert.equal(await exists(kind, id), 1);
            assert.equal(await audits(owner), before);
          },
        );

        await t.test(
          `${kind}: restricted, revoked and bumped sessions delete nothing`,
          async () => {
            const user = await rows.user();
            const id = await newEntry(kind, user);

            const limited = await store.issueSession(
              user,
              "password_verified",
              fixture,
            );
            const restricted = await remove(kind, id, { token: limited.token });
            assert.equal(restricted.status, 403);
            noStore(restricted);
            assert.equal((await restricted.json()).code, "forbidden");

            const revoked = await rows.full(user);
            assert.equal(await store.revokeCurrentSession(revoked), true);
            assert.equal(
              (await remove(kind, id, { token: revoked })).status,
              401,
            );

            const bumped = await rows.full(user);
            await admin.query(
              "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1",
              [user],
            );
            assert.equal(
              (await remove(kind, id, { token: bumped })).status,
              401,
            );

            assert.equal(await exists(kind, id), 1);
            assert.equal(await audits(user), 0);
          },
        );
      }

      await t.test(
        "an entry still in use is a counted 409 and every reference survives",
        async () => {
          const city = await newCity(owner);
          const zipcode = await newZipcode(owner, city);
          const first = await newPrefix(owner, asn.id, { cityId: city });
          await newPrefix(owner, asn.id, { cityId: city });
          const located = await newPrefix(owner, asn.id, {
            cityId: city,
            zipcodeId: zipcode,
          });
          const before = await audits(owner);

          const refusedCity = await remove("city", city, { token });
          assert.equal(refusedCity.status, 409);
          noStore(refusedCity);
          assert.deepEqual(await refusedCity.json(), {
            code: "conflict",
            message:
              "This city is still used by 3 prefixes and 1 zipcode. Change or remove them first; nothing was deleted.",
          });

          const refusedZipcode = await remove("zipcode", zipcode, { token });
          assert.equal(refusedZipcode.status, 409);
          assert.deepEqual(await refusedZipcode.json(), {
            code: "conflict",
            message:
              "This zipcode is still used by 1 prefix. Change or remove them first; nothing was deleted.",
          });

          assert.equal(await exists("city", city), 1);
          assert.equal(await exists("zipcode", zipcode), 1);
          assert.equal(await audits(owner), before);
          const stored = (
            await admin.query(
              "SELECT city_id, zipcode_id FROM prefixes WHERE id = $1",
              [located],
            )
          ).rows[0];
          assert.deepEqual(stored, { city_id: city, zipcode_id: zipcode });

          // Only a zipcode: a city without prefixes is refused on its own count.
          const onlyZip = await newCity(owner);
          await newZipcode(owner, onlyZip);
          const refusedOnlyZip = await remove("city", onlyZip, { token });
          assert.equal(refusedOnlyZip.status, 409);
          assert.match(
            (await refusedOnlyZip.json()).message,
            /used by 1 zipcode\./,
          );

          // Once the references are gone the same delete succeeds.
          await admin.query(
            "UPDATE prefixes SET country_code = NULL, city_id = NULL, zipcode_id = NULL WHERE id = ANY($1::uuid[]) OR city_id = $2",
            [[first, located], city],
          );
          assert.equal(
            (await remove("zipcode", zipcode, { token })).status,
            200,
          );
          assert.equal((await remove("city", city, { token })).status, 200);
        },
      );

      await t.test(
        "usage reports what uses each entry, for this account only",
        async () => {
          asNumber += 1;
          const record = await rows.record(owner, asNumber);
          const used = await newCity(owner);
          const unused = await newCity(owner);
          await newPrefix(owner, record.id, { cityId: used });
          const usage = await locations.usage(token);
          assert.deepEqual(usage.cities[used], { prefixes: 1, unreachable: 0 });
          assert.equal(usage.cities[unused], undefined);
          const stranger = await rows.full(await rows.user());
          assert.deepEqual(await locations.usage(stranger), {
            cities: {},
            zipcodes: {},
          });
        },
      );

      await t.test(
        "a prefix under a soft-deleted ASN still counts as a reference",
        async () => {
          asNumber += 1;
          const record = await rows.record(owner, asNumber);
          const city = await newCity(owner);
          await newPrefix(owner, record.id, { cityId: city });
          await admin.query(
            "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
            [record.id],
          );
          const response = await remove("city", city, { token });
          assert.equal(response.status, 409);
          assert.equal(await exists("city", city), 1);
          // The owner cannot reach this prefix, so the copy must not tell them
          // to change it.
          const { message } = (await response.json()) as { message: string };
          assert.match(message, /1 prefix is on a deleted ASN record/);
          assert.match(message, /contact the administrator/);
          assert.doesNotMatch(message, /Change or remove/);
        },
      );

      await t.test(
        "deleting an entry leaves published versions alone",
        async () => {
          asNumber += 1;
          const record = await rows.record(owner, asNumber);
          const version = randomUUID();
          await admin.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
           VALUES ($1, $2, 1, 'successful', repeat('c', 64), 10, 1)`,
            [version, record.id],
          );
          await admin.query(
            "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
            [record.id, version],
          );
          const snapshot = async () =>
            (
              await admin.query(
                `SELECT v.id, v.version, v.state, v.content_sha256, v.byte_size, p.version_id
                 FROM feed_versions v
                 JOIN feed_pointers p ON p.user_asn_id = v.user_asn_id
                WHERE v.user_asn_id = $1`,
                [record.id],
              )
            ).rows;
          const before = await snapshot();
          assert.equal(before.length, 1);
          const revision = async () =>
            (
              await admin.query(
                "SELECT revision FROM user_asns WHERE id = $1",
                [record.id],
              )
            ).rows[0].revision;
          const revisionBefore = await revision();

          for (const kind of ["city", "zipcode"] as const) {
            const id = await newEntry(kind, owner);
            assert.equal((await remove(kind, id, { token })).status, 200);
          }
          assert.deepEqual(await snapshot(), before);
          assert.equal(await revision(), revisionBefore);
        },
      );

      await t.test(
        "a delete and a location write serialize: first writer wins, no 503",
        async () => {
          const locationOf = (cityId: string) => ({
            countryCode: "US",
            subdivisionCode: null,
            cityId,
            zipcodeId: null,
          });

          // The writer commits first: the delete waits on its row lock, then counts
          // the committed reference and refuses.
          {
            const city = await newCity(owner);
            const prefix = await newPrefix(owner, asn.id);
            const writer = await pool!.connect();
            try {
              await writer.query("BEGIN");
              await resolveLocation(writer, owner, locationOf(city), null);
              await writer.query(
                "UPDATE prefixes SET country_code='US', city_id=$1 WHERE id=$2",
                [city, prefix],
              );
              const pending = remove("city", city, { token });
              await waitForLockWait(admin);
              await writer.query("COMMIT");
              const response = await pending;
              assert.equal(response.status, 409);
              assert.match(
                (await response.json()).message,
                /used by 1 prefix\./,
              );
            } finally {
              writer.release();
            }
            assert.equal(await exists("city", city), 1);
          }

          // The delete commits first: the writer's resolve waits on the row lock and
          // then finds nothing, so it answers not_found and writes no reference.
          {
            const city = await newCity(owner);
            const prefix = await newPrefix(owner, asn.id);
            const deleter = await pool!.connect();
            try {
              await deleter.query("BEGIN");
              await deleter.query(
                "SELECT id FROM cities WHERE id = $1 FOR UPDATE",
                [city],
              );
              const writer = await pool!.connect();
              try {
                await writer.query("BEGIN");
                const resolving = resolveLocation(
                  writer,
                  owner,
                  locationOf(city),
                  null,
                ).then(
                  () => "resolved",
                  (error: { code?: string }) => error.code,
                );
                await waitForLockWait(admin);
                await deleter.query("DELETE FROM cities WHERE id = $1", [city]);
                await deleter.query("COMMIT");
                assert.equal(await resolving, "not_found");
                await writer.query("ROLLBACK");
              } finally {
                writer.release();
              }
            } finally {
              deleter.release();
            }
            assert.equal(await exists("city", city), 0);
            assert.equal(
              (
                await admin.query(
                  "SELECT city_id FROM prefixes WHERE id = $1",
                  [prefix],
                )
              ).rows[0].city_id,
              null,
            );
          }

          // End to end, both orders at once: whichever wins, the two answers agree
          // with the stored state and nothing dangles.
          for (let round = 0; round < 8; round += 1) {
            const city = await newCity(owner);
            const zipcode = await newZipcode(owner);
            const prefix = await newPrefix(owner, asn.id);
            const annotate = async (location: {
              cityId: string | null;
              zipcodeId: string | null;
            }) => {
              const client = await pool!.connect();
              try {
                await client.query("BEGIN");
                await resolveLocation(
                  client,
                  owner,
                  {
                    countryCode: "US",
                    subdivisionCode: null,
                    ...location,
                  },
                  null,
                );
                await client.query(
                  "UPDATE prefixes SET country_code='US', city_id=$1, zipcode_id=$2 WHERE id=$3",
                  [location.cityId, location.zipcodeId, prefix],
                );
                await client.query("COMMIT");
                return "written";
              } catch (error) {
                await client.query("ROLLBACK");
                return (error as { code?: string }).code;
              } finally {
                client.release();
              }
            };
            const [response, written] = await Promise.all([
              remove("city", city, { token }),
              annotate({ cityId: city, zipcodeId: null }),
            ]);
            if (written === "written") assert.equal(response.status, 409);
            else {
              assert.equal(written, "not_found");
              assert.equal(response.status, 200);
            }
            assert.equal(
              await exists("city", city),
              written === "written" ? 1 : 0,
            );
            await admin.query(
              "UPDATE prefixes SET country_code=NULL, city_id=NULL, zipcode_id=NULL WHERE id=$1",
              [prefix],
            );
            const [zipResponse, zipWritten] = await Promise.all([
              remove("zipcode", zipcode, { token }),
              annotate({ cityId: null, zipcodeId: zipcode }),
            ]);
            if (zipWritten === "written") assert.equal(zipResponse.status, 409);
            else {
              assert.equal(zipWritten, "not_found");
              assert.equal(zipResponse.status, 200);
            }
            await admin.query(
              "UPDATE prefixes SET country_code=NULL, city_id=NULL, zipcode_id=NULL WHERE id=$1",
              [prefix],
            );
          }
        },
      );

      // Each account's dictionary is its own: the other account's delete still works.
      await t.test("the other account is unaffected", async () => {
        const id = await newCity(other);
        assert.equal(
          (await remove("city", id, { token: otherToken })).status,
          200,
        );
        assert.equal(await exists("city", id), 0);
      });
    } finally {
      await pool?.end();
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);

/** Resolves once some other backend is blocked on a row lock in this database. */
async function waitForLockWait(admin: {
  query: (sql: string) => Promise<{ rows: { n: number }[] }>;
}): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) return;
  }
  throw new Error("No backend started waiting on a lock.");
}
