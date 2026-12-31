import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresOverview } from "../../src/infra/db/overview";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresStripPrefix } from "../../src/infra/db/strip-prefix";
import { quoteSchema } from "../../src/infra/db/migrate";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

/*
 * Story 8.3: the overview aggregate. The suite pins the three behaviours the
 * page and the sidebar both lean on — ownership is derived from the session,
 * the prefix/location counts keep the CSV generation's mouth, and the cheap
 * pending mark flips exactly when the record's revision stops matching the
 * revision of the job that produced the pointed version.
 *
 * Story 8.4: the address strips ride the same authorized transaction. The
 * strips tests pin the run shape the page draws from: islands of same-city
 * prefixes in CIDR order (a city reappearing later is a second run), city
 * names joined in and country-level segments named '', the sparse/dense split
 * at 160 (dense records ship no per-prefix CIDR list), the CSV mouth (no
 * country or not routed → not drawn), and ownership isolation.
 */

test("PostgreSQL overview aggregate", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "overview_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const { user, record, full } = catalogRows(admin, store);
    const overview = new PostgresOverview(store);

    const sha = createHash("sha256").update("overview-test").digest("hex");
    const countries = async () => {
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('SG','Singapore')",
      );
    };
    // A prefix exactly as the CSV generator would see it, unless told
    // otherwise: active and carrying a country.
    // A private city the FK into `cities` can actually name. The name is
    // the location identity the aggregate counts (same as the strip), so
    // same-named rows can be seeded deliberately: in another subdivision, as
    // one account holds one city per name and place (`cities_name_unique`).
    const addCity = async (
      userId: string,
      country: string,
      name?: string,
      subdivision: string | null = null,
    ) =>
      (
        await admin.query<{ id: string }>(
          `INSERT INTO cities (user_id, country_code, subdivision_code, name)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [
            userId,
            country,
            subdivision,
            name ?? `City ${randomUUID().slice(0, 8)}`,
          ],
        )
      ).rows[0].id;
    // The subdivision the second same-named city sits in.
    const tsuenWanDistrict = () =>
      admin.query(
        `INSERT INTO subdivisions (country_code, code, name)
         VALUES ('HK', 'NTW', 'Tsuen Wan District') ON CONFLICT DO NOTHING`,
      );
    const addPrefix = async (
      userId: string,
      asnId: string,
      cidr: string,
      country: string | null,
      options: { active?: boolean; city?: string; subdivision?: string } = {},
    ) =>
      admin.query(
        `INSERT INTO prefixes
           (user_id, user_asn_id, canonical_cidr, route_active, country_code,
            subdivision_code, city_id)
         VALUES ($1, $2, $3::cidr, $4, $5, $6, $7)`,
        [
          userId,
          asnId,
          cidr,
          options.active ?? true,
          country,
          options.subdivision ?? null,
          options.city ?? null,
        ],
      );
    // A complete publish provenance: version (with the input revision it was
    // built from), pointer, and the succeeded job that produced it.
    const seedPublish = async (
      userId: string,
      asnId: string,
      revision: number,
    ) => {
      const versionId = randomUUID();
      await admin.query(
        `INSERT INTO feed_versions
           (id, user_asn_id, version, state, content_sha256, byte_size, line_count,
            input_revision)
         VALUES ($1, $2, 1, 'successful', $3, 10, 1, $4)`,
        [versionId, asnId, sha, revision],
      );
      await admin.query(
        "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
        [asnId, versionId],
      );
      const authVersion = (
        await admin.query<{ auth_version: number }>(
          "SELECT auth_version FROM users WHERE id = $1",
          [userId],
        )
      ).rows[0].auth_version;
      await admin.query(
        `INSERT INTO feed_jobs
           (user_asn_id, requested_by, idempotency_key, state,
            requester_auth_version, owner_auth_version, record_revision,
            received_at, deadline_at, finished_at, attempts, version_id)
         VALUES ($1, $2, $3, 'succeeded', $4, $4, $5,
                 now(), now() + interval '60 seconds', now(), 1, $6)`,
        [
          asnId,
          userId,
          `k${randomUUID().replaceAll("-", "")}`,
          authVersion,
          revision,
          versionId,
        ],
      );
    };

    await t.test("empty account sees three honest zeros", async () => {
      const token = await full(await user());
      const empty = await overview.list(token);
      assert.deepEqual(empty.totals, {
        networks: 0,
        prefixes: 0,
        locations: 0,
      });
      assert.deepEqual(empty.asns, []);
    });

    await t.test(
      "counts keep the CSV mouth and ownership isolates",
      async () => {
        await countries();
        const a = await user();
        const b = await user();
        const aTok = await full(a);
        const bTok = await full(b);
        const a1 = await record(a, 64500);
        await record(b, 64500); // same AS number, different account

        await tsuenWanDistrict();
        const city1 = await addCity(a, "HK", "Tsuen Wan");
        const city2 = await addCity(a, "HK", "Sha Tin");
        // A second HK city row with city1's displayed name: under the
        // display-name identity it is the same location as city1, not a
        // third (the row-identity count would have said 4).
        const city1Again = await addCity(a, "HK", "Tsuen Wan", "NTW");
        await addPrefix(a, a1.id, "198.18.1.0/24", "HK", { city: city1 });
        await addPrefix(a, a1.id, "198.18.2.0/24", "HK", { city: city1 }); // same city: one location
        await addPrefix(a, a1.id, "198.18.3.0/24", "HK", { city: city2 }); // second location
        await addPrefix(a, a1.id, "198.18.6.0/24", "HK", {
          city: city1Again,
          subdivision: "NTW",
        }); // same name as city1: merges
        await addPrefix(a, a1.id, "198.18.4.0/24", "HK", { active: false }); // inactive: not counted
        await addPrefix(a, a1.id, "198.18.5.0/24", null); // no country: not counted
        await addPrefix(a, a1.id, "2001:db8:1::/48", "SG"); // country without city: its own location

        const b1 = await record(b, 64501);
        await addPrefix(b, b1.id, "198.19.1.0/24", "HK", {
          city: await addCity(b, "HK"),
        });

        const va = await overview.list(aTok);
        assert.equal(va.totals.networks, 1);
        assert.equal(va.totals.prefixes, 5); // four HK + one SG
        // Display-name identity: Tsuen Wan's two city rows merge into one
        // location, Sha Tin is the second, SG's city-less prefix the third.
        assert.equal(va.totals.locations, 3);
        assert.equal(va.asns.length, 1);
        const row = va.asns.find((x) => x.asNumber === 64500);
        assert.ok(row);
        assert.equal(row.prefixCount, 5);
        // The country-less prefix: kept out of prefixCount, named by unlocated.
        assert.equal(row.unlocated, 1);

        const vb = await overview.list(bTok);
        assert.equal(vb.totals.networks, 2);
        assert.equal(vb.totals.prefixes, 1);
        assert.equal(
          vb.asns.find((x) => x.asNumber === 64500)?.prefixCount ?? 0,
          0,
        );
        assert.equal(vb.asns.find((x) => x.asNumber === 64501)?.prefixCount, 1);
      },
    );

    await t.test(
      "the location total counts a place two records share once",
      async () => {
        // Review finding A12: each record's one pass collects its own
        // locations, and the total is the distinct ones across the records.
        const u = await user();
        const token = await full(u);
        const first = await record(u, 64580);
        const second = await record(u, 64581);
        const gone = await record(u, 64582);
        await tsuenWanDistrict();
        const tsuenWan = await addCity(u, "HK", "Tsuen Wan");
        // Another row with the same displayed place, and the same name in
        // another country or region, which is another place.
        const tsuenWanAgain = await addCity(u, "HK", "Tsuen Wan", "NTW");
        const elsewhere = await addCity(u, "SG", "Tsuen Wan");
        await addPrefix(u, first.id, "198.18.21.0/24", "HK", {
          city: tsuenWan,
        });
        await addPrefix(u, first.id, "198.18.22.0/24", "HK");
        await addPrefix(u, second.id, "198.18.23.0/24", "HK", {
          city: tsuenWanAgain,
          subdivision: "NTW",
        });
        await addPrefix(u, second.id, "198.18.24.0/24", "HK");
        await addPrefix(u, second.id, "198.18.25.0/24", "SG", {
          city: elsewhere,
        });
        // Neither an inactive prefix nor an unlocated one is a location.
        await addPrefix(u, second.id, "198.18.26.0/24", "SG", {
          active: false,
        });
        await addPrefix(u, second.id, "198.18.27.0/24", null);
        // A place only a record about to be deleted uses.
        await addPrefix(u, gone.id, "198.18.28.0/24", "SG");
        const totals = async () => (await overview.list(token)).totals;
        assert.deepEqual(await totals(), {
          networks: 3,
          prefixes: 6,
          locations: 4,
        });
        await admin.query(
          "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
          [gone.id],
        );
        // Hong Kong's Tsuen Wan, Hong Kong without a city, and Singapore's
        // Tsuen Wan.
        assert.deepEqual(await totals(), {
          networks: 2,
          prefixes: 5,
          locations: 3,
        });
        assert.deepEqual(
          (await overview.listWithStrips(token)).totals,
          await totals(),
        );
      },
    );

    await t.test(
      "the pending mark flips with provenance, not guesses",
      async () => {
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64510);

        // Never published and no feed line: publishing would only produce an
        // empty file, so nothing waits. An unlocated prefix is not a feed line.
        await addPrefix(u, asn.id, "198.51.100.0/24", null);
        const empty = await overview.list(token);
        assert.equal(empty.asns[0]?.pending, false);

        await addPrefix(u, asn.id, "203.0.113.0/24", "HK");
        const before = await overview.list(token);
        assert.equal(before.asns[0]?.pending, true); // never published, has lines

        const revision = (
          await admin.query<{ input_revision: number }>(
            "SELECT input_revision FROM user_asns WHERE id = $1",
            [asn.id],
          )
        ).rows[0].input_revision;
        await seedPublish(u, asn.id, revision);

        const published = await overview.list(token);
        assert.equal(published.asns[0]?.version, 1);
        const publishedAt = published.asns[0]?.publishedAt;
        // The date crossed a json_agg boundary: it must arrive as a real,
        // finite Date, never an ISO string or an Invalid Date that would
        // crash the page's Intl formatting on first render.
        assert.ok(publishedAt instanceof Date, "publishedAt is a Date");
        assert.ok(
          Number.isFinite(publishedAt.getTime()),
          "publishedAt carries a finite instant",
        );
        assert.equal(published.asns[0]?.pending, false); // revision still matches

        // A restore or a moderation flip moves only the fence revision: the
        // live bytes still match the annotations, so nothing waits.
        await admin.query(
          "UPDATE user_asns SET revision = revision + 1 WHERE id = $1",
          [asn.id],
        );
        const restored = await overview.list(token);
        assert.equal(restored.asns[0]?.pending, false);

        // The bump every feed-input write makes (a location edit, a sync that finds
        // a located prefix gone or back).
        await admin.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [asn.id],
        );
        const changed = await overview.list(token);
        assert.equal(changed.asns[0]?.pending, true);
      },
    );

    await t.test(
      "migration provenance (version and pointer, no job) stays pending",
      async () => {
        // The migration import's own shape: a successful version behind the
        // pointer with no feed_jobs row at all. The legacy bytes were never
        // verified against the imported annotations, so the cheap mark must
        // keep the record pending until the first real publish creates the
        // provenance it compares against.
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64511);
        const versionId = randomUUID();
        await admin.query(
          `INSERT INTO feed_versions
             (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
           VALUES ($1, $2, 1, 'successful', $3, 10, 1)`,
          [versionId, asn.id, sha],
        );
        await admin.query(
          "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
          [asn.id, versionId],
        );

        const list = await overview.list(token);
        const row = list.asns.find((x) => x.asNumber === 64511);
        assert.ok(row);
        assert.equal(row.version, 1); // the pointer serves it…
        assert.ok(row.publishedAt instanceof Date);
        assert.equal(row.pending, true); // …but no provenance backs it
      },
    );

    await t.test(
      "hasCandidate probes the pending candidate row by row",
      async () => {
        const u = await user();
        const token = await full(u);
        const seeded = await record(u, 64512);
        await record(u, 64513);
        const revision = (
          await admin.query<{ revision: number }>(
            "SELECT revision FROM user_asns WHERE id = $1",
            [seeded.id],
          )
        ).rows[0].revision;
        await admin.query(
          `INSERT INTO prefix_sync_candidates
             (user_asn_id, record_revision, input_digest, affected_prefix_ids, expires_at)
           VALUES ($1, $2, $3, '{}'::uuid[], now() + interval '10 minutes')`,
          [seeded.id, revision, sha],
        );

        for (const read of [
          () => overview.list(token),
          () => overview.listWithStrips(token),
        ]) {
          const page = await read();
          assert.equal(
            page.asns.find((x) => x.asNumber === 64512)?.hasCandidate,
            true,
          );
          assert.equal(
            page.asns.find((x) => x.asNumber === 64513)?.hasCandidate,
            false,
          );
        }
      },
    );

    await t.test(
      "soft-deleted rows vanish, blocked rows stay flagged",
      async () => {
        const u = await user();
        const token = await full(u);
        const keep = await record(u, 64520);
        const gone = await record(u, 64521);
        await admin.query(
          "UPDATE user_asns SET deleted_at = now() WHERE id = $1",
          [gone.id],
        );
        const flagged = await record(u, 64522);
        await admin.query(
          "UPDATE user_asns SET moderation_block = true WHERE id = $1",
          [flagged.id],
        );

        const list = await overview.list(token);
        assert.equal(list.totals.networks, 2);
        assert.deepEqual(
          list.asns.map((x) => x.asNumber).sort((x, y) => x - y),
          [64520, 64522],
        );
        assert.equal(
          list.asns.find((x) => x.asNumber === 64522)?.blocked,
          true,
        );
        assert.equal(
          list.asns.find((x) => x.asNumber === 64520)?.blocked,
          false,
        );
        assert.ok(keep.id);
      },
    );
    await t.test(
      "strips: same-city islands in CIDR order, sparse records carry cidrs",
      async () => {
        await admin.query(
          `INSERT INTO countries (code, name) VALUES ('JP','Japan'), ('DE','Germany')
           ON CONFLICT DO NOTHING`,
        );
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64530);
        await record(u, 64531);
        const namedCity = async (country: string, name: string) =>
          (
            await admin.query<{ id: string }>(
              `INSERT INTO cities (user_id, country_code, name)
               VALUES ($1, $2, $3) RETURNING id`,
              [u, country, name],
            )
          ).rows[0].id;
        const tokyo = await namedCity("JP", "Tokyo");
        const osaka = await namedCity("JP", "Osaka");

        // Seeded out of network order on purpose: the runs must come back in
        // CIDR order regardless of insert order, with IPv4 before IPv6.
        await addPrefix(u, asn.id, "198.20.2.0/24", "JP", { city: tokyo });
        await addPrefix(u, asn.id, "198.20.1.0/24", "JP", {
          city: tokyo, // adjacent after sorting: one island with .1
        });
        await addPrefix(u, asn.id, "198.20.3.0/24", "JP", { city: osaka });
        await addPrefix(u, asn.id, "198.20.4.0/24", "JP", {
          city: tokyo, // Tokyo again after Osaka: a second Tokyo run
        });
        await addPrefix(u, asn.id, "2001:db8:a::/48", "DE"); // country-level: city ''
        await addPrefix(u, asn.id, "198.20.5.0/24", null); // no country: never drawn
        await addPrefix(u, asn.id, "198.20.6.0/24", "JP", {
          city: tokyo,
          active: false, // not routed: never drawn
        });

        const page = await overview.listWithStrips(token);
        const row = page.asns.find((x) => x.asNumber === 64530);
        assert.ok(row);
        assert.equal(row.prefixCount, 5);
        assert.equal(row.unlocated, 1); // the null-country /24: same count, strips path
        assert.equal(row.strips.dense, false);

        // The details a sparse page brings are exactly what the card's own read
        // answers, so no click needs a request and neither side can disagree.
        const cardRead = new PostgresStripPrefix(store);
        for (const run of row.strips.runs) {
          assert.equal(run.details?.length, run.length);
          for (const [offset, detail] of (run.details ?? []).entries())
            assert.deepEqual(
              detail,
              await cardRead.get(token, row.id, run.start + offset),
            );
        }

        const shape = (runs: typeof row.strips.runs) =>
          runs.map((run) => {
            const copy = { ...run };
            delete copy.details;
            return copy;
          });
        assert.deepEqual(shape(row.strips.runs), [
          {
            country: "JP",
            countryName: "Japan",
            countryRetired: false,
            city: "Tokyo",
            start: 0,
            length: 2,
            cidrs: ["198.20.1.0/24", "198.20.2.0/24"],
          },
          {
            country: "JP",
            countryName: "Japan",
            countryRetired: false,
            city: "Osaka",
            start: 2,
            length: 1,
            cidrs: ["198.20.3.0/24"],
          },
          {
            country: "JP",
            countryName: "Japan",
            countryRetired: false,
            city: "Tokyo",
            start: 3,
            length: 1,
            cidrs: ["198.20.4.0/24"],
          },
          {
            country: "DE",
            countryName: "Germany",
            countryRetired: false,
            city: "",
            start: 4,
            length: 1,
            cidrs: ["2001:db8:a::/48"],
          },
        ]);

        // Zero-prefix record: an honest empty strip, never an error.
        const empty = page.asns.find((x) => x.asNumber === 64531);
        assert.ok(empty);
        assert.deepEqual(empty.strips, { dense: false, runs: [] });

        // Ownership: the same AS number under another account never leaks in.
        const other = await user();
        const otherToken = await full(other);
        const otherAsn = await record(other, 64530);
        await addPrefix(other, otherAsn.id, "203.0.113.0/24", "JP");
        const otherPage = await overview.listWithStrips(otherToken);
        const otherRow = otherPage.asns.find((x) => x.asNumber === 64530);
        assert.deepEqual(shape(otherRow?.strips.runs ?? []), [
          {
            country: "JP",
            countryName: "Japan",
            countryRetired: false,
            city: "",
            start: 0,
            length: 1,
            cidrs: ["203.0.113.0/24"],
          },
        ]);
        const ownAgain = await overview.listWithStrips(token);
        assert.equal(
          ownAgain.asns.find((x) => x.asNumber === 64530)?.strips.runs.length,
          4,
        );
      },
    );

    await t.test(
      "strips: past 160 prefixes the payload is runs only",
      async () => {
        await admin.query(
          `INSERT INTO countries (code, name) VALUES ('JP','Japan')
           ON CONFLICT DO NOTHING`,
        );
        const u = await user();
        const token = await full(u);
        const denseAsn = await record(u, 64540);
        const edgeAsn = await record(u, 64541);
        const tokyo = (
          await admin.query<{ id: string }>(
            `INSERT INTO cities (user_id, country_code, name)
             VALUES ($1, 'JP', 'Tokyo') RETURNING id`,
            [u],
          )
        ).rows[0].id;
        const seed = (asnId: string, count: number, base: string) =>
          admin.query(
            `INSERT INTO prefixes
               (user_id, user_asn_id, canonical_cidr, route_active, country_code, city_id)
             SELECT $1, $2, ($5 || i || '.0/24')::cidr, true, 'JP', $3
               FROM generate_series(1, $4) AS i`,
            [u, asnId, tokyo, count, base],
          );
        await seed(denseAsn.id, 161, "198.21.");
        await seed(edgeAsn.id, 160, "198.22.");

        const page = await overview.listWithStrips(token);
        const dense = page.asns.find((x) => x.asNumber === 64540);
        assert.ok(dense);
        assert.equal(dense.prefixCount, 161);
        assert.equal(dense.strips.dense, true);
        assert.equal(dense.strips.runs.length, 1);
        const denseRun = dense.strips.runs[0];
        assert.equal(denseRun.length, 161);
        assert.equal(denseRun.start, 0);
        assert.ok(!("cidrs" in denseRun)); // run-shaped payload, no per-block CIDR
        assert.ok(!("details" in denseRun));
        // Whether the country or region is retired rides on every run, dense
        // ones too: the legend and the card's title read it from the run.
        assert.equal(denseRun.countryRetired, false);
        await admin.query(
          "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'JP'",
        );
        try {
          const retired = (await overview.listWithStrips(token)).asns.find(
            (x) => x.asNumber === 64540,
          );
          assert.equal(retired?.strips.runs.length, 1);
          assert.equal(retired?.strips.runs[0].countryRetired, true);
          assert.ok(!("details" in (retired?.strips.runs[0] ?? {})));
        } finally {
          await admin.query(
            "UPDATE countries SET retired_at = NULL WHERE code = 'JP'",
          );
        }

        // The threshold itself: exactly 160 stays sparse and lists every block.
        const edge = page.asns.find((x) => x.asNumber === 64541);
        assert.ok(edge);
        assert.equal(edge.strips.dense, false);
        assert.equal(edge.strips.runs.length, 1);
        assert.equal(edge.strips.runs[0].cidrs?.length, 160);
      },
    );

    await t.test(
      "strips: a retired code reads empty on the card's line, as the card reads it",
      async () => {
        await admin.query(
          `INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('AD','Andorra')
           ON CONFLICT DO NOTHING`,
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name)
           VALUES ('HK','NKT','Kwai Tsing District'), ('AD','07','Andorra la Vella')
           ON CONFLICT DO NOTHING`,
        );
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64560);
        // The Andorran prefix has the owner's city: the title keeps it when
        // the line can no longer print it.
        const vella = (
          await admin.query<{ id: string }>(
            `INSERT INTO cities (user_id, country_code, subdivision_code, name)
             VALUES ($1, 'AD', '07', 'Andorra la Vella') RETURNING id`,
            [u],
          )
        ).rows[0].id;
        await admin.query(
          `INSERT INTO prefixes
             (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code, city_id)
           VALUES ($1, $2, '192.0.2.0/24', true, 'AD', '07', $3),
                  ($1, $2, '203.0.113.0/24', true, 'HK', 'NKT', NULL)`,
          [u, asn.id, vella],
        );
        const cardRead = new PostgresStripPrefix(store);
        const read = async () => {
          const row = (await overview.listWithStrips(token)).asns.find(
            (x) => x.asNumber === 64560,
          );
          assert.ok(row);
          const details = row.strips.runs.flatMap((run) => run.details ?? []);
          // A sparse page brings the card's own read, retired codes included.
          for (const [index, detail] of details.entries())
            assert.deepEqual(detail, await cardRead.get(token, row.id, index));
          return {
            runs: row.strips.runs.map((run) => [
              run.country,
              run.countryName,
              run.city,
              run.countryRetired,
            ]),
            lines: details.map((detail) =>
              [
                detail.cidr,
                detail.country,
                detail.region,
                detail.city,
                detail.postal,
              ].join(","),
            ),
            // What the card's title reads: the stored names and the status.
            titles: details.map((detail) => [
              detail.cityName,
              detail.countryName,
              detail.countryRetired,
            ]),
          };
        };
        assert.deepEqual(await read(), {
          runs: [
            ["AD", "Andorra", "Andorra la Vella", false],
            ["HK", "Hong Kong", "", false],
          ],
          lines: [
            "192.0.2.0/24,AD,AD-07,Andorra la Vella,",
            "203.0.113.0/24,HK,HK-NKT,,",
          ],
          titles: [
            ["Andorra la Vella", "Andorra", false],
            ["", "Hong Kong", false],
          ],
        });
        // An ISO 3166 sync retires Andorra and HK-NKT (epic 10, story 2): the
        // line prints through generation's rule — nothing of Andorra's
        // location, the owner's city included (review finding A4), and Hong
        // Kong without its region — while the strip still draws and names
        // each country, the run and the title say Andorra is retired, and the
        // title keeps the stored city (A8).
        await admin.query(
          "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
        );
        await admin.query(
          "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
        );
        assert.deepEqual(await read(), {
          runs: [
            ["AD", "Andorra", "Andorra la Vella", true],
            ["HK", "Hong Kong", "", false],
          ],
          lines: ["192.0.2.0/24,,,,", "203.0.113.0/24,HK,,,"],
          titles: [
            ["Andorra la Vella", "Andorra", true],
            ["", "Hong Kong", false],
          ],
        });
        await admin.query(
          "UPDATE countries SET retired_at = NULL WHERE code = 'AD'",
        );
        await admin.query(
          "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'HK' AND code = 'NKT'",
        );
      },
    );

    await t.test(
      "the retired count keeps the CSV mouth and falls as prefixes are fixed",
      async () => {
        // Epic 10 story 3: how many live prefixes use a code ISO 3166 no longer
        // lists, the hint under the record's strip and in its header.
        await admin.query(
          `INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'), ('AD','Andorra')
           ON CONFLICT DO NOTHING`,
        );
        await admin.query(
          `INSERT INTO subdivisions (country_code, code, name)
           VALUES ('HK','NKT','Kwai Tsing District'), ('HK','KKC','Kowloon City'),
                  ('AD','07','Andorra la Vella')
           ON CONFLICT DO NOTHING`,
        );
        const u = await user();
        const token = await full(u);
        const asn = await record(u, 64570);
        const other = await record(u, 64571);
        const insert = (
          asnId: string,
          cidr: string,
          country: string | null,
          subdivision: string | null,
          active = true,
        ) =>
          admin
            .query<{ id: string }>(
              `INSERT INTO prefixes
                 (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code)
               VALUES ($1, $2, $3::cidr, $4, $5, $6) RETURNING id`,
              [u, asnId, cidr, active, country, subdivision],
            )
            .then((result) => result.rows[0].id);
        // Nine live prefixes on HK-NKT, as production's HK record has, beside an
        // inactive one the feed never prints, one on a valid code, one without
        // a location, and two in Andorra, one on AD-07 and one on the country
        // alone; the other record has a valid one.
        const nkt: string[] = [];
        for (let index = 1; index <= 9; index += 1)
          nkt.push(await insert(asn.id, `198.18.${index}.0/24`, "HK", "NKT"));
        await insert(asn.id, "198.18.10.0/24", "HK", "NKT", false);
        await insert(asn.id, "198.18.11.0/24", "HK", "KKC");
        await insert(asn.id, "198.18.12.0/24", null, null);
        await insert(asn.id, "198.18.13.0/24", "AD", "07");
        await insert(asn.id, "198.18.14.0/24", "AD", null);
        await insert(other.id, "198.19.1.0/24", "HK", "KKC");

        const counts = async () => {
          const plain = await overview.list(token);
          const withStrips = await overview.listWithStrips(token);
          const of = (rows: { asNumber: number; retired: number }[]) =>
            rows
              .filter((row) => row.asNumber === 64570 || row.asNumber === 64571)
              .map((row) => [row.asNumber, row.retired]);
          // Both reads come from the one aggregate statement.
          assert.deepEqual(of(withStrips.asns), of(plain.asns));
          return Object.fromEntries(of(plain.asns));
        };

        // Nothing retired: no count, so no hint.
        assert.deepEqual(await counts(), { 64570: 0, 64571: 0 });

        // Only the country retired (review finding V2): the country branch
        // alone counts both Andorran prefixes, the one on the country alone
        // and the one on AD-07, whose subdivision is still current.
        await admin.query(
          "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
        );
        assert.deepEqual(await counts(), { 64570: 2, 64571: 0 });
        await admin.query(
          "UPDATE countries SET retired_at = NULL WHERE code = 'AD'",
        );
        assert.deepEqual(await counts(), { 64570: 0, 64571: 0 });

        // HK-NKT retired: the nine live ones; the inactive one does not count.
        await admin.query(
          "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
        );
        assert.deepEqual(await counts(), { 64570: 9, 64571: 0 });
        // A retired country counts its prefixes once, even when their
        // subdivision is retired too.
        await admin.query(
          "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
        );
        await admin.query(
          "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'AD' AND code = '07'",
        );
        assert.deepEqual(await counts(), { 64570: 11, 64571: 0 });
        // The located total and the unlocated hint are unchanged by any of it.
        const row = (await overview.list(token)).asns.find(
          (x) => x.asNumber === 64570,
        );
        // Nine on HK-NKT, one on HK-KKC and the two Andorran ones.
        assert.equal(row?.prefixCount, 12);
        assert.equal(row?.unlocated, 1);
        await admin.query(
          "UPDATE countries SET retired_at = NULL WHERE code = 'AD'",
        );
        await admin.query(
          "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'AD'",
        );
        assert.deepEqual(await counts(), { 64570: 9, 64571: 0 });

        // The owner fixes them through the location write: clearing the
        // subdivision or changing it each takes one off, and the count is gone
        // at zero.
        const prefixes = new PostgresPrefixes(store);
        await prefixes.setLocation(token, asn.id, nkt[0], {
          countryCode: "HK",
        });
        assert.deepEqual(await counts(), { 64570: 8, 64571: 0 });
        await prefixes.setLocation(token, asn.id, nkt[1], {
          countryCode: "HK",
          subdivisionCode: "KKC",
        });
        assert.deepEqual(await counts(), { 64570: 7, 64571: 0 });
        // Keeping the code, as a save that changes something else does, keeps
        // the count.
        await prefixes.setLocation(token, asn.id, nkt[2], {
          countryCode: "HK",
          subdivisionCode: "NKT",
        });
        assert.deepEqual(await counts(), { 64570: 7, 64571: 0 });
        for (const id of nkt.slice(2))
          await prefixes.setLocation(token, asn.id, id, {});
        assert.deepEqual(await counts(), { 64570: 0, 64571: 0 });
        await admin.query(
          "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'HK' AND code = 'NKT'",
        );
      },
    );
  } finally {
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    await admin.release();
    await root.end();
  }
});
