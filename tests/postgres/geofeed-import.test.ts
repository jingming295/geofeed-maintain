import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dictionaryLockExclusive } from "../../src/infra/db/dictionary-lock";
import { PostgresDraftMark } from "../../src/infra/db/draft-mark";
import { PostgresFeedHistory } from "../../src/infra/db/feed-history";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresOverview } from "../../src/infra/db/overview";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import type { ImportPreview } from "../../src/modules/catalog/domain/geofeed-import";
import {
  LegacyFeedGenerator,
  runClaimedFeedJob,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import { prefixHandlers } from "../../src/server/catalog/http";
import { publicationHandlers } from "../../src/server/publication/http";
import {
  catalogRows,
  fixture,
  noStore,
  testSchema,
  waitsForApply,
} from "./catalog-fixture";

const origin = "https://catalog.example";
const first = "192.0.2.0/24";
const second = "2001:db8::/48";
const boston = first + ",US,US-MA,Boston,02108";
const mixed = [
  "# geofeed",
  "",
  boston,
  "invalid,US,US-CA,Oakland,94607",
  "2001:db8::/48,US,US-CA,San Jose,95113",
  "2001:0DB8:0000::/48,US,US-CA,San Diego,92101",
  "198.51.100.0/24,,,,",
  "203.0.113.0/24,US,US-NY,Albany,12207",
  "2001:db8:1::/48,US,US-CA,Sacramento,95814",
].join("\n");

test("geofeed import on an owned record", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(readPostgresConfig(process.env, "test"));
  const db = await root.connect();
  const name = await testSchema(db, "geofeed_import");
  const pool = createPostgresPool(
    readPostgresConfig(process.env, "test", { searchPath: name }),
  );
  t.after(async () => {
    await pool.end();
    await db.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    db.release();
    await root.end();
  });
  const store = new PostgresIdentityStore(pool);
  const prefixes = new PostgresPrefixes(store);
  const handler = prefixHandlers(() => ({ prefixes, origin }));
  const rows = catalogRows(db, store);
  const sync = new PostgresPrefixSync(
    store,
    {
      list: async (_, now) =>
        [first, second].map((cidr) => ({ cidr, lastSeenAt: now })),
    },
    pool,
  );
  await db.query(
    "INSERT INTO countries (code,name) VALUES ('JP','Japan'),('US','United States'),('HK','Hong Kong')",
  );
  await db.query(
    "INSERT INTO subdivisions (country_code,code,name) VALUES ('US','CA','California'),('US','MA','Massachusetts'),('US','NY','New York'),('JP','13','Tokyo')",
  );
  async function setup(networks: string[] = [first, second]) {
    const owner = await rows.user();
    const token = await rows.full(owner);
    const { id, publicId } = await rows.record(owner, 64500);
    await db.query(
      `INSERT INTO prefixes(user_id,user_asn_id,canonical_cidr,last_seen_at)
      SELECT $1,$2,n,'2026-01-01' FROM unnest($3::cidr[]) n`,
      [owner, id, networks],
    );
    const post = async (
      body: object,
      status = 200,
      auth = token,
      target = id,
      headers: Record<string, string> = {},
    ) => {
      const res = await handler.importGeofeed(
        new Request(`${origin}/api/manage/asns/${target}/prefixes/import`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin,
            cookie: `geofeed_pg_session=${auth}`,
            ...headers,
          },
          body: JSON.stringify(body),
        }),
        target,
      );
      noStore(res);
      const out = await res.json();
      assert.equal(res.status, status, JSON.stringify(out).slice(0, 320));
      return out;
    };
    const preview = async (text: string): Promise<ImportPreview> =>
      (await post({ text })).data;
    const save = async (text: string, lines: number[]) => {
      const { previewId } = await preview(text);
      const out = await post({ text, previewId, lines });
      assert.deepEqual(out.data, { imported: lines.length });
    };
    const revision = async () =>
      (
        await db.query(
          "SELECT revision,input_revision FROM user_asns WHERE id=$1",
          [id],
        )
      ).rows[0];
    const places = async () =>
      (
        await db.query(
          `SELECT canonical_cidr::text AS cidr,p.country_code AS country,p.subdivision_code AS subdivision,c.name AS city,z.code AS zipcode
      FROM prefixes p LEFT JOIN cities c ON p.city_id=c.id LEFT JOIN zipcodes z ON z.id=p.zipcode_id
      WHERE p.user_asn_id=$1 ORDER BY p.canonical_cidr`,
          [id],
        )
      ).rows;
    const dictionary = async () =>
      (
        await db.query(
          `SELECT
      (SELECT count(*)::int FROM cities WHERE user_id=$1) AS cities,
      (SELECT count(*)::int FROM zipcodes WHERE user_id=$1) AS zipcodes`,
          [owner],
        )
      ).rows[0];
    return {
      owner,
      token,
      id,
      publicId,
      post,
      preview,
      save,
      revision,
      places,
      dictionary,
    };
  }
  await t.test(
    "limits are enforced before any lock, including on confirmation",
    async (t) => {
      const a = await setup();
      const before = await a.places();
      const { previewId } = await a.preview(boston);
      const data = Array.from(
        { length: 10_000 },
        (_, i) => `2001:db8:${i.toString(16)}::/48,JP,,,\n`,
      ).join("");
      const limit = (data + "#").padEnd(1024 * 1024, "x");
      for (const [lock, sql, params] of [
        ["user", "SELECT id FROM users WHERE id=$1 FOR UPDATE", [a.owner]],
        ["dictionary", dictionaryLockExclusive, []],
        ["record", "SELECT id FROM user_asns WHERE id=$1 FOR UPDATE", [a.id]],
      ] as const) {
        for (const [kind, text] of [
          ["1 MiB + 1", limit + "x"],
          ["10,001 rows", data + boston],
        ]) {
          for (const confirm of [false, true]) {
            await t.test(
              `${lock}, ${kind}, ${confirm ? "confirm" : "preview"}`,
              async () => {
                const body = confirm
                  ? { text, previewId, lines: [1] }
                  : { text };
                assert.ok(
                  Buffer.byteLength(JSON.stringify(body)) <= 3 * 1024 * 1024,
                );
                await db.query("BEGIN");
                let pending;
                let replied = false;
                try {
                  await db.query(sql, [...params]);
                  pending = a.post(body, 400).finally(() => {
                    replied = true;
                  });
                  // A lock wait is a failure even if the handler would return
                  // 400 once we unlock. Observe it without relying on a timer.
                  pending.catch(() => {});
                  while (!replied) {
                    const blocked = await db.query(
                      "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1",
                    );
                    assert.equal(
                      blocked.rowCount,
                      0,
                      "import queued behind our lock",
                    );
                    if (!replied)
                      await new Promise((resolve) => setTimeout(resolve, 10));
                  }
                } finally {
                  await db.query("ROLLBACK");
                  await pending;
                }
              },
            );
          }
        }
      }
      const view = await a.preview(limit);
      assert.equal(view.rows.length, 10_000);
      assert.ok("next" in view.rows[0]);
      assert.deepEqual(await a.places(), before);
      assert.deepEqual(await a.revision(), { revision: 1, input_revision: 1 });
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
    },
  );

  await t.test(
    "extra columns are reported, only the selected first five fields are saved",
    async () => {
      const a = await setup();
      for (const [body, subdivision, city, zipcode, ignored] of [
        [",US,US-NY,New,York,10001", "NY", "New", "York", "10001"],
        [",US,US-CA,Oakland,94607,extra", "CA", "Oakland", "94607", "extra"],
      ]) {
        const text = "# header\n" + first + body;
        const view = await a.preview(text);
        assert.deepEqual(view.rows, [
          {
            line: 2,
            cidr: first,
            current: null,
            next: { country: "US", subdivision, city, zipcode },
            ignored,
          },
        ]);
        assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
        if (city === "Oakland")
          await a.post({ text, previewId: view.previewId, lines: [2] });
      }
      assert.deepEqual((await a.places())[0], {
        cidr: first,
        country: "US",
        subdivision: "CA",
        city: "Oakland",
        zipcode: "94607",
      });
      assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
      assert.deepEqual(
        (await a.preview(first + ",US,US-CA,Oakland,94607,extra\0")).rows,
        [{ line: 1, cidr: first, issue: "unchanged", ignored: "extra\0" }],
      );
    },
  );

  for (const reverse of [false, true]) {
    await t.test(
      `a long invalid address cannot block a real edit (${reverse ? "last" : "first"})`,
      async () => {
        const a = await setup();
        const bad = first + " ".repeat(4100) + "junk,US,,,";
        const good = first + ",JP,,,";
        const text = (reverse ? [good, bad] : [bad, good]).join("\n");
        const { rows, previewId } = await a.preview(text);
        const invalid = rows[Number(reverse)];
        assert.ok("issue" in invalid && invalid.issue === "network");
        await a.post({ text, previewId, lines: [reverse ? 1 : 2] });
        assert.equal((await a.places())[0].country, "JP");
      },
    );
  }
  await t.test(
    "the two spellings of an IPv6 network stay inseparable",
    async () => {
      const a = await setup();
      for (const location of [",US,JP-13,,", ",,,,"]) {
        const text = second + ",JP,,,\n2001:0DB8:0::/48" + location;
        const { rows, previewId } = await a.preview(text);
        assert.ok(rows.every((r) => "issue" in r && r.issue === "duplicate"));
        for (const line of [1, 2])
          await a.post({ text, previewId, lines: [line] }, 400);
      }
      assert.deepEqual(await a.revision(), { revision: 1, input_revision: 1 });
    },
  );

  await t.test(
    "a preview is bound to one of two identical AS records (V1)",
    async () => {
      const a = await setup();
      const other = await rows.record(a.owner, 64501);
      await db.query(
        "INSERT INTO prefixes(user_id,user_asn_id,canonical_cidr) SELECT user_id,$2,canonical_cidr FROM prefixes WHERE user_asn_id=$1",
        [a.id, other.id],
      );
      const firstView = await a.preview(boston);
      const secondView = (
        await a.post({ text: boston }, 200, a.token, other.id)
      ).data;
      assert.deepEqual(firstView.rows, secondView.rows);
      const state = async () =>
        (
          await db.query(
            "SELECT p.*, a.revision, a.input_revision FROM prefixes p JOIN user_asns a ON a.id=p.user_asn_id WHERE p.user_id=$1 ORDER BY p.id",
            [a.owner],
          )
        ).rows;
      const before = await state();
      assert.ok(
        before.every((p) => p.revision === 1 && p.input_revision === 1),
      );
      await a.post(
        { text: boston, previewId: firstView.previewId, lines: [1] },
        409,
        a.token,
        other.id,
      );
      assert.deepEqual(await state(), before);
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
    },
  );
  await t.test(
    "an edit outside the input invalidates the original preview (V2)",
    async () => {
      const a = await setup();
      const { previewId } = await a.preview(boston);
      const other = (
        await db.query(
          "SELECT id FROM prefixes WHERE user_asn_id=$1 AND canonical_cidr=$2",
          [a.id, second],
        )
      ).rows[0];
      await prefixes.setLocation(a.token, a.id, other.id, {
        countryCode: "JP",
      });
      await a.post({ text: boston, previewId, lines: [1] }, 409);
      assert.deepEqual(
        (await a.places()).map((p) => p.country),
        [null, "JP"],
      );
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
    },
  );
  await t.test(
    "unknown country rejects the entire selection but Japan alone is valid (V3)",
    async () => {
      const a = await setup();
      const before = await a.places();
      const text = first + ",ZZ,,,\n" + second + ",JP,,,";
      const { rows, previewId } = await a.preview(text);
      assert.deepEqual(rows[0], { line: 1, cidr: first, issue: "country" });
      assert.ok("next" in rows[1]);
      await a.post({ text, previewId, lines: [1, 2] }, 400);
      assert.deepEqual(await a.places(), before);
      assert.deepEqual(await a.revision(), { revision: 1, input_revision: 1 });
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
      await a.post({ text, previewId, lines: [2] });
      assert.deepEqual(
        (await a.places()).map((p) => p.country),
        [null, "JP"],
      );
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
    },
  );
  await t.test(
    "an existing city cannot receive a new zipcode under a retired subdivision (V4)",
    async () => {
      const a = await setup();
      await a.save(boston, [1]);
      const before = await a.places();
      await db.query(
        "UPDATE subdivisions SET retired_at=now() WHERE country_code='US' AND code='MA'",
      );
      try {
        const text =
          boston.replace("02108", "02109") + "\n" + second + ",JP,,Tokyo,123";
        const { rows, previewId } = await a.preview(text);
        assert.deepEqual(rows[0], { line: 1, cidr: first, issue: "retired" });
        assert.ok("next" in rows[1]);
        await a.post({ text, previewId, lines: [1, 2] }, 400);
        assert.deepEqual(await a.places(), before);
        assert.deepEqual(await a.revision(), {
          revision: 2,
          input_revision: 2,
        });
        assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
      } finally {
        await db.query(
          "UPDATE subdivisions SET retired_at=NULL WHERE country_code='US' AND code='MA'",
        );
      }
    },
  );

  await t.test(
    "only lines 3 and 9 are selectable in a mixed feed, only the selected line writes",
    async () => {
      const a = await setup([
        first,
        second,
        "198.51.100.0/24",
        "2001:db8:1::/48",
      ]);
      await db.query(
        "UPDATE prefixes SET country_code='JP' WHERE user_asn_id=$1",
        [a.id],
      );
      const before = await a.places();
      const { rows, previewId } = await a.preview(mixed);
      assert.deepEqual(
        (await a.preview(mixed.replaceAll("\n", "\r\n"))).rows,
        rows,
      );
      assert.deepEqual(
        rows.map((r) => [r.line, "issue" in r ? r.issue : "ok"]),
        [
          [3, "ok"],
          [4, "network"],
          [5, "duplicate"],
          [6, "duplicate"],
          [7, "empty"],
          [8, "unmatched"],
          [9, "ok"],
        ],
      );
      assert.deepEqual(rows[0], {
        line: 3,
        cidr: first,
        current: {
          country: "JP",
          subdivision: null,
          city: null,
          zipcode: null,
        },
        next: {
          country: "US",
          subdivision: "MA",
          city: "Boston",
          zipcode: "02108",
        },
      });
      for (const bad of [1, 2, 4, 5, 6, 7, 8, 10])
        await a.post({ text: mixed, previewId, lines: [3, bad] }, 400);
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
      assert.deepEqual(await a.places(), before);
      assert.deepEqual(await a.revision(), { revision: 1, input_revision: 1 });
      await waitsForApply(db, () =>
        a.post({ text: mixed, previewId, lines: [3] }),
      );
      assert.deepEqual(await a.places(), [
        {
          cidr: first,
          country: "US",
          subdivision: "MA",
          city: "Boston",
          zipcode: "02108",
        },
        ...before.slice(1),
      ]);
      assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
      await a.post({ text: mixed, previewId, lines: [9] }, 409);
    },
  );

  await t.test(
    "same ASN, different owners, another record, parents and children never supply a match",
    async () => {
      const a = await setup([first, second, "198.18.0.0/23"]);
      const b = await setup([first, "198.18.0.0/24", "198.18.1.0/24"]);
      const other = await rows.record(a.owner, 64501);
      await rows.prefix(a.owner, other.id, "198.51.100.0/24");
      await b.save(first + ",US,US-MA,BOSTON,02108", [1]);
      const foreign = await b.places();
      const text = [
        "2001:0DB8:0::/48",
        "192.0.2.0/25",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "198.18.0.0/24",
        "198.18.1.0/24",
      ]
        .map((cidr) => cidr + ",JP,,Tokyo,# office")
        .join("\n");
      const view = await a.preview(text);
      assert.deepEqual(
        view.rows.map((r) => ("issue" in r ? r.issue : "ok")),
        ["ok", ...Array(5).fill("unmatched")],
      );
      assert.equal(JSON.stringify(view).includes("BOSTON"), false);
      const denied = await a.post({ text }, 404, a.token, b.id);
      assert.deepEqual(
        denied,
        await a.post({ text }, 404, a.token, randomUUID()),
      );
      await a.post(
        { text, previewId: view.previewId, lines: [1] },
        404,
        b.token,
      );
      assert.deepEqual((await b.preview("198.18.0.0/23,JP,,,")).rows, [
        { line: 1, cidr: "198.18.0.0/23", issue: "unmatched" },
      ]);
      await a.save(text, [1]);
      await a.save(boston, [1]);
      assert.deepEqual(
        (await a.places()).map((r) => r.city),
        ["Boston", null, "Tokyo"],
      );
      assert.equal(
        (
          await db.query(
            "SELECT country_code FROM prefixes WHERE user_asn_id=$1",
            [other.id],
          )
        ).rows[0].country_code,
        null,
      );
      assert.deepEqual(await b.places(), foreign);
      assert.deepEqual(await b.dictionary(), { cities: 1, zipcodes: 1 });
    },
  );

  await t.test(
    "only the right hierarchy is reused, including a postal code without a city and an inactive network",
    async () => {
      const a = await setup();
      await db.query(
        "INSERT INTO cities (user_id,country_code,subdivision_code,name) VALUES ($1,'US','CA','Boston'),($1,'JP',NULL,'Tokyo')",
        [a.owner],
      );
      await db.query(
        "INSERT INTO zipcodes (user_id,country_code,subdivision_code,code) VALUES ($1,'US','MA','02108')",
        [a.owner],
      );
      await db.query(
        "UPDATE prefixes SET route_active=false WHERE user_asn_id=$1 AND canonical_cidr=$2",
        [a.id, second],
      );
      const routes = async () =>
        (
          await db.query(
            "SELECT id,route_active,last_seen_at FROM prefixes WHERE user_asn_id=$1 ORDER BY id",
            [a.id],
          )
        ).rows;
      const before = await routes();
      await a.save(boston + "\n" + second + ",US,US-MA,,02108", [1, 2]);
      assert.deepEqual(await a.dictionary(), { cities: 3, zipcodes: 2 });
      assert.deepEqual(
        (await a.places()).map((r) => [r.city, r.zipcode]),
        [
          ["Boston", "02108"],
          [null, "02108"],
        ],
      );
      await a.save(second + ",JP,,toKYo,# office", [1]);
      assert.deepEqual((await a.places())[1], {
        cidr: second,
        country: "JP",
        subdivision: null,
        city: "Tokyo",
        zipcode: null,
      });
      assert.deepEqual(await routes(), before);
      assert.deepEqual(await a.dictionary(), { cities: 3, zipcodes: 2 });
    },
  );

  await t.test(
    "a long file reuses matching entries and two confirmations cannot race",
    async () => {
      const networks = Array.from(
        { length: 512 },
        (_, i) => `2001:db8:${(i + 1).toString(16)}::/48`,
      );
      const a = await setup(networks);
      const text = networks
        .map(
          (cidr, i) =>
            `${cidr},US,US-MA,City ${i % 8},${String(i % 16).padStart(5, "0")}`,
        )
        .join("\n");
      const { previewId, rows } = await a.preview(text);
      assert.equal(rows.length, networks.length);
      assert.ok(rows.every((row) => "next" in row));
      const body = { text, previewId, lines: rows.map((row) => row.line) };
      const results = await Promise.allSettled([
        prefixes.importGeofeed(a.token, a.id, body),
        prefixes.importGeofeed(a.token, a.id, body),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const rejected = results.find((r) => r.status === "rejected");
      assert.equal(rejected?.reason.code, "conflict");
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
      assert.deepEqual(await a.dictionary(), { cities: 8, zipcodes: 16 });
      assert.ok(
        (await a.preview(text)).rows.every(
          (row) => "issue" in row && row.issue === "unchanged",
        ),
      );
    },
  );

  await t.test(
    "retired codes may stay on a prefix, never on a new prefix assignment or a new city",
    async () => {
      const a = await setup();
      await a.save(boston, [1]);
      await db.query("UPDATE countries SET retired_at = now() WHERE code='US'");
      try {
        const text = `${first},US,US-MA,Boston,\n${second},US,US-MA,Boston,02108`;
        const { rows, previewId } = await a.preview(text);
        assert.ok("next" in rows[0]);
        assert.equal(rows[0].current?.countryRetired, true);
        assert.equal(rows[0].next.countryRetired, true);
        const moving = (await a.preview(first + ",JP,,,")).rows[0];
        assert.ok("next" in moving);
        assert.equal(moving.current?.countryRetired, true);
        assert.ok(!moving.next.countryRetired);
        assert.deepEqual(rows[1], { line: 2, cidr: second, issue: "retired" });
        await a.post({ text, previewId, lines: [1] });
        const blocked = await a.preview(
          `${first},US,US-MA,Other,\n${second},JP,JP-99,,`,
        );
        assert.deepEqual(blocked.rows, [
          { line: 1, cidr: first, issue: "retired" },
          { line: 2, cidr: second, issue: "subdivision" },
        ]);
        assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
      } finally {
        await db.query(
          "UPDATE countries SET retired_at = NULL WHERE code='US'",
        );
      }
    },
  );

  await t.test(
    "the exact lines the publisher prints with literal quotes are unchanged on reimport",
    async () => {
      const a = await setup();
      await a.save(
        [first + ',US,,"A""B",', second + ',JP,,"""Tokyo""","""012"""'].join(
          "\n",
        ),
        [1, 2],
      );
      const output = await new LegacyFeedGenerator().build(
        await new PostgresFeedSource(pool).load(a.id),
        { overview: async () => ({ relatedPrefixes: [], originAsn: null }) },
        new AbortController().signal,
      );
      const text = new TextDecoder().decode(output.bytes);
      assert.equal(
        text,
        first + ',US,,A"B,\r\n' + second + ',JP,,"Tokyo","012"\r\n',
      );
      const view = await a.preview(text);
      assert.deepEqual(
        view.rows.map((row) => "issue" in row && row.issue),
        ["unchanged", "unchanged"],
      );
      assert.deepEqual((await a.preview(first + ',US,,A"C,')).rows, [
        { line: 1, cidr: first, issue: "format" },
      ]);
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
    },
  );

  for (const [network, active] of [
    [first, false],
    ["198.18.0.0/23", true],
  ] as const) {
    await t.test(
      `a cleaned city is a real edit on ${active ? "a split /23" : "an inactive /24"}`,
      async () => {
        const a = await setup([network]);
        await a.save(network + ",US,,Boston,", [1]);
        await db.query("UPDATE cities SET name='Old, Town' WHERE user_id=$1", [
          a.owner,
        ]);
        await db.query(
          "UPDATE prefixes SET route_active=$2 WHERE user_asn_id=$1",
          [a.id, active],
        );
        const text = network + ",US,,Old Town,";
        const { rows, previewId } = await a.preview(text);
        assert.ok("next" in rows[0]);
        assert.equal(rows[0].current?.city, "Old, Town");
        assert.equal(rows[0].next.city, "Old Town");
        await a.post({ text, previewId, lines: [1] });
        assert.equal((await a.places())[0].city, "Old Town");
      },
    );
  }

  for (const [city, postal, printedCity, printedPostal, retire] of [
    ["Old, Town", "02108", "Old Town", "02108", false],
    ["Boston", "AB#12", "Boston", "AB#12", false],
    ['"Boston"', '"012"', '"Boston"', '"012"', false],
    ["Boston", "02108", "Boston", "02108", true],
    ["A#B", "02108", "A#B", "02108", false],
  ] as const) {
    await t.test(
      `current output preserves ${city}, ${postal}, ${retire ? "retired" : "active"} MA`,
      async (t) => {
        const a = await setup();
        await a.save(boston, [1]);
        await db.query("UPDATE cities SET name=$1 WHERE user_id=$2", [
          city,
          a.owner,
        ]);
        await db.query("UPDATE zipcodes SET code=$1 WHERE user_id=$2", [
          postal,
          a.owner,
        ]);
        if (retire) {
          await db.query(
            "UPDATE subdivisions SET retired_at=now() WHERE country_code='US' AND code='MA'",
          );
          t.after(async () => {
            await db.query(
              "UPDATE subdivisions SET retired_at=NULL WHERE country_code='US' AND code='MA'",
            );
          });
        }
        const storage = await mkdtemp(join(tmpdir(), "geofeed-import-"));
        t.after(() => rm(storage, { recursive: true, force: true }));
        const files = new FileFeedStore(storage);
        const jobs = new PostgresFeedJobs(store);
        const source = new PostgresFeedSource(pool);
        const generator = new LegacyFeedGenerator();
        const lookup = {
          overview: async () => ({ relatedPrefixes: [], originAsn: null }),
        };
        await jobs.enqueue(a.token, a.id, randomUUID());
        assert.equal(
          (
            await runOneFeedJob({
              queue: new PostgresFeedQueue(pool),
              files,
              source,
              generator,
              lookup,
            })
          ).state,
          "succeeded",
        );
        const api = publicationHandlers(() => ({
          feeds: new PostgresPublication(pool),
          files,
        }));
        const original = await (await api.read(a.publicId)).text();
        assert.equal(
          original,
          `${first},US,${retire ? "" : "US-MA"},${printedCity},${printedPostal}\r\n`,
        );
        const before = await a.places();
        const revision = await a.revision();
        const view = await a.preview(original);
        assert.deepEqual(view.rows, [
          { line: 1, cidr: first, issue: "unchanged" },
        ]);
        await a.post(
          { text: original, previewId: view.previewId, lines: [1] },
          400,
        );
        assert.deepEqual(await a.places(), before);
        assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
        assert.deepEqual(await a.revision(), revision);
        const overview = new PostgresOverview(store);
        assert.equal((await overview.list(a.token)).asns[0].pending, false);
        const text = original + second + ",JP,,,";
        const mixed = await a.preview(text);
        assert.deepEqual(mixed.rows[0], view.rows[0]);
        assert.ok("next" in mixed.rows[1]);
        await a.post({ text, previewId: mixed.previewId, lines: [1, 2] }, 400);
        await a.post({ text, previewId: mixed.previewId, lines: [2] });
        assert.deepEqual(await a.places(), [
          before[0],
          { ...before[1], country: "JP" },
        ]);
        assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
        assert.deepEqual(await a.revision(), {
          revision: revision.revision + 1,
          input_revision: revision.input_revision + 1,
        });
        assert.equal(await (await api.read(a.publicId)).text(), original);
        if (retire) {
          await db.query(
            "UPDATE subdivisions SET retired_at=NULL WHERE country_code='US' AND code='MA'",
          );
          const restored = await generator.build(
            await source.load(a.id),
            lookup,
            new AbortController().signal,
          );
          assert.ok(
            new TextDecoder()
              .decode(restored.bytes)
              .startsWith(boston + "\r\n"),
          );
        }
        // Only the exact printed line has this exception. A changed comment
        // still ends at # and an omitted subdivision still clears the code.
        await a.save(first + ",US,,Boston,AB# ordinary comment", [1]);
        assert.deepEqual((await a.places())[0], {
          cidr: first,
          country: "US",
          subdivision: null,
          city: "Boston",
          zipcode: "AB",
        });
      },
    );
  }

  await t.test(
    "only a successful import retires the unconfirmable route snapshot",
    async () => {
      const a = await setup();
      const empty = new PostgresPrefixSync(
        store,
        { list: async () => [] },
        pool,
      );
      const result = await empty.sync(a.token, a.id, new Date());
      assert.ok(result.kind === "candidate");
      const { previewId } = await a.preview(boston);
      await a.post({ text: boston, previewId, lines: [2] }, 400);
      assert.deepEqual(
        await empty.pendingCandidate(a.token, a.id),
        result.candidate,
      );
      await a.post({ text: boston, previewId, lines: [1] });
      assert.equal(await empty.pendingCandidate(a.token, a.id), null);
      assert.equal(
        (
          await db.query(
            "SELECT id FROM prefixes WHERE user_asn_id=$1 AND route_active",
            [a.id],
          )
        ).rowCount,
        2,
      );
    },
  );

  await t.test(
    "bad input, wrong origin, limited or revoked session, and deleted record all leave no entries",
    async () => {
      const a = await setup();
      const { previewId } = await a.preview(boston);
      const body = { text: boston, previewId, lines: [1] };
      await a.post(body, 403, a.token, a.id, {
        origin: "https://elsewhere.example",
      });
      await a.post(body, 401, "");
      await a.post({ ...body, userId: a.owner }, 400);
      await a.post(body, 400, a.token, a.id, { "content-type": "text/plain" });
      await a.post(body, 413, a.token, a.id, { "content-length": "9999999" });
      await a.post({ text: "x".repeat(3 * 1024 * 1024) }, 413);
      await a.post({ text: "x".repeat(1024 * 1024 + 1) }, 400);
      const invalidBytes = await handler.importGeofeed(
        new Request(origin, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin,
            cookie: `geofeed_pg_session=${a.token}`,
          },
          body: Buffer.concat([
            Buffer.from('{"text":"'),
            Buffer.from([0xff]),
            Buffer.from('"}'),
          ]),
        }),
        a.id,
      );
      noStore(invalidBytes);
      assert.equal(invalidBytes.status, 400);
      const limited = await store.issueSession(
        a.owner,
        "password_verified",
        fixture,
      );
      await a.post(body, 403, limited.token);
      await store.revokeCurrentSession(a.token);
      await a.post(body, 401);
      const token = await rows.full(a.owner);
      await db.query("UPDATE user_asns SET deleted_at=now() WHERE id=$1", [
        a.id,
      ]);
      await a.post(body, 404, token);
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
      assert.deepEqual(await a.revision(), { revision: 1, input_revision: 1 });
    },
  );

  await t.test(
    "a competing edit or dictionary change requires a new preview, and a failed update rolls back both inserts",
    async () => {
      const a = await setup();
      const body = {
        text: boston,
        previewId: (await a.preview(boston)).previewId,
        lines: [1],
      };
      await a.post({ ...body, text: first + ",JP,,," }, 409);
      const id = (
        await db.query(
          "SELECT id FROM prefixes WHERE user_asn_id=$1 AND canonical_cidr=$2",
          [a.id, first],
        )
      ).rows[0].id;
      await prefixes.setLocation(a.token, a.id, id, { countryCode: "JP" });
      await a.post(body, 409);
      const revised = {
        ...body,
        previewId: (await a.preview(boston)).previewId,
      };
      await db.query(
        "UPDATE subdivisions SET retired_at=now() WHERE country_code='US' AND code='MA'",
      );
      try {
        await a.post(revised, 409);
        assert.deepEqual((await a.preview(boston)).rows, [
          { line: 1, cidr: first, issue: "retired" },
        ]);
      } finally {
        await db.query(
          "UPDATE subdivisions SET retired_at=NULL WHERE country_code='US' AND code='MA'",
        );
      }
      await db.query(
        `ALTER TABLE prefixes ADD CONSTRAINT import_refusal CHECK (id <> '${id}' OR city_id IS NULL)`,
      );
      await a.post(revised, 503);
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
      assert.equal((await a.places())[0].country, "JP");
      assert.deepEqual(await a.revision(), { revision: 2, input_revision: 2 });
    },
  );

  await t.test(
    "a newly matched line after sync invalidates a preview even when no revision moved",
    async () => {
      const a = await setup([first]);
      const text = boston + "\n" + second + ",JP,,,";
      const { rows, previewId } = await a.preview(text);
      assert.deepEqual(rows[1], { line: 2, cidr: second, issue: "unmatched" });
      const before = await a.revision();
      await sync.sync(a.token, a.id, new Date());
      assert.deepEqual(await a.revision(), before);
      await a.post({ text, previewId, lines: [1] }, 409);
      assert.deepEqual(await a.dictionary(), { cities: 0, zipcodes: 0 });
      assert.ok((await a.preview(text)).rows.every((row) => "next" in row));
    },
  );

  await t.test(
    "manual publication alone changes the public file, rejects the older job and leaves no draft on reimport",
    async (t) => {
      const a = await setup();
      const storage = await mkdtemp(join(tmpdir(), "geofeed-import-"));
      t.after(() => rm(storage, { recursive: true, force: true }));
      const files = new FileFeedStore(storage);
      const feeds = new PostgresPublication(pool);
      const api = publicationHandlers(() => ({ feeds, files }));
      const jobs = new PostgresFeedJobs(store);
      const history = new PostgresFeedHistory(store);
      const queue = new PostgresFeedQueue(pool);
      const deps = {
        queue,
        files,
        source: new PostgresFeedSource(pool),
        generator: new LegacyFeedGenerator(),
        lookup: {
          overview: async () => ({ relatedPrefixes: [], originAsn: null }),
        },
      };
      const enqueue = () => jobs.enqueue(a.token, a.id, randomUUID());
      const publish = async () => {
        await enqueue();
        assert.equal((await runOneFeedJob(deps)).state, "succeeded");
        return (await api.read(a.publicId)).text();
      };
      await a.save(first + ",JP,,,", [1]);
      assert.equal((await api.read(a.publicId)).status, 404);
      const original = await publish();
      assert.equal(original, first + ",JP,,,\r\n");
      const versions = await history.list(a.token, a.id);
      const overview = new PostgresOverview(store);
      const pending = async () =>
        (await overview.list(a.token)).asns[0].pending;
      const mark = new PostgresDraftMark(pool, files);
      const text = boston + "\n" + second + ",US,US-MA,boston,02108";
      const { previewId } = await a.preview(text);
      // A newer sighting alone neither opens a draft nor voids the preview.
      const result = await sync.sync(a.token, a.id, new Date());
      assert.ok(result.kind === "synced" && result.counts.refreshed === 2);
      assert.equal(await mark.settle(a.id), false);
      assert.equal(await pending(), false);
      await enqueue();
      const claim = await queue.claim();
      assert.ok(claim);
      await a.post({ text, previewId, lines: [1, 2] });
      assert.equal(await mark.settle(a.id), true);
      assert.equal(await pending(), true);
      assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
      assert.deepEqual(await a.revision(), { revision: 3, input_revision: 3 });
      assert.deepEqual(await runClaimedFeedJob(deps, claim), {
        state: "failed",
        failureCode: "stale",
      });
      assert.deepEqual(await history.list(a.token, a.id), versions);
      assert.equal(await (await api.read(a.publicId)).text(), original);
      assert.equal(
        await publish(),
        boston + "\r\n" + second + ",US,US-MA,Boston,02108\r\n",
      );
      const view = await a.preview(text);
      assert.deepEqual(
        view.rows.map((r) => ("issue" in r ? r.issue : "ok")),
        ["unchanged", "unchanged"],
      );
      await a.post({ text, previewId: view.previewId, lines: [1, 2] }, 400);
      assert.equal(await pending(), false);
      assert.deepEqual(await a.revision(), { revision: 3, input_revision: 3 });
      assert.equal(
        (
          await db.query(
            "SELECT input_revision FROM feed_versions WHERE user_asn_id=$1 ORDER BY version DESC LIMIT 1",
            [a.id],
          )
        ).rows[0].input_revision,
        3,
      );
      assert.deepEqual(await a.dictionary(), { cities: 1, zipcodes: 1 });
    },
  );
});
