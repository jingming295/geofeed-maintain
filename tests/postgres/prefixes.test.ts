import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import {
  parseAsnId,
  parseCidr,
  cidrMaxLength,
  defaultPrefixSort,
  pageSort,
  parseListQuery,
  prefixLimitDefault,
  prefixLimitMax,
} from "../../src/modules/catalog/domain/prefix";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";
import { prefixHandlers } from "../../src/server/catalog/http";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const path = (asnId: string) =>
  `https://catalog.example/api/manage/asns/${asnId}/prefixes`;
// Test-only verifier, identical to the identity suite: no production adapter is
// involved and no cryptographic material is created here.
const fixture: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now;
    assert.ok(context.userId && context.authVersion > 0);
    if (context.purpose === "full") assert.ok(context.sessionId);
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};
const invalid = (fn: () => unknown) =>
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof CatalogFailure && error.code === "invalid_request",
  );

test(
  "PostgreSQL prefixes under user-owned ASNs",
  { timeout: 120_000 },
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
      const prefixes = new PostgresPrefixes(store);
      const handlers = prefixHandlers(() => ({ prefixes, origin }));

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
      const counted = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM prefixes WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      const orderedIds = async (asnId: string) =>
        (
          await admin.query(
            "SELECT id FROM prefixes WHERE user_asn_id=$1 ORDER BY canonical_cidr, id",
            [asnId],
          )
        ).rows.map((row) => row.id) as string[];
      const get = (token: string | undefined, url: string) =>
        new Request(
          url,
          token
            ? { headers: { cookie: `geofeed_pg_session=${token}` } }
            : undefined,
        );
      async function seed(userId: string, asnId: string, cidr: string) {
        await admin.query(
          "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1,$2,$3::cidr)",
          [userId, asnId, cidr],
        );
      }
      const page = async (token: string, asnId: string, search: string) => {
        const response = await handlers.list(
          get(token, `${path(asnId)}${search}`),
          asnId,
        );
        assert.equal(response.status, 200, search);
        assert.equal(response.headers.get("cache-control"), "no-store");
        return (await response.json()).data as {
          prefixes: { id: string; cidr: string }[];
          nextAfter: string | null;
        };
      };
      const cidrs = (rows: { cidr: string }[]) => rows.map((row) => row.cidr);

      const a = await user();
      const b = await user();
      const sessionA = await full(a);
      const sessionB = await full(b);
      const asnA = await asn(a, 64500);
      const asnB = await asn(b, 64500);

      await t.test(
        "CIDR parser mirrors PostgreSQL cidr semantics",
        async () => {
          const valid = [
            "192.0.2.0/24",
            "0.0.0.0/0",
            "0.0.0.0/32",
            "10.0.0.0/8",
            "255.255.255.255/32",
            "255.255.255.254/31",
            "198.51.100.64/26",
            " 192.0.2.0/24 ",
            "2001:0db8:0000::/48",
            "2001:DB8::/48",
            "2001:db8:0:0:0:0:0:0/32",
            "::/0",
            "::/128",
            "::1/128",
            "64:ff9b::/96",
            "::ffff:192.0.2.0/120",
            "0:0:0:0:0:ffff:255.255.255.255/128",
            // Mixed-case, hex-tail and embedded-IPv4 equivalences the column
            // canonicalizes; the parser and PostgreSQL must keep agreeing.
            "::FFFF:192.0.2.0/120",
            "::ffff:c000:200/120",
            "1:2:3:4:5::1.2.3.4/128",
            "2001:DB8:0:0:0:0:0:0/32",
          ];
          for (const value of valid) {
            assert.equal(
              parseCidr(value),
              value.trim(),
              `expected valid: ${JSON.stringify(value)}`,
            );
            // Everything the domain accepts must also be accepted by the column,
            // so a 400 can never disagree with a 22P02.
            await admin.query("SELECT $1::cidr", [value.trim()]);
          }
          for (const value of [
            // Bare addresses: an explicit /len is required.
            "192.0.2.0",
            "2001:db8::",
            "::1",
            "",
            " ",
            // Host bits right of the mask.
            "192.0.2.1/24",
            "10.1.2.3/8",
            "198.51.100.191/26",
            "2001:db8::1/48",
            "::ffff:192.0.2.1/120",
            // Mask out of range or malformed.
            "10.0.0.0/33",
            "2001:db8::/129",
            "10.0.0.0/-1",
            "10.0.0.0/",
            "/24",
            "10.0.0.0//24",
            "10.0.0.0/24/24",
            "10.0.0.0/+24",
            "10.0.0.0/ 24",
            "10.0.0.0/08",
            // Dotted quad shape and range.
            "010.0.0.0/8",
            "10.00.0.0/8",
            "10.0.0/8",
            "10.0.0.0.0/8",
            "10.0.0.256/24",
            "300.0.0.0/24",
            "10.0.0.-1/24",
            // IPv6 structure.
            "1:2:3:4:5:6:7:8:9/64",
            "1:2:3:4:5:6:7:8:9::/64",
            "12345::/64",
            "g::/64",
            "1::2::3/64",
            ":1:2:3:4:5:6:7:8/64",
            "1:2:3:4:5:6:7:8:/64",
            "1:2:3:4:5:6:7:1.2.3.4/64",
            "1.2.3.4::5/64",
            "::%eth0/64",
            "192.0.2.0/24,1",
            42,
            null,
            true,
            [],
            {},
          ] as unknown[])
            invalid(() => parseCidr(value));
        },
      );

      await t.test("record ids are strict lower-case UUIDs", () => {
        assert.equal(parseAsnId(asnA), asnA);
        for (const value of ["zzz", asnA.toUpperCase(), 42, null] as unknown[])
          invalid(() => parseAsnId(value));
      });

      await t.test(
        "list query clamps limit and enforces a strict cursor shape",
        () => {
          const query = (search: string) =>
            parseListQuery(new URL(`https://catalog.example/x${search}`));
          assert.deepEqual(query(""), {
            limit: prefixLimitDefault,
            after: null,
            q: null,
            sort: "network",
          });
          assert.equal(query("?limit=1").limit, 1);
          assert.equal(query("?limit=0").limit, 1);
          assert.equal(query(`?limit=${prefixLimitMax}`).limit, prefixLimitMax);
          assert.equal(query("?limit=10000").limit, prefixLimitMax);
          const cursor = `192.0.2.0/24,${asnA}`;
          assert.deepEqual(
            query(`?after=${encodeURIComponent(cursor)}`).after,
            {
              cidr: "192.0.2.0/24",
              id: asnA,
            },
          );
          for (const search of [
            "?limit=abc",
            "?limit=-1",
            "?limit=1.5",
            "?limit=+1",
            "?limit=%205",
            "?limit=",
            "?limit=1&limit=2",
            "?after=garbage",
            "?after=",
            "?after=a,b,c",
            "?after=192.0.2.1%2F24," + asnA,
            "?after=192.0.2.0%2F24,notauuid",
            "?after=192.0.2.0%2F24," + asnA + "&after=192.0.2.0%2F24," + asnA,
            "?foo=1",
            "?asnId=" + asnA,
            "?q=a&q=b",
            "?q=&q=",
            `?q=${"a".repeat(cidrMaxLength + 1)}`,
            "?q=%00",
            "?q=82.22%00",
          ])
            invalid(() => query(search));
          assert.equal(query("?q=").q, null);
          assert.equal(query("?q=%20%20%09").q, null);
          assert.equal(query(`?q=${" ".repeat(cidrMaxLength + 1)}`).q, null);
          assert.equal(query("?q=%2082.22%20").q, "82.22");
          assert.equal(query("?q=%25").q, "%");
          assert.equal(
            query(`?q=${"a".repeat(cidrMaxLength)}`).q,
            "a".repeat(cidrMaxLength),
          );
        },
      );

      await t.test(
        "sort is one known order, and a cursor belongs to its own order",
        () => {
          const query = (search: string) =>
            parseListQuery(new URL(`https://catalog.example/x${search}`));
          assert.equal(defaultPrefixSort, "network");
          for (const sort of ["network", "-network", "location", "-location"])
            assert.equal(query(`?sort=${sort}`).sort, sort);
          const network = `192.0.2.0/24,${asnA}`;
          // A network cursor reads the same under either network direction,
          // with no country field at all.
          for (const sort of ["", "&sort=network", "&sort=-network"])
            assert.deepEqual(
              query(`?after=${encodeURIComponent(network)}${sort}`).after,
              { cidr: "192.0.2.0/24", id: asnA },
              sort,
            );
          for (const sort of ["location", "-location"]) {
            assert.deepEqual(
              query(
                `?sort=${sort}&after=${encodeURIComponent(`US,${network}`)}`,
              ).after,
              { cidr: "192.0.2.0/24", id: asnA, countryCode: "US" },
            );
            // An unlocated row's cursor has an empty code.
            assert.deepEqual(
              query(`?sort=${sort}&after=${encodeURIComponent(`,${network}`)}`)
                .after,
              { cidr: "192.0.2.0/24", id: asnA, countryCode: null },
            );
          }
          for (const search of [
            "?sort=country",
            "?sort=",
            "?sort=Location",
            "?sort=%20location",
            "?sort=location%20",
            "?sort=--network",
            "?sort=+network",
            "?sort=network&sort=network",
            "?sort=location&sort=-location",
            // A cursor of the other order.
            `?sort=location&after=${encodeURIComponent(network)}`,
            `?sort=-location&after=${encodeURIComponent(network)}`,
            `?after=${encodeURIComponent(`US,${network}`)}`,
            `?sort=-network&after=${encodeURIComponent(`US,${network}`)}`,
            `?after=${encodeURIComponent(`,${network}`)}`,
            // A location cursor's own shape.
            `?sort=location&after=${encodeURIComponent(`us,${network}`)}`,
            `?sort=location&after=${encodeURIComponent(`USA,${network}`)}`,
            `?sort=location&after=${encodeURIComponent(`U,${network}`)}`,
            `?sort=location&after=${encodeURIComponent(`US,192.0.2.1/24,${asnA}`)}`,
            `?sort=location&after=${encodeURIComponent(`US,,${asnA}`)}`,
            `?sort=location&after=${encodeURIComponent(`US,192.0.2.0/24,notauuid`)}`,
            `?sort=location&after=${encodeURIComponent(`US,US,${network}`)}`,
            "?sort=location&after=",
          ])
            invalid(() => query(search));

          // The page reads its own address leniently: anything else is the
          // default order.
          for (const sort of ["network", "-network", "location", "-location"])
            assert.equal(pageSort(sort), sort);
          for (const value of [
            undefined,
            "",
            "junk",
            "Location",
            ["location"],
            ["location", "-location"],
            null,
            42,
          ])
            assert.equal(pageSort(value), "network");
        },
      );

      await t.test(
        "there is no manual add path: the route answers GET only and nothing can write",
        async () => {
          // Next answers 405 for a method the route module does not export. The
          // module is server-only, so its exports are read from the source.
          const route = readFileSync(
            "src/app/api/manage/asns/[asnId]/prefixes/route.ts",
            "utf8",
          );
          assert.deepEqual(
            [
              ...route.matchAll(
                /^export\s+(?:async\s+function|const)\s+([A-Z]+)/gm,
              ),
            ].map((match) => match[1]),
            ["GET"],
          );
          assert.ok(!("add" in handlers));
          assert.ok(!("add" in prefixes));
        },
      );

      await t.test(
        "the owner lists canonical text in network order, on every account's own record",
        async () => {
          await seed(a, asnA, "192.0.2.0/24");
          await seed(a, asnA, "2001:0db8:0000::/48");
          await seed(a, asnA, "198.51.100.0/24");
          await seed(b, asnB, "198.51.100.0/24");
          const listed = await handlers.list(
            get(sessionA.token, `${path(asnA)}?limit=50`),
            asnA,
          );
          assert.equal(listed.status, 200);
          assert.equal(listed.headers.get("cache-control"), "no-store");
          const text = await listed.text();
          assert.ok(!text.includes(sessionA.token));
          assert.ok(!text.includes(sessionA.session.id));
          // cidr order is network order, so IPv4 sorts before IPv6.
          assert.deepEqual(cidrs(JSON.parse(text).data.prefixes), [
            "192.0.2.0/24",
            "198.51.100.0/24",
            "2001:db8::/48",
          ]);
          assert.equal(await counted(asnB), 1);
        },
      );

      await t.test(
        "search matches the CIDR text across the whole record, as data",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64530);
          const token = session.token;
          // 120 rows that sort first, so everything else is past the first page.
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr)
             SELECT $1, $2, ('10.0.0.' || g || '/32')::cidr
             FROM generate_series(0, 119) AS g`,
            [id, target],
          );
          for (const cidr of [
            "82.22.62.17/32",
            "82.22.17.0/24",
            "198.51.100.0/24",
            "2001:DB8:ABCD::/48",
          ])
            await seed(id, target, cidr);
          const beforeRevision = (
            await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
              target,
            ])
          ).rows[0].revision;

          // A hit past the first page, without ever reading that page.
          const unfiltered = await page(token, target, "");
          assert.ok(!cidrs(unfiltered.prefixes).includes("82.22.62.17/32"));
          const hit = await page(token, target, "?q=82.22");
          assert.deepEqual(cidrs(hit.prefixes), [
            "82.22.17.0/24",
            "82.22.62.17/32",
          ]);
          assert.equal(hit.nextAfter, null);

          // Substring anywhere, and case-insensitive for IPv6.
          for (const [search, expected] of [
            ["?q=.62.17", ["82.22.62.17/32"]],
            ["?q=abcd", ["2001:db8:abcd::/48"]],
            ["?q=ABCD", ["2001:db8:abcd::/48"]],
            ["?q=2001%3ADB8", ["2001:db8:abcd::/48"]],
            ["?q=%2F48", ["2001:db8:abcd::/48"]],
            ["?q=%2082.22.17%20", ["82.22.17.0/24"]],
          ] as [string, string[]][])
            assert.deepEqual(
              cidrs((await page(token, target, search)).prefixes),
              expected,
              search,
            );

          // Paged search keeps its order and never strays outside the matches.
          const walked: string[] = [];
          const lengths: number[] = [];
          let after: string | null = null;
          do {
            const data: Awaited<ReturnType<typeof page>> = await page(
              token,
              target,
              `?limit=50&q=10.0.0.${after ? `&after=${encodeURIComponent(after)}` : ""}`,
            );
            lengths.push(data.prefixes.length);
            walked.push(...cidrs(data.prefixes));
            after = data.nextAfter;
            assert.ok(lengths.length <= 5, "the walk must terminate");
          } while (after !== null);
          assert.deepEqual(lengths, [50, 50, 20]);
          assert.equal(new Set(walked).size, 120);
          assert.ok(walked.every((cidr) => cidr.startsWith("10.0.0.")));
          assert.equal(walked[1], "10.0.0.1/32");

          // Wildcards and the escape character match themselves: nothing here.
          for (const search of [
            "?q=%25",
            "?q=_",
            "?q=%5C",
            "?q=8%252",
            "?q=8_",
          ]) {
            const data = await page(token, target, search);
            assert.deepEqual(data, { prefixes: [], nextAfter: null }, search);
          }

          // Blank is no search at all.
          for (const search of ["?q=", "?q=%20%20", "?q=%09"])
            assert.deepEqual(await page(token, target, search), unfiltered);

          // No match is an honest empty list.
          assert.deepEqual(await page(token, target, "?q=203.0.113"), {
            prefixes: [],
            nextAfter: null,
          });

          // A search never writes.
          assert.equal(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                target,
              ])
            ).rows[0].revision,
            beforeRevision,
          );
        },
      );

      await t.test(
        "a bad search is refused before any read; a foreign one stays the same 404",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64531);
          await seed(id, target, "203.0.113.0/24");
          // A second record of the same account and a foreign record both hold
          // a matching network; neither may leak into this record's results.
          const sibling = await asn(id, 64532);
          await seed(id, sibling, "203.0.113.128/25");
          assert.deepEqual(
            cidrs((await page(session.token, target, "?q=203.0")).prefixes),
            ["203.0.113.0/24"],
          );

          const deadPool = createPostgresPool({ ...config, searchPath: name });
          await deadPool.end();
          const dead = prefixHandlers(() => ({
            prefixes: new PostgresPrefixes(new PostgresIdentityStore(deadPool)),
            origin,
          }));
          for (const search of [
            `?q=${"a".repeat(cidrMaxLength + 1)}`,
            "?q=a&q=b",
            "?q=%00",
          ]) {
            // The dead pool would answer 503 if a transaction had been opened.
            for (const api of [handlers, dead]) {
              const response = await api.list(
                get(session.token, `${path(target)}${search}`),
                target,
              );
              assert.equal(response.status, 400, search);
              assert.equal(response.headers.get("cache-control"), "no-store");
              assert.equal((await response.json()).code, "invalid_request");
            }
          }
          // The longest allowed search is merely a search that finds nothing.
          assert.deepEqual(
            await page(
              session.token,
              target,
              `?q=${"a".repeat(cidrMaxLength)}`,
            ),
            { prefixes: [], nextAfter: null },
          );

          const plain = await handlers.list(
            get(session.token, path(asnB)),
            asnB,
          );
          assert.equal(plain.status, 404);
          const notFound = await plain.text();
          for (const asnId of [asnB, randomUUID()]) {
            const response = await handlers.list(
              get(session.token, `${path(asnId)}?q=198.51`),
              asnId,
            );
            assert.equal(response.status, 404);
            assert.equal(await response.text(), notFound);
          }

          // An anonymous caller learns nothing about the search either.
          assert.equal(
            (
              await handlers.list(
                get(undefined, `${path(target)}?q=a&q=b`),
                target,
              )
            ).status,
            401,
          );
        },
      );

      await t.test(
        "the whole record sorts by network or by country or region name, both ways, across pages",
        async () => {
          const id = await user();
          const session = await full(id);
          const token = session.token;
          const target = await asn(id, 64540);
          // Names that byte order would get wrong: "Åland Islands" belongs with
          // the A's and a lower-case "bahamas" with the B's (the database is
          // C.UTF-8). Two countries share a name, so the code breaks the tie,
          // and a retired one sorts by the name it keeps.
          await admin.query(
            `INSERT INTO countries (code, name) VALUES
               ('AX', 'Åland Islands'), ('BS', 'bahamas'), ('DE', 'Germany'),
               ('HK', 'Hong Kong'), ('JP', 'Japan'), ('SG', 'Singapore'),
               ('QN', 'Testland'), ('QM', 'Testland'), ('US', 'United States')`,
          );
          await admin.query(
            "INSERT INTO countries (code, name, retired_at) VALUES ('AN', 'Netherlands Antilles', clock_timestamp())",
          );
          // Location ascending, each group in network order; the unlocated
          // group comes first. The network order of the cidrs disagrees with
          // the countries' on purpose.
          const groups: [string | null, string[]][] = [
            [null, ["10.0.0.0/8", "192.0.2.0/24", "2001:db8:ff::/48"]],
            ["AX", ["198.51.100.0/24"]],
            ["BS", ["203.0.113.0/24"]],
            ["DE", ["9.0.0.0/8", "2001:db8:1::/48"]],
            ["HK", ["100.64.0.0/10"]],
            ["JP", ["11.0.0.0/8", "172.16.0.0/12"]],
            ["AN", ["12.0.0.0/8"]],
            ["SG", ["8.0.0.0/8"]],
            ["QM", ["13.0.0.0/8", "14.0.0.0/8"]],
            ["QN", ["15.0.0.0/8"]],
            ["US", ["1.0.0.0/8", "2001:db8:2::/48"]],
          ];
          // Inserted backwards, so neither insertion nor id order helps.
          for (const [code, list] of [...groups].reverse())
            for (const cidr of [...list].reverse())
              await admin.query(
                "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code) VALUES ($1,$2,$3::cidr,$4)",
                [id, target, cidr, code],
              );
          const revisionBefore = (
            await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
              target,
            ])
          ).rows[0].revision;
          const ascending = groups.flatMap(([, list]) => list);
          const descending = [...groups.slice(1).reverse(), groups[0]].flatMap(
            ([, list]) => list,
          );
          const network = (
            await admin.query(
              "SELECT canonical_cidr::text AS cidr FROM prefixes WHERE user_asn_id=$1 ORDER BY canonical_cidr, id",
              [target],
            )
          ).rows.map((row) => row.cidr as string);
          assert.equal(network.length, ascending.length);
          const expected: Record<string, string[]> = {
            network,
            "-network": [...network].reverse(),
            location: ascending,
            "-location": descending,
          };

          for (const [sort, order] of Object.entries(expected)) {
            // One page holds everything.
            const whole = await page(token, target, `?limit=200&sort=${sort}`);
            assert.deepEqual(cidrs(whole.prefixes), order, sort);
            assert.equal(whole.nextAfter, null);
            // Two at a time to the end: every row once, the order intact.
            const walked: string[] = [];
            const ids: string[] = [];
            let after: string | null = null;
            let requests = 0;
            do {
              const data: Awaited<ReturnType<typeof page>> = await page(
                token,
                target,
                `?limit=2&sort=${sort}${after ? `&after=${encodeURIComponent(after)}` : ""}`,
              );
              requests += 1;
              assert.ok(requests <= order.length, "the walk must terminate");
              assert.ok(data.prefixes.length <= 2);
              walked.push(...cidrs(data.prefixes));
              ids.push(...data.prefixes.map((row) => row.id));
              after = data.nextAfter;
              if (after !== null)
                assert.match(
                  after,
                  sort.endsWith("location")
                    ? /^([A-Z]{2})?,[^,]+,[0-9a-f-]{36}$/
                    : /^[^,]+,[0-9a-f-]{36}$/,
                  sort,
                );
            } while (after !== null);
            assert.deepEqual(walked, order, `walk ${sort}`);
            assert.equal(new Set(ids).size, ids.length);
          }

          // A location cursor carries the code of its row, empty when unlocated.
          const first = await page(token, target, "?limit=2&sort=location");
          assert.equal(
            first.nextAfter,
            `,${first.prefixes[1].cidr},${first.prefixes[1].id}`,
          );
          const fromUs = await page(token, target, "?limit=1&sort=-location");
          assert.equal(
            fromUs.nextAfter,
            `US,1.0.0.0/8,${fromUs.prefixes[0].id}`,
          );

          // A search keeps the order and only the matches.
          assert.deepEqual(
            cidrs(
              (await page(token, target, "?q=2001&sort=location")).prefixes,
            ),
            ["2001:db8:ff::/48", "2001:db8:1::/48", "2001:db8:2::/48"],
          );
          assert.deepEqual(
            cidrs(
              (await page(token, target, "?q=2001&sort=-location")).prefixes,
            ),
            ["2001:db8:2::/48", "2001:db8:1::/48", "2001:db8:ff::/48"],
          );
          const searched: string[] = [];
          let after: string | null = null;
          do {
            const data: Awaited<ReturnType<typeof page>> = await page(
              token,
              target,
              `?limit=1&q=.0.0.0%2F8&sort=-location${after ? `&after=${encodeURIComponent(after)}` : ""}`,
            );
            searched.push(...cidrs(data.prefixes));
            after = data.nextAfter;
            assert.ok(searched.length <= 20, "the walk must terminate");
          } while (after !== null);
          assert.deepEqual(
            searched,
            descending.filter((cidr) => cidr.endsWith(".0.0.0/8")),
          );

          // Without a sort the answer is the network order, byte for byte the
          // same as asking for it, cursor included.
          for (const search of ["?limit=3", "?limit=3&q=0"]) {
            const plain = await handlers.list(
              get(token, `${path(target)}${search}`),
              target,
            );
            const explicit = await handlers.list(
              get(token, `${path(target)}${search}&sort=network`),
              target,
            );
            const text = await plain.text();
            assert.equal(text, await explicit.text());
            assert.match(
              JSON.parse(text).data.nextAfter,
              /^[0-9.]+\/[0-9]+,[0-9a-f-]{36}$/,
            );
          }

          // Sorting never writes.
          assert.equal(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                target,
              ])
            ).rows[0].revision,
            revisionBefore,
          );

          // A bad sort or a cursor of the other order is refused before any
          // transaction: the dead pool would answer 503 otherwise.
          const deadPool = createPostgresPool({ ...config, searchPath: name });
          await deadPool.end();
          const dead = prefixHandlers(() => ({
            prefixes: new PostgresPrefixes(new PostgresIdentityStore(deadPool)),
            origin,
          }));
          const networkCursor = encodeURIComponent(`1.0.0.0/8,${id}`);
          const locationCursor = encodeURIComponent(`US,1.0.0.0/8,${id}`);
          for (const search of [
            "?sort=country",
            "?sort=",
            "?sort=network&sort=network",
            `?sort=location&after=${networkCursor}`,
            `?after=${locationCursor}`,
            `?sort=-network&after=${locationCursor}`,
          ])
            for (const api of [handlers, dead]) {
              const response = await api.list(
                get(token, `${path(target)}${search}`),
                target,
              );
              assert.equal(response.status, 400, search);
              assert.equal(response.headers.get("cache-control"), "no-store");
              assert.equal((await response.json()).code, "invalid_request");
            }
          // An anonymous caller still learns nothing about the sort.
          assert.equal(
            (
              await handlers.list(
                get(undefined, `${path(target)}?sort=country`),
                target,
              )
            ).status,
            401,
          );
        },
      );

      await t.test(
        "foreign, unknown and malformed asnId never leak ownership",
        async () => {
          // A foreign asnId lists nothing and answers exactly like an unknown one.
          const foreignList = await handlers.list(
            get(sessionA.token, path(asnB)),
            asnB,
          );
          assert.equal(foreignList.status, 404);
          assert.equal(foreignList.headers.get("cache-control"), "no-store");
          const foreignBody = await foreignList.text();
          assert.equal(JSON.parse(foreignBody).code, "not_found");

          const unknown = randomUUID();
          const unknownList = await handlers.list(
            get(sessionA.token, path(unknown)),
            unknown,
          );
          assert.equal(unknownList.status, 404);
          assert.equal(await unknownList.text(), foreignBody);

          for (const malformed of ["not-a-uuid", asnA.toUpperCase(), ""])
            assert.equal(
              (
                await handlers.list(
                  get(sessionA.token, path(malformed)),
                  malformed,
                )
              ).status,
              400,
            );
        },
      );

      await t.test("a soft-deleted ASN answers 404 on the list", async () => {
        const id = await user();
        const session = await full(id);
        const target = await asn(id, 64515);
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
          [target],
        );
        const list = await handlers.list(
          get(session.token, path(target)),
          target,
        );
        assert.equal(list.status, 404);
        assert.equal(list.headers.get("cache-control"), "no-store");
        assert.equal((await list.json()).code, "not_found");
      });

      await t.test("an inactive ASN still lists its prefixes", async () => {
        // Record-level route status is not a read lock.
        const id = await user();
        const session = await full(id);
        const target = await asn(id, 64516);
        await seed(id, target, "203.0.113.0/25");
        await admin.query(
          "UPDATE user_asns SET status='inactive' WHERE id=$1",
          [target],
        );
        assert.deepEqual(
          cidrs((await page(session.token, target, "")).prefixes),
          ["203.0.113.0/25"],
        );
      });

      await t.test(
        "two accounts with the same ASN number stay isolated",
        async () => {
          const mine = await handlers.list(
            get(sessionA.token, path(asnA)),
            asnA,
          );
          const theirs = await handlers.list(
            get(sessionB.token, path(asnB)),
            asnB,
          );
          assert.equal(mine.status, 200);
          assert.equal(theirs.status, 200);
          const mineRows = JSON.parse(await mine.text()).data.prefixes as {
            id: string;
          }[];
          const theirsRows = JSON.parse(await theirs.text()).data.prefixes as {
            id: string;
          }[];
          assert.ok(mineRows.length > 0);
          assert.ok(theirsRows.length > 0);
          for (const row of theirsRows)
            assert.ok(!mineRows.some((own) => own.id === row.id));
          assert.deepEqual(
            mineRows.map((row) => row.id),
            await orderedIds(asnA),
          );
          assert.deepEqual(
            theirsRows.map((row) => row.id),
            await orderedIds(asnB),
          );
        },
      );

      await t.test(
        "keyset pagination walks every owned row exactly once",
        async () => {
          const id = await user();
          const session = await full(id);
          const target = await asn(id, 64512);
          // 300 /32s plus mixed families whose text and cidr orders disagree
          // (text sorts "10.0.0.0/8" before "9.0.0.0/8"; cidr does not).
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr)
           SELECT $1, $2, ('198.18.' || (g / 256) || '.' || (g % 256) || '/32')::cidr
           FROM generate_series(0, 299) AS g`,
            [id, target],
          );
          for (const cidr of [
            "9.0.0.0/8",
            "10.0.0.0/8",
            "2001:db8::/48",
            "::/0",
            "::1/128",
          ])
            await admin.query(
              "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1,$2,$3::cidr)",
              [id, target, cidr],
            );
          const total = await counted(target);
          assert.equal(total, 305);
          const oracle = await orderedIds(target);

          const pageLengths: number[] = [];
          const collected: string[] = [];
          let after: string | null = null;
          let requests = 0;
          do {
            const url = `${path(target)}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
            const response = await handlers.list(
              get(session.token, url),
              target,
            );
            requests += 1;
            assert.equal(response.status, 200);
            assert.ok(requests <= 10, "the walk must terminate");
            const data = JSON.parse(await response.text()).data;
            pageLengths.push(data.prefixes.length);
            assert.ok(data.prefixes.length <= 100);
            for (const row of data.prefixes) collected.push(row.id);
            after = data.nextAfter;
            assert.ok(after === null || typeof after === "string");
          } while (after !== null);
          assert.deepEqual(pageLengths, [100, 100, 100, 5]);
          assert.equal(new Set(collected).size, collected.length);
          assert.deepEqual(collected, oracle);
          // Rows of other accounts or other ASN records never appear.
          const foreignIds = new Set([
            ...(await orderedIds(asnA)),
            ...(await orderedIds(asnB)),
          ]);
          for (const row of collected) assert.ok(!foreignIds.has(row));

          // Default and clamped limits.
          const defaults = JSON.parse(
            await (
              await handlers.list(get(session.token, path(target)), target)
            ).text(),
          ).data;
          assert.equal(defaults.prefixes.length, prefixLimitDefault);
          assert.ok(typeof defaults.nextAfter === "string");
          const clamped = JSON.parse(
            await (
              await handlers.list(
                get(session.token, `${path(target)}?limit=10000`),
                target,
              )
            ).text(),
          ).data;
          assert.equal(clamped.prefixes.length, prefixLimitMax);
          assert.ok(typeof clamped.nextAfter === "string");

          // A page ending exactly on the boundary reports no next cursor.
          const exact = await asn(id, 64513);
          for (const cidr of [
            "192.0.2.0/24",
            "198.51.100.0/24",
            "203.0.113.0/24",
          ])
            await admin.query(
              "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr) VALUES ($1,$2,$3::cidr)",
              [id, exact, cidr],
            );
          const boundary = JSON.parse(
            await (
              await handlers.list(
                get(session.token, `${path(exact)}?limit=3`),
                exact,
              )
            ).text(),
          ).data;
          assert.equal(boundary.prefixes.length, 3);
          assert.equal(boundary.nextAfter, null);

          // Bad cursors are rejected without touching data.
          for (const bad of [
            "garbage",
            "a,b,c",
            `192.0.2.1/24,${exact}`,
            `192.0.2.0/24,notauuid`,
          ]) {
            const response = await handlers.list(
              get(
                session.token,
                `${path(exact)}?after=${encodeURIComponent(bad)}`,
              ),
              exact,
            );
            assert.equal(response.status, 400, `cursor ${bad}`);
            assert.equal(response.headers.get("cache-control"), "no-store");
            assert.equal((await response.json()).code, "invalid_request");
          }
        },
      );

      await t.test(
        "limited, revoked and stale sessions read nothing",
        async () => {
          const id = await user();
          const target = await asn(id, 64520);
          const session = await full(id);
          const limited = await store.issueSession(
            id,
            "password_verified",
            fixture,
          );
          assert.equal(
            (await handlers.list(get(limited.token, path(target)), target))
              .status,
            403,
          );
          assert.equal(await store.revokeCurrentSession(session.token), true);
          assert.equal(
            (await handlers.list(get(session.token, path(target)), target))
              .status,
            401,
          );

          const fresh = await full(id);
          await admin.query(
            "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
            [id],
          );
          assert.equal(
            (await handlers.list(get(fresh.token, path(target)), target))
              .status,
            401,
          );

          const anonymous = await handlers.list(
            get(undefined, path(target)),
            target,
          );
          assert.equal(anonymous.status, 401);
          assert.equal(anonymous.headers.get("cache-control"), "no-store");
          // Cookie presence precedes path and query validation, so an anonymous
          // caller gets 401 even with a malformed id — never a 400 shape oracle.
          for (const bad of ["not-a-uuid", target.toUpperCase(), ""]) {
            assert.equal(
              (await handlers.list(get(undefined, path(bad)), bad)).status,
              401,
              `anonymous malformed path ${bad}`,
            );
            assert.equal(
              (
                await handlers.list(
                  get(undefined, `${path(target)}?limit=abc`),
                  target,
                )
              ).status,
              401,
              "anonymous malformed query",
            );
          }
          // Authentication precedes validation, so an anonymous caller gets no
          // oracle even for foreign records.
          assert.equal(
            (await handlers.list(get(undefined, path(asnB)), asnB)).status,
            401,
          );

          const disabled = await full(id);
          await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
            id,
          ]);
          assert.equal(
            (await handlers.list(get(disabled.token, path(target)), target))
              .status,
            401,
          );
          await admin.query("UPDATE users SET status='active' WHERE id=$1", [
            id,
          ]);
          assert.equal(await counted(target), 0);
        },
      );

      await t.test("reads need no Origin; a bad cookie is 401", async () => {
        const id = await user();
        const target = await asn(id, 64521);
        const session = await full(id);
        assert.equal(
          (await handlers.list(get(session.token, path(target)), target))
            .status,
          200,
        );
        const malformedCookie = await handlers.list(
          get("bad", path(target)),
          target,
        );
        assert.equal(malformedCookie.status, 401);
        assert.equal(malformedCookie.headers.get("cache-control"), "no-store");
      });

      await t.test(
        "infrastructure faults are sanitized and uncached",
        async () => {
          // Connection acquisition fails: the pool is closed before the handler runs.
          const deadPool = createPostgresPool({
            ...config,
            searchPath: name,
          });
          await deadPool.end();
          const deadStore = new PostgresIdentityStore(deadPool);
          const dead = prefixHandlers(() => ({
            prefixes: new PostgresPrefixes(deadStore),
            origin,
          }));
          const deadList = await dead.list(
            get(sessionA.token, path(asnA)),
            asnA,
          );
          assert.equal(deadList.status, 503);
          assert.equal(deadList.headers.get("cache-control"), "no-store");
          assert.equal((await deadList.json()).code, "unavailable");

          const broken = prefixHandlers(() => {
            throw new Error("postgres://secret-password@private-host");
          });
          const response = await broken.list(
            get(sessionA.token, path(asnA)),
            asnA,
          );
          assert.equal(response.status, 503);
          assert.equal(response.headers.get("cache-control"), "no-store");
          const text = await response.text();
          assert.ok(!text.includes("secret"));
          assert.ok(!text.includes("postgres://"));
          assert.equal(JSON.parse(text).code, "unavailable");
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      admin.release();
      await root.end();
    }
  },
);
