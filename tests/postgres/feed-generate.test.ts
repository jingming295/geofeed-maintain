import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  RipePrefixOverview,
  parsePrefixOverview,
} from "../../src/infra/ripe/prefix-overview";
import { UpstreamUnavailable } from "../../src/modules/publication/domain/job";
import {
  LegacyFeedGenerator,
  buildFeedLines,
  foreignRelatedCandidates,
  parseCidr,
  runClaimedFeedJob,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import type {
  FeedSourceRecord,
  FeedSourceRow,
  PrefixLookup,
  PrefixOverview,
} from "../../src/modules/publication/ports/generator";
import type {
  FeedJobClaim,
  FeedJobQueue,
} from "../../src/modules/publication/ports/jobs";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const never = new AbortController().signal;

const row = (
  cidr: string,
  overrides: Partial<FeedSourceRow> = {},
): FeedSourceRow => ({
  cidr,
  countryCode: "US",
  region: "US-CA",
  city: "San Jose",
  postal: "95101",
  ...overrides,
});

const source = (
  rows: FeedSourceRow[],
  asNumber = "64500",
): FeedSourceRecord => ({ asNumber, rows });

/** Answers the resources a case names and an empty overview for the rest. */
function fakeLookup(
  answers: Record<string, PrefixOverview> = {},
): PrefixLookup & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async overview(resource: string) {
      asked.push(resource);
      return answers[resource] ?? { relatedPrefixes: [], originAsn: null };
    },
  };
}

/** The real adapter over a local stand-in for RIPE, which answers `data`. */
async function liveRipe(data: (resource: string) => unknown) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    const resource = url.searchParams.get("resource") ?? "";
    asked.push(resource);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: data(resource) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    asked,
    lookup: new RipePrefixOverview({
      url: `http://127.0.0.1:${address.port}/data.json`,
      timeoutMs: 1_000,
      maxRetry: 3,
    }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Waits until the caller's budget is gone, which is how a slow RIPE behaves. */
const hangingLookup: PrefixLookup = {
  overview(_resource, signal) {
    return new Promise<PrefixOverview>((_resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  },
};

test("PostgreSQL feed generation", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
    );
    name = await testSchema(admin, "feed_generate_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const jobs = new PostgresFeedJobs(store);
    const queue = new PostgresFeedQueue(pool);
    const dbSource = new PostgresFeedSource(pool);
    const generator = new LegacyFeedGenerator();

    const newStore = () => mkdtemp(join(tmpdir(), "geofeed-generate-"));

    const { user, record: asnRecord, full } = catalogRows(admin, store);
    /** This suite only needs the record id; the public link is another suite's. */
    const record = async (userId: string) =>
      (await asnRecord(userId, 64500)).id;
    const drainQueue = () =>
      admin.query(
        `UPDATE feed_jobs SET state='failed', failure_code='generation_failed',
           finished_at=clock_timestamp(), lease_until=NULL
         WHERE state IN ('queued', 'running')`,
      );
    const versions = async (asnId: string) =>
      Number(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
            [asnId],
          )
        ).rows[0].n,
      );
    async function enqueue(
      asnId: string,
      token: string,
    ): Promise<{ id: string }> {
      const { job } = await jobs.enqueue(token, asnId, randomUUID());
      return job;
    }

    await admin.query(
      "INSERT INTO countries (code, name) VALUES ('US','United States'),('CA','Canada')",
    );
    await admin.query(
      `INSERT INTO subdivisions (country_code, code, name)
       VALUES ('US','CA','California'),('CA','QC','Quebec')`,
    );

    await t.test(
      "one IPv4 /23 becomes two /24 lines in CIDR order",
      async () => {
        const lines = await buildFeedLines(
          source([row("203.0.112.0/23")]),
          fakeLookup(),
          never,
        );
        assert.deepEqual(lines, [
          "203.0.112.0/24,US,US-CA,San Jose,95101",
          "203.0.113.0/24,US,US-CA,San Jose,95101",
        ]);
      },
    );

    await t.test(
      "the CSV is CRLF, five columns and byte-identical across runs",
      async () => {
        const record = source([row("203.0.112.0/23"), row("2001:db8::/48")]);
        const first = await generator.build(record, fakeLookup(), never);
        const second = await generator.build(record, fakeLookup(), never);
        assert.equal(first.lineCount, 3);
        assert.equal(
          Buffer.from(first.bytes).equals(
            Buffer.from(
              "203.0.112.0/24,US,US-CA,San Jose,95101\r\n" +
                "203.0.113.0/24,US,US-CA,San Jose,95101\r\n" +
                "2001:db8::/48,US,US-CA,San Jose,95101\r\n",
              "utf8",
            ),
          ),
          true,
        );
        assert.equal(
          Buffer.from(first.bytes).equals(Buffer.from(second.bytes)),
          true,
        );
        // Every LF is part of a CRLF, and the file ends with one.
        const bytes = Buffer.from(first.bytes);
        for (const [index, byte] of bytes.entries())
          if (byte === 0x0a) assert.equal(bytes[index - 1], 0x0d);
        assert.equal(bytes.subarray(-2).equals(Buffer.from("\r\n")), true);
      },
    );

    await t.test(
      "commas and newlines never leave the five-column shape",
      async () => {
        const lines = await buildFeedLines(
          source([
            row("203.0.113.0/24", {
              city: "San,Jose\n",
              postal: "95,101",
              // A lone carriage return is a row break to a strict CSV reader, so
              // it is cleaned like the CRLF it is half of.
              region: "US-CA\r\n",
            }),
          ]),
          fakeLookup(),
          never,
        );
        assert.deepEqual(lines, ["203.0.113.0/24,US,US-CA,SanJose,95101"]);

        assert.deepEqual(
          await buildFeedLines(
            source([row("203.0.113.0/24", { city: "San\rJose" })]),
            fakeLookup(),
            never,
          ),
          ["203.0.113.0/24,US,US-CA,SanJose,95101"],
        );
      },
    );

    await t.test(
      "a missing related_prefixes is an empty set, a malformed one is an error",
      async () => {
        // The legacy generator read an absent field as "nothing is announced by
        // others", so a single odd answer no longer fails a whole generation.
        assert.deepEqual(
          parsePrefixOverview({ data: { asns: [{ asn: 64500 }] } }),
          { relatedPrefixes: [], originAsn: "64500" },
        );
        // A field that is present and unusable is still refused: an empty set
        // there would let the feed claim what another network announces.
        for (const related of ["198.51.100.0/24", [42], null])
          assert.throws(
            () => parsePrefixOverview({ data: { related_prefixes: related } }),
            /related prefixes/,
          );
        // One entry that is not a network written exactly spoils the list.
        for (const entry of [
          "not-a-cidr",
          "",
          " 216.236.13.0/24",
          "216.236.13.0/24 ",
          "216.236.013.0/24",
          "216.236.13.1/24",
          "2001:db8::1/32",
        ])
          assert.throws(
            () =>
              parsePrefixOverview({
                data: { related_prefixes: ["216.236.8.0/21", entry] },
              }),
            /related prefixes/,
            entry,
          );
        // Every network PostgreSQL would take passes, as it was written.
        const usable = [
          "216.236.8.0/21",
          "216.236.13.7/32",
          "2001:DB8::/48",
          "::ffff:192.0.2.0/120",
        ];
        assert.deepEqual(
          parsePrefixOverview({ data: { related_prefixes: usable } })
            .relatedPrefixes,
          usable,
        );
      },
    );

    await t.test(
      "IPv6 parent and more specific child both stand verbatim",
      async () => {
        const lookup = fakeLookup();
        const lines = await buildFeedLines(
          source([
            row("2001:db8::/48"),
            row("2001:db8:0:1::/64", {
              countryCode: "CA",
              region: "CA-QC",
              city: "Montreal",
              postal: "H2Y",
            }),
          ]),
          lookup,
          never,
        );
        // Both the covering /48 and the nested /64 are published verbatim:
        // RFC 8805 longest-prefix match gives the /64 precedence for its range
        // while the /48 still covers the rest of the allocation.
        assert.deepEqual(lines, [
          "2001:db8::/48,US,US-CA,San Jose,95101",
          "2001:db8:0:1::/64,CA,CA-QC,Montreal,H2Y",
        ]);
        // No lookup is needed to keep IPv6 as it is.
        assert.deepEqual(lookup.asked, []);

        // A /64 beside the /48, not inside it, is not a nesting case: both lines
        // stand, verbatim, in CIDR order.
        assert.deepEqual(
          await buildFeedLines(
            source([row("2001:db8::/48"), row("2001:db8:1::/64")]),
            fakeLookup(),
            never,
          ),
          [
            "2001:db8::/48,US,US-CA,San Jose,95101",
            "2001:db8:1::/64,US,US-CA,San Jose,95101",
          ],
        );
      },
    );

    await t.test(
      "a more specific annotation wins over its parent's range",
      async () => {
        const lines = await buildFeedLines(
          source([
            row("203.0.112.0/23"),
            row("203.0.113.0/24", {
              countryCode: "CA",
              region: "CA-QC",
              city: "Montreal",
              postal: "H2Y",
            }),
          ]),
          fakeLookup(),
          never,
        );
        // The child is emitted once with its own location; the parent keeps the
        // half the child does not cover.
        assert.deepEqual(lines, [
          "203.0.113.0/24,CA,CA-QC,Montreal,H2Y",
          "203.0.112.0/24,US,US-CA,San Jose,95101",
        ]);
      },
    );

    await t.test("a /25 exception keeps its own line", async () => {
      const lines = await buildFeedLines(
        source([
          row("203.0.113.0/24"),
          row("203.0.113.128/25", {
            countryCode: "CA",
            region: "CA-QC",
            city: "Montreal",
            postal: "H2Y",
          }),
        ]),
        fakeLookup(),
        never,
      );
      // The exception is published with its own location; the covering /24 is
      // still there, and longest-prefix match gives the /25 precedence.
      assert.deepEqual(lines, [
        "203.0.113.128/25,CA,CA-QC,Montreal,H2Y",
        "203.0.113.0/24,US,US-CA,San Jose,95101",
      ]);
    });

    await t.test("a /24 announced by another AS is never claimed", async () => {
      const lookup = fakeLookup({
        "198.51.100.0/23": {
          relatedPrefixes: ["198.51.100.0/24"],
          originAsn: null,
        },
        "198.51.100.0/24": { relatedPrefixes: [], originAsn: "64501" },
      });
      const lines = await buildFeedLines(
        source([row("198.51.100.0/23")]),
        lookup,
        never,
      );
      assert.deepEqual(lines, ["198.51.101.0/24,US,US-CA,San Jose,95101"]);
      // Each answer is asked once, however often the split needs it.
      assert.deepEqual(lookup.asked, ["198.51.100.0/23", "198.51.100.0/24"]);
    });

    await t.test(
      "RIPE answers are read several at a time, each once",
      async () => {
        let inFlight = 0;
        let peak = 0;
        const asked: string[] = [];
        const slow: PrefixLookup = {
          async overview(resource) {
            asked.push(resource);
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 20));
            inFlight--;
            return { relatedPrefixes: [], originAsn: null };
          },
        };
        const cidrs = Array.from({ length: 10 }, (_, i) => `10.0.${i}.0/24`);
        const lines = await buildFeedLines(
          source(cidrs.map((cidr) => row(cidr))),
          slow,
          never,
        );
        assert.equal(lines.length, 10);
        assert.deepEqual([...asked].sort(), [...cidrs].sort());
        // Overlapping, but bounded: RIPE Stat is a shared service.
        assert.ok(peak > 1 && peak <= 6, `peak ${peak}`);
      },
    );

    await t.test(
      "an own child is expanded, not treated as another network",
      async () => {
        const lines = await buildFeedLines(
          source([
            row("198.51.100.0/23"),
            row("198.51.100.0/24", { city: "Oakland" }),
          ]),
          fakeLookup({
            "198.51.100.0/23": {
              relatedPrefixes: ["198.51.100.0/24"],
              originAsn: null,
            },
            "198.51.100.0/24": { relatedPrefixes: [], originAsn: "64501" },
          }),
          never,
        );
        assert.deepEqual(lines, [
          "198.51.100.0/24,US,US-CA,Oakland,95101",
          "198.51.101.0/24,US,US-CA,San Jose,95101",
        ]);
      },
    );

    await t.test(
      "a less-specific parent announced by another AS never blocks an owned /22 or /24",
      async () => {
        const wideLookup = fakeLookup({
          "216.236.12.0/22": {
            relatedPrefixes: ["216.236.8.0/21"],
            originAsn: "138997",
          },
          "216.236.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
        });
        const wideLines = await buildFeedLines(
          source(
            [
              row("216.236.12.0/22", {
                countryCode: "SG",
                region: "",
                city: "Queenstown Estate",
                postal: "",
              }),
            ],
            "138997",
          ),
          wideLookup,
          never,
        );
        assert.deepEqual(wideLines, [
          "216.236.12.0/24,SG,,Queenstown Estate,",
          "216.236.13.0/24,SG,,Queenstown Estate,",
          "216.236.14.0/24,SG,,Queenstown Estate,",
          "216.236.15.0/24,SG,,Queenstown Estate,",
        ]);
        assert.deepEqual(wideLookup.asked, ["216.236.12.0/22"]);

        const singleLookup = fakeLookup({
          "198.51.100.0/24": {
            relatedPrefixes: ["198.51.100.0/23"],
            originAsn: "64500",
          },
          "198.51.100.0/23": { relatedPrefixes: [], originAsn: "64501" },
        });
        const singleLines = await buildFeedLines(
          source([row("198.51.100.0/24")], "64500"),
          singleLookup,
          never,
        );
        assert.deepEqual(singleLines, [
          "198.51.100.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(singleLookup.asked, ["198.51.100.0/24"]);
      },
    );

    await t.test(
      "mixed foreign parent and foreign child excludes only the more-specific child",
      async () => {
        const lookup = fakeLookup({
          "216.236.12.0/22": {
            relatedPrefixes: ["216.236.8.0/21", "216.236.13.0/24"],
            originAsn: "138997",
          },
          "216.236.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
          "216.236.13.0/24": { relatedPrefixes: [], originAsn: "64501" },
        });
        const lines = await buildFeedLines(
          source([row("216.236.12.0/22")], "138997"),
          lookup,
          never,
        );
        assert.deepEqual(lines, [
          "216.236.12.0/24,US,US-CA,San Jose,95101",
          "216.236.14.0/24,US,US-CA,San Jose,95101",
          "216.236.15.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(lookup.asked, ["216.236.12.0/22", "216.236.13.0/24"]);
      },
    );

    await t.test(
      "an owned child alongside a foreign parent keeps its location and ignores the parent",
      async () => {
        const lookup = fakeLookup({
          "216.236.12.0/22": {
            relatedPrefixes: ["216.236.8.0/21", "216.236.13.0/24"],
            originAsn: "138997",
          },
          "216.236.13.0/24": {
            relatedPrefixes: ["216.236.8.0/21", "216.236.12.0/22"],
            originAsn: "138997",
          },
          "216.236.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
        });
        const lines = await buildFeedLines(
          source(
            [
              row("216.236.12.0/22"),
              row("216.236.13.0/24", { city: "Oakland" }),
            ],
            "138997",
          ),
          lookup,
          never,
        );
        assert.deepEqual(lines, [
          "216.236.13.0/24,US,US-CA,Oakland,95101",
          "216.236.12.0/24,US,US-CA,San Jose,95101",
          "216.236.14.0/24,US,US-CA,San Jose,95101",
          "216.236.15.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(
          [...lookup.asked].sort(),
          ["216.236.12.0/22", "216.236.13.0/24"],
        );
      },
    );

    await t.test(
      "equal, disjoint, IPv6, and malformed related_prefixes are ignored and never queried",
      async () => {
        const noise = [
          "216.236.12.0/22",
          "216.236.16.0/22",
          "216.236.11.0/24",
          "2001:db8::/48",
          "not-a-cidr",
          "216.236.12.0/24/extra",
          "999.0.0.1/24",
          "216.236..0/24",
          "216.236.12.0/33",
          "216.236.12.0/24 ",
          "",
          // Each would name a /24 inside the /22 if one octet check were
          // gone: a wrapping value, an empty octet, a leading zero, a space.
          "472.236.13.0/24",
          "216.236.13./24",
          "216.236.013.0/24",
          " 216.236.13.0/24",
        ];
        const foreignAnswers: Record<string, PrefixOverview> = {
          "216.236.12.0/22": { relatedPrefixes: noise, originAsn: "138997" },
        };
        for (const entry of noise)
          if (entry !== "216.236.12.0/22")
            foreignAnswers[entry] = { relatedPrefixes: [], originAsn: "64501" };
        const lookup = fakeLookup(foreignAnswers);
        const lines = await buildFeedLines(
          source([row("216.236.12.0/22")], "138997"),
          lookup,
          never,
        );
        assert.deepEqual(lines, [
          "216.236.12.0/24,US,US-CA,San Jose,95101",
          "216.236.13.0/24,US,US-CA,San Jose,95101",
          "216.236.14.0/24,US,US-CA,San Jose,95101",
          "216.236.15.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(lookup.asked, ["216.236.12.0/22"]);
      },
    );

    await t.test(
      "a /23 another AS announces takes both its /24s out of an owned /22",
      async () => {
        const lookup = fakeLookup({
          "216.236.12.0/22": {
            relatedPrefixes: ["216.236.14.0/23"],
            originAsn: "138997",
          },
          "216.236.14.0/23": { relatedPrefixes: [], originAsn: "64501" },
        });
        const lines = await buildFeedLines(
          source([row("216.236.12.0/22")], "138997"),
          lookup,
          never,
        );
        assert.deepEqual(lines, [
          "216.236.12.0/24,US,US-CA,San Jose,95101",
          "216.236.13.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(lookup.asked, ["216.236.12.0/22", "216.236.14.0/23"]);
      },
    );

    await t.test(
      "a /24 inside an owned child is not asked about on the parent's account",
      async () => {
        // Only the /22's answer names it: named by the /23's too, it would
        // have to be asked about for the /23.
        const lookup = fakeLookup({
          "216.236.12.0/22": {
            relatedPrefixes: ["216.236.13.0/24"],
            originAsn: "138997",
          },
          "216.236.13.0/24": { relatedPrefixes: [], originAsn: "64501" },
        });
        const lines = await buildFeedLines(
          source(
            [
              row("216.236.12.0/22"),
              row("216.236.12.0/23", { city: "Oakland" }),
            ],
            "138997",
          ),
          lookup,
          never,
        );
        assert.deepEqual(lines, [
          "216.236.12.0/24,US,US-CA,Oakland,95101",
          "216.236.13.0/24,US,US-CA,Oakland,95101",
          "216.236.14.0/24,US,US-CA,San Jose,95101",
          "216.236.15.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual([...lookup.asked].sort(), [
          "216.236.12.0/22",
          "216.236.12.0/23",
        ]);
      },
    );

    await t.test(
      "nothing longer than /24 is asked about, so it cannot fail a publish",
      async () => {
        const answers: Record<string, PrefixOverview> = {
          "198.51.100.0/24": {
            relatedPrefixes: ["198.51.100.128/25", "198.51.100.8/29"],
            originAsn: "138997",
          },
          "216.236.12.0/22": {
            relatedPrefixes: [
              "216.236.12.0/25",
              "216.236.13.0/24",
              "216.236.14.64/26",
              "216.236.15.7/32",
            ],
            originAsn: "138997",
          },
          "216.236.13.0/24": { relatedPrefixes: [], originAsn: "64501" },
        };
        const asked: string[] = [];
        const lines = await buildFeedLines(
          source([row("198.51.100.0/24"), row("216.236.12.0/22")], "138997"),
          {
            async overview(resource) {
              asked.push(resource);
              const answer = answers[resource];
              if (!answer) throw new UpstreamUnavailable();
              return answer;
            },
          },
          never,
        );
        // The foreign /24 beside them in the same answer is still left out.
        assert.deepEqual(lines, [
          "198.51.100.0/24,US,US-CA,San Jose,95101",
          "216.236.12.0/24,US,US-CA,San Jose,95101",
          "216.236.14.0/24,US,US-CA,San Jose,95101",
          "216.236.15.0/24,US,US-CA,San Jose,95101",
        ]);
        assert.deepEqual(asked.sort(), Object.keys(answers).sort());
      },
    );

    await t.test(
      "host bits make no network, and IPv6 has no related candidates",
      () => {
        for (const cidr of ["216.236.13.1/24", "2001:db8::1/32"])
          assert.equal(parseCidr(cidr), null, cidr);
        for (const cidr of [
          "0.0.0.0/0",
          "216.236.12.0/22",
          "216.236.13.1/32",
          "::/0",
          "2001:db8::/32",
          "2001:db8::1/128",
        ])
          assert.notEqual(parseCidr(cidr), null, cidr);
        assert.deepEqual(
          foreignRelatedCandidates("2001:db8::/32", ["2001:db8:1::/48"]),
          [],
        );
        // A /24 child: only the family can turn this one away.
        assert.deepEqual(
          foreignRelatedCandidates("2001::/16", ["2001:d00::/24"]),
          [],
        );
      },
    );

    await t.test(
      "the worker publishes owned /22 and /24 under foreign parents without querying them",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          await admin.query(
            "INSERT INTO countries (code, name) VALUES ('SG','Singapore') ON CONFLICT DO NOTHING",
          );
          const userId = await user();
          const token = await full(userId);

          // Owned /22 alone under a foreign /21 parent: publishes all four /24s.
          const wideOnly = (await asnRecord(userId, 138997)).id;
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'216.236.12.0/22','SG')`,
            [userId, wideOnly],
          );
          await enqueue(wideOnly, token);
          const wideLookup = fakeLookup({
            "216.236.12.0/22": {
              relatedPrefixes: ["216.236.8.0/21"],
              originAsn: "138997",
            },
            "216.236.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
          });
          const wideOutcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: wideLookup,
            files,
          });
          assert.equal(wideOutcome.state, "succeeded");
          const wideVersionId = (wideOutcome as { versionId: string })
            .versionId;
          assert.equal(
            (
              await readFile(join(storage, wideVersionId, "geofeed.csv"))
            ).toString("utf8"),
            "216.236.12.0/24,SG,,,\r\n" +
              "216.236.13.0/24,SG,,,\r\n" +
              "216.236.14.0/24,SG,,,\r\n" +
              "216.236.15.0/24,SG,,,\r\n",
          );
          assert.deepEqual(wideLookup.asked, ["216.236.12.0/22"]);

          // Owned /22 with both a foreign /21 parent and a foreign /24 child,
          // plus an owned /24 under a foreign /23 parent.
          const mixed = (await asnRecord(userId, 138998)).id;
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'198.51.100.0/24','US'),
                    ($1,$2,'216.236.12.0/22','SG')`,
            [userId, mixed],
          );
          await enqueue(mixed, token);
          const mixedLookup = fakeLookup({
            "198.51.100.0/24": {
              relatedPrefixes: ["198.51.100.0/23"],
              originAsn: "138998",
            },
            "198.51.100.0/23": { relatedPrefixes: [], originAsn: "64502" },
            "216.236.12.0/22": {
              relatedPrefixes: ["216.236.8.0/21", "216.236.13.0/24"],
              originAsn: "138998",
            },
            "216.236.8.0/21": { relatedPrefixes: [], originAsn: "402310" },
            "216.236.13.0/24": { relatedPrefixes: [], originAsn: "64501" },
          });
          const mixedOutcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: mixedLookup,
            files,
          });
          assert.equal(mixedOutcome.state, "succeeded");
          const mixedVersionId = (mixedOutcome as { versionId: string })
            .versionId;
          assert.equal(
            (
              await readFile(join(storage, mixedVersionId, "geofeed.csv"))
            ).toString("utf8"),
            "198.51.100.0/24,US,,,\r\n" +
              "216.236.12.0/24,SG,,,\r\n" +
              "216.236.14.0/24,SG,,,\r\n" +
              "216.236.15.0/24,SG,,,\r\n",
          );
          assert.deepEqual(
            [...mixedLookup.asked].sort(),
            ["198.51.100.0/24", "216.236.12.0/22", "216.236.13.0/24"],
          );
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a live answer with an unusable related prefix fails the publish",
      async () => {
        await drainQueue();
        const storage = await newStore();
        let entry = "";
        const ripe = await liveRipe(() => ({
          asns: [{ asn: 138997 }],
          related_prefixes: ["216.236.8.0/21", entry],
        }));
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = (await asnRecord(userId, 138997)).id;
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'216.236.12.0/22','US')`,
            [userId, asnId],
          );
          const unusable = [
            "not-a-cidr",
            " 216.236.13.0/24",
            "216.236.13.1/24",
            "2001:db8::1/32",
          ];
          const outcomes: unknown[] = [];
          for (entry of unusable) {
            await enqueue(asnId, token);
            outcomes.push([
              entry,
              await runOneFeedJob({
                queue,
                source: dbSource,
                generator,
                lookup: ripe.lookup,
                files,
              }),
            ]);
          }
          assert.deepEqual(
            outcomes,
            unusable.map((entry) => [
              entry,
              { state: "failed", failureCode: "generation_failed" },
            ]),
          );
          // One request a run: the answer is refused, not fetched again.
          assert.deepEqual(
            ripe.asked,
            unusable.map(() => "216.236.12.0/22"),
          );
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
        } finally {
          await ripe.close();
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "live parents, siblings, IPv6 and /25 prefixes publish all four /24s of an owned /22",
      async () => {
        await drainQueue();
        const storage = await newStore();
        const ripe = await liveRipe((resource) =>
          resource === "216.236.12.0/22"
            ? {
                asns: [{ asn: 138997 }],
                related_prefixes: [
                  "216.236.8.0/21",
                  "216.236.16.0/22",
                  "2001:db8::/48",
                  "216.236.13.128/25",
                ],
              }
            : { asns: [{ asn: 64501 }], related_prefixes: [] },
        );
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = (await asnRecord(userId, 138997)).id;
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'216.236.12.0/22','US')`,
            [userId, asnId],
          );
          await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: ripe.lookup,
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const versionId = (outcome as { versionId: string }).versionId;
          assert.equal(
            (await readFile(join(storage, versionId, "geofeed.csv"))).toString(
              "utf8",
            ),
            "216.236.12.0/24,US,,,\r\n" +
              "216.236.13.0/24,US,,,\r\n" +
              "216.236.14.0/24,US,,,\r\n" +
              "216.236.15.0/24,US,,,\r\n",
          );
          assert.deepEqual(ripe.asked, ["216.236.12.0/22"]);
        } finally {
          await ripe.close();
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "an untrustworthy upstream answer fails the run instead of emptying it",
      async () => {
        const failing: PrefixLookup = {
          async overview() {
            throw new Error("RIPE unavailable");
          },
        };
        await assert.rejects(
          generator.build(source([row("203.0.112.0/23")]), failing, never),
          /RIPE unavailable/,
        );
      },
    );

    await t.test("a prefix too broad to expand is refused", async () => {
      await assert.rejects(
        generator.build(source([row("10.0.0.0/4")]), fakeLookup(), never),
        /too broad/,
      );
    });

    await t.test("the line cap stops a runaway expansion", async () => {
      await assert.rejects(
        generator.build(
          source([
            row("10.0.0.0/8"),
            row("11.0.0.0/8"),
            row("12.0.0.0/8"),
            row("13.0.0.0/8"),
          ]),
          fakeLookup(),
          never,
        ),
        /exceeds 200000 lines/,
      );
    });

    await t.test("an empty feed is refused, not published", async () => {
      await assert.rejects(
        generator.build(source([]), fakeLookup(), never),
        /no lines/,
      );
    });

    await t.test(
      "the worker writes the exact bytes and publishes one version",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          const city = (
            await admin.query(
              `INSERT INTO cities (user_id, country_code, subdivision_code, name)
               VALUES ($1,'US','CA','San Jose') RETURNING id`,
              [userId],
            )
          ).rows[0].id as string;
          const zipcode = (
            await admin.query(
              `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
               VALUES ($1,'US','CA',$2,'95101') RETURNING id`,
              [userId, city],
            )
          ).rows[0].id as string;
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1,$2,'203.0.113.0/24','US','CA',$3,$4),
                    ($1,$2,'2001:db8::/48','US',NULL,NULL,NULL)`,
            [userId, asnId, city, zipcode],
          );
          const job = await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const versionId = (outcome as { versionId: string }).versionId;
          const expected = Buffer.from(
            "203.0.113.0/24,US,US-CA,San Jose,95101\r\n" +
              "2001:db8::/48,US,,,\r\n",
            "utf8",
          );
          const bytes = await readFile(join(storage, versionId, "geofeed.csv"));
          assert.equal(bytes.equals(expected), true);
          // Nothing else was left in the version directory.
          assert.deepEqual(await readdir(join(storage, versionId)), [
            "geofeed.csv",
          ]);
          const jobRow = (
            await admin.query(
              "SELECT state, version_id, attempts, failure_code FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "succeeded");
          assert.equal(jobRow.version_id, versionId);
          assert.equal(Number(jobRow.attempts), 1);
          assert.equal(jobRow.failure_code, null);
          const version = (
            await admin.query(
              "SELECT version, state, content_sha256, byte_size, line_count FROM feed_versions WHERE id=$1",
              [versionId],
            )
          ).rows[0];
          assert.equal(version.version, 1);
          assert.equal(version.state, "successful");
          assert.equal(
            version.content_sha256,
            createHash("sha256").update(expected).digest("hex"),
          );
          assert.equal(Number(version.byte_size), expected.byteLength);
          assert.equal(Number(version.line_count), 2);
          // The finish published it: one pointer names this version and the
          // public read now serves its bytes.
          assert.equal(await versions(asnId), 1);
          const publicId = (
            await admin.query("SELECT public_id FROM user_asns WHERE id=$1", [
              asnId,
            ])
          ).rows[0].public_id as string;
          const published = await new PostgresPublication(pool!).currentFeed(
            publicId,
          );
          assert.ok(published);
          assert.equal(published.versionId, versionId);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "with nothing retired the worker prints every stored column, byte for byte",
      async () => {
        // Review finding A11 moved the retired rule out of the source's SQL
        // into `printedLocation`. Where nothing is retired the bytes must not
        // move: these are the ones the build before it wrote for this record,
        // across every shape a line takes — country alone, a region, a city
        // and a zipcode (with the commas and line breaks `clean` drops), a
        // wide prefix expanded around its child, an IPv6 parent giving way to
        // its child, and the inactive and unlocated rows printing nothing.
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          assert.equal(
            (
              await admin.query(
                `SELECT (SELECT count(*) FROM countries WHERE retired_at IS NOT NULL)
                      + (SELECT count(*) FROM subdivisions WHERE retired_at IS NOT NULL) AS n`,
              )
            ).rows[0].n,
            "0",
          );
          await admin.query(
            `INSERT INTO countries (code, name)
             VALUES ('SG','Singapore'),('JP','Japan'),('HK','Hong Kong'),('DE','Germany')
             ON CONFLICT DO NOTHING`,
          );
          await admin.query(
            `INSERT INTO subdivisions (country_code, code, name)
             VALUES ('HK','KKC','Kowloon City'),('DE','BY','Bavaria')
             ON CONFLICT DO NOTHING`,
          );
          const city = async (
            country: string,
            subdivision: string | null,
            name: string,
          ) =>
            (
              await admin.query(
                `INSERT INTO cities (user_id, country_code, subdivision_code, name)
                 VALUES ($1,$2,$3,$4) RETURNING id`,
                [userId, country, subdivision, name],
              )
            ).rows[0].id as string;
          const zipcode = async (
            country: string,
            subdivision: string,
            cityId: string,
            code: string,
          ) =>
            (
              await admin.query(
                `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
                 VALUES ($1,$2,$3,$4,$5) RETURNING id`,
                [userId, country, subdivision, cityId, code],
              )
            ).rows[0].id as string;
          const gardens = await city("US", "CA", "Los,Angeles\r\nGardens");
          const tokyo = await city("JP", null, "Tokyo");
          const kowloon = await city("HK", "KKC", "Kowloon City");
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active,
                                   country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1,$2,'192.0.2.0/24',true,'SG',NULL,NULL,NULL),
                    ($1,$2,'198.51.100.0/22',true,'US','CA',$3,$4),
                    ($1,$2,'198.51.101.0/24',true,'JP',NULL,$5,NULL),
                    ($1,$2,'203.0.113.0/24',true,'HK','KKC',$6,$7),
                    ($1,$2,'2001:db8::/48',true,'DE',NULL,NULL,NULL),
                    ($1,$2,'2001:db8::/64',true,'DE','BY',NULL,NULL),
                    ($1,$2,'2001:db8:1::/48',true,'US',NULL,NULL,NULL),
                    ($1,$2,'100.64.0.0/24',false,'US','CA',NULL,NULL),
                    ($1,$2,'100.64.1.0/24',true,NULL,NULL,NULL,NULL)`,
            [
              userId,
              asnId,
              gardens,
              await zipcode("US", "CA", gardens, "900,01"),
              tokyo,
              kowloon,
              await zipcode("HK", "KKC", kowloon, "999077"),
            ],
          );
          await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const versionId = (outcome as { versionId: string }).versionId;
          assert.equal(
            (await readFile(join(storage, versionId, "geofeed.csv"))).toString(
              "utf8",
            ),
            "192.0.2.0/24,SG,,,\r\n" +
              "198.51.101.0/24,JP,,Tokyo,\r\n" +
              "198.51.100.0/24,US,US-CA,LosAngelesGardens,90001\r\n" +
              "198.51.102.0/24,US,US-CA,LosAngelesGardens,90001\r\n" +
              "198.51.103.0/24,US,US-CA,LosAngelesGardens,90001\r\n" +
              "203.0.113.0/24,HK,HK-KKC,Kowloon City,999077\r\n" +
              "2001:db8::/48,DE,,,\r\n" +
              "2001:db8::/64,DE,DE-BY,,\r\n" +
              "2001:db8:1::/48,US,,,\r\n",
          );
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a retired code prints empty, and the prefix keeps it",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO countries (code, name) VALUES ('HK','Hong Kong'),('AD','Andorra')
             ON CONFLICT DO NOTHING`,
          );
          await admin.query(
            `INSERT INTO subdivisions (country_code, code, name)
             VALUES ('HK','NKT','Kwai Tsing District'),('AD','07','Andorra la Vella')
             ON CONFLICT DO NOTHING`,
          );
          // The owner's own city and zipcode at each subdivision.
          const place = async (
            country: string,
            subdivision: string,
            city: string,
            postal: string,
          ) => {
            const cityId = (
              await admin.query(
                `INSERT INTO cities (user_id, country_code, subdivision_code, name)
                 VALUES ($1,$2,$3,$4) RETURNING id`,
                [userId, country, subdivision, city],
              )
            ).rows[0].id as string;
            const zipcodeId = (
              await admin.query(
                `INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code)
                 VALUES ($1,$2,$3,$4,$5) RETURNING id`,
                [userId, country, subdivision, cityId, postal],
              )
            ).rows[0].id as string;
            return [cityId, zipcodeId];
          };
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, subdivision_code, city_id, zipcode_id)
             VALUES ($1,$2,'203.0.113.0/24','HK','NKT',$3,$4),
                    ($1,$2,'198.51.100.0/24','AD','07',$5,$6),
                    ($1,$2,'2001:db8::/48','HK',NULL,NULL,NULL)`,
            [
              userId,
              asnId,
              ...(await place("HK", "NKT", "Kwai Chung", "999077")),
              ...(await place("AD", "07", "Andorra la Vella", "AD500")),
            ],
          );
          const codes = async () =>
            (
              await admin.query(
                `SELECT country_code, subdivision_code FROM prefixes
                  WHERE user_asn_id = $1 ORDER BY canonical_cidr`,
                [asnId],
              )
            ).rows;
          const stored = await codes();
          // An ISO 3166 sync retired HK-NKT, and Andorra as a whole country
          // (epic 10, story 2): the region of the first prints empty while its
          // city and postal print as before, and the second prints no location
          // at all, city and postal too (review finding A4: RFC 8805's "do not
          // geolocate"), whatever its subdivision's status.
          await admin.query(
            "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'NKT'",
          );
          await admin.query(
            "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AD'",
          );
          await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const versionId = (outcome as { versionId: string }).versionId;
          assert.equal(
            (await readFile(join(storage, versionId, "geofeed.csv"))).equals(
              Buffer.from(
                "198.51.100.0/24,,,,\r\n" +
                  "203.0.113.0/24,HK,,Kwai Chung,999077\r\n" +
                  "2001:db8::/48,HK,,,\r\n",
                "utf8",
              ),
            ),
            true,
          );
          // Only the dictionary row's status moved: every prefix keeps its
          // codes, so a restore prints them again.
          assert.deepEqual(await codes(), stored);
          await admin.query(
            "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'HK' AND code = 'NKT'",
          );
          await admin.query(
            "UPDATE countries SET retired_at = NULL WHERE code = 'AD'",
          );
          assert.deepEqual(
            (await dbSource.load(asnId)).rows.map((row) =>
              [
                row.cidr,
                row.countryCode,
                row.region,
                row.city,
                row.postal,
              ].join(","),
            ),
            [
              "198.51.100.0/24,AD,AD-07,Andorra la Vella,AD500",
              "203.0.113.0/24,HK,HK-NKT,Kwai Chung,999077",
              "2001:db8::/48,HK,,,",
            ],
          );
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "an annotation mid-run makes the completion refuse",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const revision = async () =>
            Number(
              (
                await admin.query(
                  "SELECT revision FROM user_asns WHERE id=$1",
                  [asnId],
                )
              ).rows[0].revision,
            );
          const before = await revision();
          const job = await enqueue(asnId, token);
          const claim = await queue.claim();
          assert.ok(claim);
          // The owner annotates after the click, through the path the UI uses:
          // the record's revision moves, which is the only signal the finish has
          // that the bytes it produced are no longer current.
          const prefixId = (
            await admin.query("SELECT id FROM prefixes WHERE user_asn_id=$1", [
              asnId,
            ])
          ).rows[0].id as string;
          await new PostgresPrefixes(store).setLocation(
            token,
            asnId,
            prefixId,
            { countryCode: "CA", subdivisionCode: "QC" },
          );
          assert.equal(await revision(), before + 1);
          const outcome = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup: fakeLookup(), files },
            claim,
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "stale",
          });
          // Nothing was registered, no file was left and nothing was published.
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          assert.equal(
            await new PostgresPublication(pool!).currentFeed(
              (
                await admin.query(
                  "SELECT public_id FROM user_asns WHERE id=$1",
                  [asnId],
                )
              ).rows[0].public_id as string,
            ),
            null,
          );
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "stale");
          assert.equal(jobRow.version_id, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "an account change mid-run ends the job stale, and publishing again works",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const claim = await queue.claim();
          assert.ok(claim);
          assert.equal(claim.id, job.id);
          // A password change moves the account's version; the job remembers
          // the one it was accepted under, so the finish is refused as stale.
          await admin.query(
            "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
            [userId],
          );
          const outcome = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup: fakeLookup(), files },
            claim,
          );
          assert.deepEqual(outcome, { state: "failed", failureCode: "stale" });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "stale");
          assert.equal(jobRow.version_id, null);
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_pointers WHERE user_asn_id=$1",
                [asnId],
              )
            ).rows[0].n,
            0,
          );
          // Nothing was wrong with the feed: a new click under the account as
          // it is now publishes.
          const again = await enqueue(asnId, await full(userId));
          const retried = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.equal(retried.state, "succeeded");
          assert.equal(
            (
              await admin.query("SELECT state FROM feed_jobs WHERE id=$1", [
                again.id,
              ])
            ).rows[0].state,
            "succeeded",
          );
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a stale finish that runs past the deadline before it is failed is deadline_exceeded",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const real = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const claim = await queue.claim();
          assert.ok(claim);
          assert.equal(claim.id, job.id);
          await admin.query(
            "UPDATE user_asns SET revision = revision + 1 WHERE id=$1",
            [asnId],
          );
          // The refused file is discarded between the stale finish and the
          // failure: the deadline passes right there, so the failure records
          // the deadline, which keeps precedence over `stale`.
          const files = {
            writeFeedVersion: (id: string, bytes: Uint8Array) =>
              real.writeFeedVersion(id, bytes),
            async discardFeedVersion(id: string) {
              await admin.query(
                `UPDATE feed_jobs SET
                   received_at = clock_timestamp() - interval '61 seconds',
                   deadline_at = clock_timestamp() - interval '1 second'
                 WHERE id=$1`,
                [job.id],
              );
              await real.discardFeedVersion(id);
            },
          };
          const outcome = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup: fakeLookup(), files },
            claim,
          );
          assert.deepEqual(outcome, { state: "failed", failureCode: "stale" });
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "deadline_exceeded");
          assert.equal(jobRow.version_id, null);
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a short lease is renewed while the run continues, so a long run still commits",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          // A one-second lease: the claim's own window is gone long before this
          // run finishes, and only the heartbeat keeps the job.
          const shortLived = new PostgresFeedQueue(pool!, { leaseMs: 1_000 });
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const claim = await shortLived.claim();
          assert.ok(claim);
          assert.ok(
            claim.deadlineAt.getTime() - Date.now() > 50_000,
            "the deadline is still the whole budget",
          );
          const slow = {
            async build(
              record: FeedSourceRecord,
              lookup: PrefixLookup,
              signal: AbortSignal,
            ) {
              await new Promise((resolve) => setTimeout(resolve, 2_500));
              return generator.build(record, lookup, signal);
            },
          };
          const running = runClaimedFeedJob(
            {
              queue: shortLived,
              source: dbSource,
              generator: slow,
              lookup: fakeLookup(),
              files,
            },
            claim,
          );
          // Past the claim's own second, the lease is alive only because the run
          // renewed it — and it is still bounded by the deadline.
          await new Promise((resolve) => setTimeout(resolve, 1_600));
          const live = (
            await admin.query(
              `SELECT lease_until > clock_timestamp() AS live,
                      lease_until < deadline_at AS bounded
                 FROM feed_jobs WHERE id=$1`,
              [job.id],
            )
          ).rows[0];
          assert.equal(live.live, true);
          assert.equal(live.bounded, true);
          const outcome = await running;
          assert.equal(outcome.state, "succeeded");
          assert.equal(await versions(asnId), 1);
          const versionId = (outcome as { versionId: string }).versionId;
          assert.deepEqual(await readdir(storage), [versionId]);
          const jobRow = (
            await admin.query(
              "SELECT state, version_id, lease_until FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "succeeded");
          assert.equal(jobRow.version_id, versionId);
          assert.equal(jobRow.lease_until, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test("an owner disabled mid-run gets no version", async () => {
      await drainQueue();
      const storage = await newStore();
      try {
        const files = new FileFeedStore(storage);
        const userId = await user();
        const asnId = await record(userId);
        const token = await full(userId);
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
          [userId, asnId],
        );
        const job = await enqueue(asnId, token);
        await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
          userId,
        ]);
        const outcome = await runOneFeedJob({
          queue,
          source: dbSource,
          generator,
          lookup: fakeLookup(),
          files,
        });
        assert.deepEqual(outcome, {
          state: "failed",
          failureCode: "stale",
        });
        // The bytes were written for a record nobody may publish for, so they
        // are removed rather than left to look like a version.
        assert.equal(await versions(asnId), 0);
        assert.deepEqual(await readdir(storage), []);
        const jobRow = (
          await admin.query(
            "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
            [job.id],
          )
        ).rows[0];
        assert.equal(jobRow.state, "failed");
        assert.equal(jobRow.failure_code, "stale");
        assert.equal(jobRow.version_id, null);
      } finally {
        await rm(storage, { recursive: true, force: true });
      }
    });

    await t.test(
      "a record soft-deleted mid-run produces no version",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          await admin.query(
            "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id=$1",
            [asnId],
          );
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "generation_failed",
          });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          assert.equal(
            (
              await admin.query("SELECT state FROM feed_jobs WHERE id=$1", [
                job.id,
              ])
            ).rows[0].state,
            "failed",
          );
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a finish that commits and then errors keeps its file",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          // The commit lands, then the answer is lost on the way back: the
          // worker must not delete a file whose version the job already records.
          const committedThenLost: FeedJobQueue = {
            claim: () => queue.claim(),
            sweep: () => queue.sweep(),
            renew: (claim) => queue.renew(claim),
            fail: (claim, code) => queue.fail(claim, code),
            committedVersion: (jobId) => queue.committedVersion(jobId),
            currentContentSha: (asnId) => queue.currentContentSha(asnId),
            completeUnchanged: (claim, sha) =>
              queue.completeUnchanged(claim, sha),
            async complete(claim, version) {
              assert.equal(await queue.complete(claim, version), "ok");
              throw new Error("connection lost after commit");
            },
          };
          const outcome = await runOneFeedJob({
            queue: committedThenLost,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const versionId = (outcome as { versionId: string }).versionId;
          assert.deepEqual(await readdir(storage), [versionId]);
          assert.equal(await versions(asnId), 1);
          const jobRow = (
            await admin.query(
              "SELECT state, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "succeeded");
          assert.equal(jobRow.version_id, versionId);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "an unparseable upstream answer is a generation fault, not an outage",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          // The registry answered; the answer is not the shape this feed can use.
          // That is this pipeline's problem, not an outage, so it must not be
          // reported as `upstream_unavailable`.
          const unparseable = (() => {
            try {
              return parsePrefixOverview({ data: { related_prefixes: 5 } });
            } catch (error) {
              return error as Error;
            }
          })();
          const job = await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: {
              async overview() {
                throw unparseable;
              },
            },
            files,
          });
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "generation_failed",
          });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.failure_code, "generation_failed");
          assert.equal(jobRow.version_id, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "an unreachable registry fails the job as upstream_unavailable",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: {
              async overview() {
                // What the adapter raises for a refused connection.
                throw new UpstreamUnavailable();
              },
            },
            files,
          });
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "upstream_unavailable",
          });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "upstream_unavailable");
          assert.equal(jobRow.version_id, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a generation fault stays generation_failed and writes nothing",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          // No annotated prefix at all: the upstream is never asked, and the
          // generator refuses to produce an empty artefact. That is this
          // pipeline's fault, not the registry's.
          const job = await enqueue(asnId, token);
          const outcome = await runOneFeedJob({
            queue,
            source: dbSource,
            generator,
            lookup: fakeLookup(),
            files,
          });
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "generation_failed",
          });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "generation_failed");
          assert.equal(jobRow.version_id, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a deadline that passes mid-run aborts the work and leaves nothing",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          // The deadline is set before the claim so the snapshot the worker
          // receives is the one under test: three seconds of budget, two of which
          // the pipeline keeps for the finish, so the hanging lookup is aborted
          // after about a second.
          await admin.query(
            `UPDATE feed_jobs SET
               received_at = clock_timestamp() - interval '57 seconds',
               deadline_at = clock_timestamp() + interval '3 seconds'
             WHERE id=$1`,
            [job.id],
          );
          const claim = await queue.claim();
          assert.ok(claim);
          const outcome = await runClaimedFeedJob(
            {
              queue,
              source: dbSource,
              generator,
              lookup: hangingLookup,
              files,
            },
            claim,
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "deadline_exceeded",
          });
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
          const jobRow = (
            await admin.query(
              "SELECT state, failure_code, lease_until FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "failed");
          assert.equal(jobRow.failure_code, "deadline_exceeded");
          assert.equal(jobRow.lease_until, null);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "a budget that is already spent never starts the run",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const claim = await queue.claim();
          assert.ok(claim);
          // The queue wait alone consumed the whole budget: the row says so, and
          // the claim snapshot is what the pipeline sees.
          await admin.query(
            `UPDATE feed_jobs SET
               received_at = clock_timestamp() - interval '61 seconds',
               deadline_at = clock_timestamp() - interval '1 second'
             WHERE id=$1`,
            [job.id],
          );
          const lookup = fakeLookup();
          const outcome = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup, files },
            {
              ...claim,
              deadlineAt: new Date(Date.now() - 1_000),
            },
          );
          assert.deepEqual(outcome, {
            state: "failed",
            failureCode: "deadline_exceeded",
          });
          // Nothing was even read from the source, let alone from RIPE.
          assert.deepEqual(lookup.asked, []);
          assert.equal(await versions(asnId), 0);
          assert.deepEqual(await readdir(storage), []);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test(
      "only the current fence may commit; the stale attempt is discarded",
      async () => {
        await drainQueue();
        const storage = await newStore();
        try {
          const files = new FileFeedStore(storage);
          const userId = await user();
          const asnId = await record(userId);
          const token = await full(userId);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.112.0/23','US')`,
            [userId, asnId],
          );
          const job = await enqueue(asnId, token);
          const stale = await queue.claim();
          assert.ok(stale);
          await admin.query(
            "UPDATE feed_jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [job.id],
          );
          const fresh = await queue.claim();
          assert.ok(fresh);
          assert.ok(fresh.attempts > stale.attempts);
          const losing = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup: fakeLookup(), files },
            stale,
          );
          assert.deepEqual(losing, { state: "abandoned" });
          // Its bytes are gone: the file had no database half.
          assert.deepEqual(await readdir(storage), []);
          const winner = await runClaimedFeedJob(
            { queue, source: dbSource, generator, lookup: fakeLookup(), files },
            fresh,
          );
          assert.equal(winner.state, "succeeded");
          assert.equal(await versions(asnId), 1);
          const jobRow = (
            await admin.query(
              "SELECT state, version_id, attempts FROM feed_jobs WHERE id=$1",
              [job.id],
            )
          ).rows[0];
          assert.equal(jobRow.state, "succeeded");
          assert.equal(
            jobRow.version_id,
            (winner as { versionId: string }).versionId,
          );
          assert.equal(Number(jobRow.attempts), 2);
          assert.deepEqual(await readdir(storage), [
            (winner as { versionId: string }).versionId,
          ]);
        } finally {
          await rm(storage, { recursive: true, force: true });
        }
      },
    );

    await t.test("an idle queue produces nothing", async () => {
      await drainQueue();
      assert.deepEqual(
        await runOneFeedJob({
          queue,
          source: dbSource,
          generator,
          lookup: fakeLookup(),
          files: new FileFeedStore(await newStore()),
        }),
        { state: "idle" },
      );
    });
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});

/**
 * No database: a queue that only records how the run ended. One lookup fails
 * while the run's other readers are inside theirs.
 */
test(
  "a run that is over stops its other lookups and keeps its failure code",
  { timeout: 30_000 },
  async (t) => {
    for (const [failure, failureCode] of [
      [new UpstreamUnavailable(), "upstream_unavailable"],
      [new Error("unusable answer"), "generation_failed"],
    ] as const)
      await t.test(failureCode, async () => {
        const cidrs = Array.from({ length: 30 }, (_, i) => `10.0.${i}.0/24`);
        const asked: string[] = [];
        let stopped = 0;
        let askedAtFailure = -1;
        let failFirst!: () => void;
        const lookup: PrefixLookup = {
          overview(resource, signal) {
            asked.push(resource);
            if (resource === cidrs[0])
              return new Promise((_resolve, reject) => {
                failFirst = () => reject(failure);
              });
            // Slow answers: without the abort each one lets its reader ask for
            // the next prefix.
            return new Promise((resolve, reject) => {
              const timer = setTimeout(
                () => resolve({ relatedPrefixes: [], originAsn: null }),
                100,
              );
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  stopped++;
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          },
        };
        const recorded: string[] = [];
        const unused = async () => assert.fail("not part of this run");
        const queue: FeedJobQueue = {
          claim: unused,
          complete: unused,
          sweep: unused,
          committedVersion: unused,
          currentContentSha: async () => null,
          completeUnchanged: unused,
          renew: async () => new Date(Date.now() + 12_000),
          // Slow, as a busy database is: the readers must already be stopped.
          async fail(_claim, code) {
            recorded.push(code);
            askedAtFailure = asked.length;
            await new Promise((resolve) => setTimeout(resolve, 300));
            return true;
          },
        };
        const claim = {
          id: randomUUID(),
          userAsnId: randomUUID(),
          state: "running",
          leaseUntil: new Date(Date.now() + 12_000),
          deadlineAt: new Date(Date.now() + 60_000),
        } as FeedJobClaim;
        const running = runClaimedFeedJob(
          {
            queue,
            source: { load: async () => source(cidrs.map((c) => row(c))) },
            generator: new LegacyFeedGenerator(),
            lookup,
            files: {
              writeFeedVersion: unused,
              discardFeedVersion: unused,
            },
          },
          claim,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(asked.length, 6);
        failFirst();
        assert.deepEqual(await running, { state: "failed", failureCode });
        assert.deepEqual(recorded, [failureCode]);
        // The five other readers were cut short and asked for nothing more.
        assert.equal(stopped, 5);
        assert.equal(askedAtFailure, 6);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(asked.length, 6);
      });
  },
);

/**
 * The adapter's own classification, without a database: which failures are an
 * outage (`UpstreamUnavailable`, the job's `upstream_unavailable`) and which are
 * an answer this feed cannot use (a plain error, the job's `generation_failed`).
 * A local server stands in for RIPE so the transport really is exercised.
 */
test(
  "RIPE prefix-overview separates transport faults from unparseable answers",
  { timeout: 30_000 },
  async (t) => {
    // What the next request is answered with, and how many arrived.
    let current: {
      status: number;
      body: string;
      hang: boolean;
      destroySocket?: boolean;
      requests: number;
    } = { status: 200, body: "", hang: false, requests: 0 };
    let lastUrl = "";
    const server: Server = createServer((request, response) => {
      lastUrl = request.url ?? "";
      current.requests += 1;
      if (current.destroySocket) {
        current.destroySocket = false;
        request.socket.destroy();
        return;
      }
      if (current.hang) return; // never answers: the adapter's own timeout ends it
      response.writeHead(current.status, {
        "content-type": "application/json",
      });
      response.end(current.body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/data.json`;
    const signal = new AbortController().signal;
    try {
      await t.test("the request keeps the legacy shape", async () => {
        current = {
          status: 200,
          body: '{"data":{"related_prefixes":[]}}',
          hang: false,
          requests: 0,
        };
        for (const sourceApp of [undefined, "other-app"]) {
          const lookup = new RipePrefixOverview({
            url,
            timeoutMs: 1_000,
            maxRetry: 1,
            sourceApp,
          });
          await lookup.overview("203.0.113.0/24", signal);
          const requested = new URL(lastUrl, "http://127.0.0.1");
          assert.equal(requested.pathname, "/data.json");
          // The one addition: the identifier RIPEstat asks every caller for.
          assert.deepEqual(Object.fromEntries(requested.searchParams), {
            resource: "203.0.113.0/24",
            min_peers_seeing: "2",
            sourceapp: sourceApp ?? "geofeed-maintain",
          });
        }
      });

      await t.test(
        "a 2xx body this feed cannot use is a plain error",
        async () => {
          current = {
            status: 200,
            body: '{"data":{"related_prefixes":5}}',
            hang: false,
            requests: 0,
          };
          const lookup = new RipePrefixOverview({
            url,
            timeoutMs: 1_000,
            maxRetry: 3,
          });
          await assert.rejects(
            () => lookup.overview("203.0.113.0/24", signal),
            (error: unknown) =>
              error instanceof Error && !(error instanceof UpstreamUnavailable),
          );
          // The same answer is not worth fetching three times.
          assert.equal(current.requests, 1);
        },
      );

      await t.test("a non-2xx answer is an outage", async () => {
        current = { status: 503, body: "", hang: false, requests: 0 };
        const lookup = new RipePrefixOverview({
          url,
          timeoutMs: 1_000,
          maxRetry: 2,
        });
        await assert.rejects(
          () => lookup.overview("203.0.113.0/24", signal),
          (error: unknown) => error instanceof UpstreamUnavailable,
        );
      });

      await t.test("a silent upstream times out as an outage", async () => {
        current = { status: 200, body: "", hang: true, requests: 0 };
        const lookup = new RipePrefixOverview({
          url,
          timeoutMs: 100,
          maxRetry: 1,
        });
        const started = Date.now();
        await assert.rejects(
          () => lookup.overview("203.0.113.0/24", signal),
          (error: unknown) => error instanceof UpstreamUnavailable,
        );
        assert.ok(Date.now() - started < 5_000);
      });

      await t.test("the caller's own abort is not relabelled", async () => {
        current = { status: 200, body: "", hang: true, requests: 0 };
        const lookup = new RipePrefixOverview({
          url,
          timeoutMs: 10_000,
          maxRetry: 1,
        });
        const budget = AbortSignal.timeout(150);
        await assert.rejects(
          () => lookup.overview("203.0.113.0/24", budget),
          (error: unknown) => !(error instanceof UpstreamUnavailable),
        );
      });

      await t.test(
        "a refused connection retries and surfaces as an outage",
        async () => {
          const unused = createServer();
          await new Promise<void>((resolve) =>
            unused.listen(0, "127.0.0.1", resolve),
          );
          const unusedAddress = unused.address();
          assert.ok(unusedAddress && typeof unusedAddress === "object");
          const closedUrl = `http://127.0.0.1:${unusedAddress.port}/data.json`;
          await new Promise<void>((resolve) => unused.close(() => resolve()));
          const lookup = new RipePrefixOverview({
            url: closedUrl,
            timeoutMs: 1_000,
            maxRetry: 2,
          });
          await assert.rejects(
            () => lookup.overview("203.0.113.0/24", signal),
            (error: unknown) => error instanceof UpstreamUnavailable,
          );
        },
      );

      await t.test(
        "a reset socket is retried and succeeds on the next attempt",
        async () => {
          current = {
            status: 200,
            body: '{"data":{"related_prefixes":[]}}',
            hang: false,
            destroySocket: true,
            requests: 0,
          };
          const lookup = new RipePrefixOverview({
            url,
            timeoutMs: 1_000,
            maxRetry: 2,
          });
          const answer = await lookup.overview("203.0.113.0/24", signal);
          assert.deepEqual(answer, { relatedPrefixes: [], originAsn: null });
          assert.equal(current.requests, 2);
        },
      );

      await t.test("a non-JSON 200 answer is not retried", async () => {
        current = {
          status: 200,
          body: "not-json",
          hang: false,
          requests: 0,
        };
        const lookup = new RipePrefixOverview({
          url,
          timeoutMs: 1_000,
          maxRetry: 3,
        });
        await assert.rejects(
          () => lookup.overview("203.0.113.0/24", signal),
          (error: unknown) =>
            error instanceof Error && !(error instanceof UpstreamUnavailable),
        );
        assert.equal(current.requests, 1);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
