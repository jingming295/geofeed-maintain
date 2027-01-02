import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { PostgresTaskLimiter } from "../../src/infra/db/rate-limit";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  RipeAnnouncedPrefixes,
  defaultAnnouncedPrefixesUrl,
  readAnnouncedPrefixesConfig,
} from "../../src/infra/ripe/announced-prefixes";
import {
  candidateIsFresh,
  candidateTtlMs,
  inputDigest,
  isAnnounced,
  parseAnnouncedPrefixes,
  parseCandidateConfirmation,
  planPrefixSync,
  PrefixSyncFailure,
  syncWindowMs,
  upstreamBudgetMs,
  type AnnouncedPrefix,
} from "../../src/modules/catalog/domain/prefix-sync";
import type { AnnouncedPrefixes } from "../../src/modules/catalog/ports/prefix-sync";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../src/modules/publication/application/generate";
import type { PrefixOverview } from "../../src/modules/publication/ports/generator";
import { prefixHandlers } from "../../src/server/catalog/http";
import { prefixSyncHandlers } from "../../src/server/catalog/prefix-sync-http";
import { publicationHandlers } from "../../src/server/publication/http";
import {
  catalogRows,
  fixture,
  invalid,
  noStore,
  testSchema,
  waitsForApply,
} from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const syncPath = (asnId: string) =>
  `https://catalog.example/api/manage/asns/${asnId}/prefix-sync`;

type Counts = {
  added: number;
  refreshed: number;
  deactivated: number;
  unchanged: number;
};

/** A zero-active sync's answer: what a confirmation would touch and its deadline. */
type CandidateBody = {
  id: string;
  affected: number;
  recordRevision: number;
  inputDigest: string;
  expiresAt: string;
};

type SyncBody = {
  code: number | string;
  message?: string;
  data?: {
    sync?: Counts | { candidate: CandidateBody };
  };
};

type CandidateRow = {
  id: string;
  state: string;
  record_revision: number;
  input_digest: string;
  affected_prefix_ids: string[];
  expires_at: Date;
  finished_at: Date | null;
};

/**
 * The registry, as the sync sees it. `body` is the JSON the real adapter would
 * have received, so every case runs through the production parser; `failure` is
 * the adapter's sanitized refusal; `gate` holds a refresh in flight so a second
 * one can be observed while `entered` announces that it got that far.
 */
class FakeAnnounced implements AnnouncedPrefixes {
  readonly calls: Array<{ asNumber: number; now: Date }> = [];
  body: unknown = { data: { prefixes: [] } };
  failure: PrefixSyncFailure | null = null;
  gate: (() => Promise<void>) | null = null;
  entered: (() => void) | null = null;

  async list(
    asNumber: number,
    now: Date,
    signal: AbortSignal,
  ): Promise<AnnouncedPrefix[]> {
    this.calls.push({ asNumber, now });
    this.entered?.();
    if (this.gate) await this.gate();
    // The real adapter turns an exhausted budget into the same refusal, so the
    // sync can never mistake a timeout for a cancelled request.
    if (signal.aborted) throw new PrefixSyncFailure("upstream_unavailable");
    if (this.failure) throw this.failure;
    return parseAnnouncedPrefixes(this.body, now);
  }
}

/** An instant a few hours ago, inside the 48-hour window. */
const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * 3_600_000).toISOString();

const registryBody = (
  ...entries: Array<{ prefix: string; endtime?: string | null }>
) => ({
  status: "ok",
  status_code: 200,
  data: {
    resource: "AS64500",
    prefixes: entries.map(({ prefix, endtime }) => ({
      prefix,
      timelines: [
        {
          starttime: "2026-01-01T00:00:00",
          endtime: endtime === undefined ? hoursAgo(6) : endtime,
        },
      ],
    })),
  },
});

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

test(
  "PostgreSQL prefix sync from announced-prefixes",
  { timeout: 180_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const storage = await mkdtemp(join(tmpdir(), "geofeed-prefix-sync-"));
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
      name = await testSchema(admin, "prefix_sync_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const {
        user,
        record,
        full,
        prefix: addPrefix,
      } = catalogRows(admin, store);
      const announced = new FakeAnnounced();
      const sync = new PostgresPrefixSync(store, announced, pool);
      // The limiter has its own suite (rate-limit-tasks); here every refresh
      // passes.
      const limiter = { admit: async () => 0, charge: async () => {} };
      const handlers = prefixSyncHandlers(() => ({ sync, origin, limiter }));
      const files = new FileFeedStore(storage);
      const published = publicationHandlers(() => ({
        feeds: new PostgresPublication(pool!),
        files,
      }));
      // The worker's own path, for the "publish after deactivation" row: the
      // generator reads through the production SQL source, and the finish
      // transaction publishes inside the job.
      const jobs = new PostgresFeedJobs(store);
      const queue = new PostgresFeedQueue(pool);
      const feedSource = new PostgresFeedSource(pool);
      const generator = new LegacyFeedGenerator();
      const lookup = {
        async overview(): Promise<PrefixOverview> {
          return { relatedPrefixes: [], originAsn: null };
        },
      };

      // Only the dictionary rows these cases need.
      await admin.query(
        "INSERT INTO countries VALUES ('US', 'United States'), ('DE', 'Germany')",
      );
      await admin.query(
        "INSERT INTO subdivisions (country_code, code, name) VALUES ('US', 'CA', 'California'), ('DE', 'BY', 'Bayern')",
      );

      const resetRegistry = () => {
        announced.calls.length = 0;
        announced.body = { data: { prefixes: [] } };
        announced.failure = null;
        announced.gate = null;
        announced.entered = null;
      };

      const request = (
        asnId: string,
        options: {
          token?: string;
          originAt?: string | null;
          body?: string;
          contentType?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          "content-type": options.contentType ?? "application/json",
        };
        const requestOrigin =
          options.originAt === undefined ? origin : options.originAt;
        if (requestOrigin !== null) headers.origin = requestOrigin;
        if (options.token)
          headers.cookie = `geofeed_pg_session=${options.token}`;
        return new Request(syncPath(asnId), {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        });
      };
      const refresh = async (
        asnId: string,
        token: string,
      ): Promise<{ status: number; body: SyncBody }> => {
        const response = await handlers.create(
          request(asnId, { token }),
          asnId,
        );
        return {
          status: response.status,
          body: (await response.json()) as SyncBody,
        };
      };

      type Row = {
        id: string;
        cidr: string;
        route_active: boolean;
        last_seen_at: Date | null;
        country_code: string | null;
        subdivision_code: string | null;
        city_id: string | null;
        zipcode_id: string | null;
        created_at: Date;
        updated_at: Date;
      };
      const rows = async (asnId: string): Promise<Row[]> =>
        (
          await admin.query<Row>(
            `SELECT id, canonical_cidr::text AS cidr, route_active, last_seen_at,
                    country_code, subdivision_code, city_id, zipcode_id,
                    created_at, updated_at
               FROM prefixes WHERE user_asn_id = $1
              ORDER BY canonical_cidr, id`,
            [asnId],
          )
        ).rows;
      const revision = async (asnId: string): Promise<number> =>
        Number(
          (
            await admin.query("SELECT revision FROM user_asns WHERE id = $1", [
              asnId,
            ])
          ).rows[0].revision,
        );
      /** Every column of every row, for "nothing else moved" assertions. */
      const snapshot = async (asnIds: string[]) =>
        JSON.stringify(await Promise.all(asnIds.map(rows)));
      const annotated = async (
        userId: string,
        asnId: string,
        cidr: string,
        at: Date,
      ): Promise<string> =>
        (
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active,
                                   last_seen_at, country_code, subdivision_code)
             VALUES ($1,$2,$3::cidr,true,$4,'US','CA') RETURNING id`,
            [userId, asnId, cidr, at],
          )
        ).rows[0].id as string;

      // The candidate's own history, oldest first: a replacement keeps the
      // superseded row, so "one pending" is a fact about the states, not the count.
      const candidateHistory = async (asnId: string): Promise<CandidateRow[]> =>
        (
          await admin.query<CandidateRow>(
            `SELECT id, state, record_revision, input_digest,
                    affected_prefix_ids, expires_at, finished_at
               FROM prefix_sync_candidates
              WHERE user_asn_id = $1
              ORDER BY created_at, id`,
            [asnId],
          )
        ).rows;
      const candidateCount = async (): Promise<number> =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM prefix_sync_candidates",
            )
          ).rows[0].n,
        );

      /** The candidate a sync answered with, refusing any other shape. */
      const candidateOf = (body: SyncBody): CandidateBody => {
        const sync = body.data?.sync;
        assert.ok(sync && "candidate" in sync, JSON.stringify(body));
        return sync.candidate;
      };
      const candidatePath = (asnId: string, candidateId?: string) =>
        `${origin}/api/manage/asns/${asnId}/prefix-sync/candidates${candidateId ? `/${candidateId}` : ""}`;
      const candidateRequest = (
        asnId: string,
        candidateId: string,
        action: "confirm" | "cancel",
        options: {
          token?: string;
          originAt?: string | null;
          body?: string;
          contentType?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          "content-type": options.contentType ?? "application/json",
        };
        const requestOrigin =
          options.originAt === undefined ? origin : options.originAt;
        if (requestOrigin !== null) headers.origin = requestOrigin;
        if (options.token)
          headers.cookie = `geofeed_pg_session=${options.token}`;
        return new Request(`${candidatePath(asnId, candidateId)}/${action}`, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        });
      };
      const confirmRequest = async (
        asnId: string,
        candidateId: string,
        token: string,
        body: unknown,
      ) => {
        const response = await handlers.confirm(
          candidateRequest(asnId, candidateId, "confirm", {
            token,
            body: JSON.stringify(body),
          }),
          asnId,
          candidateId,
        );
        return {
          status: response.status,
          body: (await response.json()) as {
            code: number | string;
            message?: string;
            data?: { confirmed?: { id: string; deactivated: number } };
          },
        };
      };
      const cancelRequest = async (
        asnId: string,
        candidateId: string,
        token: string,
      ) => {
        const response = await handlers.cancel(
          candidateRequest(asnId, candidateId, "cancel", { token }),
          asnId,
          candidateId,
        );
        return {
          status: response.status,
          body: (await response.json()) as {
            code: number | string;
            message?: string;
            data?: { cancelled?: { id: string } };
          },
        };
      };
      /** The pending candidate as the page loads it. */
      const pending = async (asnId: string, token: string) => {
        const response = await handlers.candidate(
          new Request(candidatePath(asnId), {
            headers: { cookie: `geofeed_pg_session=${token}` },
          }),
          asnId,
        );
        return {
          status: response.status,
          body: (await response.json()) as {
            code: number | string;
            message?: string;
            data?: { candidate: CandidateBody | null };
          },
        };
      };

      await t.test("the domain keeps the legacy 48-hour reading", () => {
        assert.equal(syncWindowMs, 172_800_000);
        assert.equal(upstreamBudgetMs, 30_000);
        const now = new Date("2026-10-26T00:00:00Z");
        assert.equal(isAnnounced(new Date("2026-10-25T00:00:00Z"), now), true);
        // Exactly the window is still announced, an hour past it is not.
        assert.equal(isAnnounced(new Date("2026-10-24T00:00:00Z"), now), true);
        assert.equal(isAnnounced(new Date("2026-10-23T23:00:00Z"), now), false);
        assert.equal(isAnnounced(null, now), false);
        assert.equal(isAnnounced(new Date(Number.NaN), now), false);
        // A few seconds of registry rounding must not drop an announcement.
        assert.equal(isAnnounced(new Date("2026-10-26T00:00:03Z"), now), true);

        // A zone-less timeline is UTC, an explicit one is taken as written, an
        // empty timeline is dropped and the last timeline decides.
        assert.deepEqual(
          parseAnnouncedPrefixes(
            {
              data: {
                prefixes: [
                  {
                    prefix: "192.0.2.0/24",
                    timelines: [{ endtime: "2026-10-25T12:00:00" }],
                  },
                  {
                    prefix: "198.51.100.0/24",
                    timelines: [{ endtime: "2026-10-25T12:00:00Z" }],
                  },
                  { prefix: "203.0.113.0/24", timelines: [] },
                  {
                    prefix: "2001:db8::/48",
                    timelines: [{ starttime: "x" }],
                  },
                ],
              },
            },
            now,
          ),
          [
            {
              cidr: "192.0.2.0/24",
              lastSeenAt: new Date("2026-10-25T12:00:00Z"),
            },
            {
              cidr: "198.51.100.0/24",
              lastSeenAt: new Date("2026-10-25T12:00:00Z"),
            },
            // A timeline without an end is "still announced", so the sync
            // instant is the freshest fact there is.
            { cidr: "2001:db8::/48", lastSeenAt: now },
          ],
        );
        assert.deepEqual(
          parseAnnouncedPrefixes(
            {
              data: {
                prefixes: [
                  {
                    prefix: "192.0.2.0/24",
                    timelines: [
                      { endtime: "2026-01-01T00:00:00" },
                      { endtime: "2026-10-25T23:00:00" },
                    ],
                  },
                ],
              },
            },
            now,
          ),
          [
            {
              cidr: "192.0.2.0/24",
              lastSeenAt: new Date("2026-10-25T23:00:00Z"),
            },
          ],
        );
        for (const body of [
          null,
          {},
          { data: null },
          { data: { prefixes: "nope" } },
          { data: { prefixes: [null] } },
          { data: { prefixes: [{}] } },
          { data: { prefixes: [{ prefix: 42 }] } },
          {
            data: { prefixes: [{ prefix: "192.0.2.0/24", timelines: [null] }] },
          },
          {
            data: {
              prefixes: [
                {
                  prefix: "192.0.2.1/24",
                  timelines: [{ endtime: "2026-10-25T12:00:00" }],
                },
              ],
            },
          },
          // The same illegal network outside the window: dropped-it's-stale is not
          // an excuse to skip the check (Story 4.4).
          {
            data: {
              prefixes: [
                {
                  prefix: "192.0.2.1/24",
                  timelines: [{ endtime: "2026-01-01T00:00:00" }],
                },
              ],
            },
          },
          {
            data: {
              prefixes: [
                {
                  prefix: "192.0.2.0/24",
                  timelines: [{ endtime: "not a time" }],
                },
              ],
            },
          },
        ])
          assert.throws(
            () => parseAnnouncedPrefixes(body, now),
            (error: unknown) =>
              error instanceof PrefixSyncFailure &&
              error.code === "upstream_unavailable",
            JSON.stringify(body),
          );
      });

      await t.test(
        "the plan adds, raises, deactivates and never deletes",
        () => {
          const older = new Date("2026-10-25T00:00:00Z");
          const newer = new Date("2026-10-25T12:00:00Z");
          const plan = planPrefixSync(
            [
              {
                id: "a",
                cidr: "192.0.2.0/24",
                routeActive: true,
                lastSeenAt: older,
                located: true,
              },
              {
                id: "b",
                cidr: "198.51.100.0/24",
                routeActive: true,
                lastSeenAt: newer,
                located: true,
              },
              {
                id: "c",
                cidr: "203.0.113.0/24",
                routeActive: false,
                lastSeenAt: newer,
                located: false,
              },
              // Absent upstream while another network is announced: deactivated.
              {
                id: "d",
                cidr: "10.0.0.0/8",
                routeActive: true,
                lastSeenAt: older,
                located: false,
              },
              // Already inactive and absent: nothing left to write.
              {
                id: "e",
                cidr: "172.16.0.0/12",
                routeActive: false,
                lastSeenAt: older,
                located: true,
              },
            ],
            [
              { cidr: "192.0.2.0/24", lastSeenAt: newer },
              { cidr: "198.51.100.0/24", lastSeenAt: older },
              { cidr: "203.0.113.0/24", lastSeenAt: older },
              // A duplicate sighting collapses to the later instant.
              { cidr: "2001:db8::/48", lastSeenAt: older },
              { cidr: "2001:db8::/48", lastSeenAt: newer },
            ],
          );
          assert.deepEqual(plan.added, [
            { cidr: "2001:db8::/48", lastSeenAt: newer },
          ]);
          assert.deepEqual(
            plan.refreshed.map((row) => row.id),
            ["a", "c"],
          );
          // Only the active row the announced set omits; the inactive one already
          // holds the state the plan would write.
          assert.deepEqual(plan.deactivated, [{ id: "d", cidr: "10.0.0.0/8" }]);
          assert.equal(plan.unchanged, 1);
          // Every kind of write, and none of it is in a feed: what came back and
          // what went away has no location.
          assert.equal(plan.inputMoved, false);
          // Nothing announced is the zero-active guard of Story 4.3: no row moves.
          assert.deepEqual(
            planPrefixSync(
              [
                {
                  id: "a",
                  cidr: "192.0.2.0/24",
                  routeActive: true,
                  lastSeenAt: older,
                  located: true,
                },
              ],
              [],
            ),
            {
              added: [],
              refreshed: [],
              deactivated: [],
              unchanged: 0,
              inputMoved: false,
            },
          );
          assert.deepEqual(planPrefixSync([], []), {
            added: [],
            refreshed: [],
            deactivated: [],
            unchanged: 0,
            inputMoved: false,
          });
        },
      );

      await t.test(
        "the plan moves a feed's input only for a located prefix that goes or comes back",
        () => {
          const older = new Date("2026-10-25T00:00:00Z");
          const newer = new Date("2026-10-25T12:00:00Z");
          for (const { row, announced: sighting, moved } of [
            { row: { located: true, routeActive: true }, moved: true },
            { row: { located: false, routeActive: true }, moved: false },
            // Gone before, and still gone.
            { row: { located: true, routeActive: false }, moved: false },
            {
              row: { located: true, routeActive: false },
              announced: older,
              moved: true,
            },
            {
              row: { located: false, routeActive: false },
              announced: newer,
              moved: false,
            },
            // Announced all along, seen at the same instant and later.
            {
              row: { located: true, routeActive: true },
              announced: older,
              moved: false,
            },
            {
              row: { located: true, routeActive: true },
              announced: newer,
              moved: false,
            },
          ])
            assert.equal(
              planPrefixSync(
                [
                  {
                    id: "a",
                    cidr: "192.0.2.0/24",
                    lastSeenAt: older,
                    ...row,
                  },
                ],
                [
                  // Never seen before, so there is always an announced set.
                  { cidr: "198.51.100.0/24", lastSeenAt: newer },
                  ...(sighting
                    ? [{ cidr: "192.0.2.0/24", lastSeenAt: sighting }]
                    : []),
                ],
              ).inputMoved,
              moved,
              JSON.stringify({ row, sighting }),
            );
        },
      );

      await t.test(
        "a candidate digests its answer, honours its deadline and parses strictly",
        () => {
          assert.equal(candidateTtlMs, 600_000);
          const empty = sha256(Buffer.from(""));
          assert.equal(inputDigest([]), empty);
          // The digest is over the announced networks in a stable order, so the
          // registry's ordering and a duplicate sighting change nothing.
          const seen = new Date("2026-10-25T00:00:00Z");
          const later = new Date("2026-10-25T12:00:00Z");
          const digest = inputDigest([
            { cidr: "192.0.2.0/24", lastSeenAt: seen },
            { cidr: "2001:db8::/48", lastSeenAt: later },
          ]);
          assert.equal(
            digest,
            sha256(Buffer.from("192.0.2.0/24\n2001:db8::/48")),
          );
          assert.equal(
            inputDigest([
              { cidr: "2001:db8::/48", lastSeenAt: seen },
              { cidr: "192.0.2.0/24", lastSeenAt: later },
              { cidr: "192.0.2.0/24", lastSeenAt: seen },
            ]),
            digest,
          );

          const expires = new Date("2026-10-26T00:10:00Z");
          // The deadline is exclusive: the same instant is already expired.
          assert.equal(
            candidateIsFresh(expires, new Date("2026-10-26T00:09:59.999Z")),
            true,
          );
          assert.equal(
            candidateIsFresh(expires, new Date("2026-10-26T00:10:00Z")),
            false,
          );
          assert.equal(
            candidateIsFresh(expires, new Date("2026-10-26T00:10:00.001Z")),
            false,
          );

          assert.deepEqual(
            parseCandidateConfirmation({
              recordRevision: 3,
              inputDigest: empty,
            }),
            { recordRevision: 3, inputDigest: empty },
          );
          for (const body of [
            {},
            { recordRevision: 3 },
            { inputDigest: empty },
            { recordRevision: 0, inputDigest: empty },
            { recordRevision: -1, inputDigest: empty },
            { recordRevision: 1.5, inputDigest: empty },
            { recordRevision: "3", inputDigest: empty },
            { recordRevision: 3, inputDigest: empty.toUpperCase() },
            { recordRevision: 3, inputDigest: `${empty}0` },
            { recordRevision: 3, inputDigest: empty, extra: true },
            [],
            null,
          ])
            invalid(() =>
              parseCandidateConfirmation(body as Record<string, unknown>),
            );
        },
      );

      await t.test(
        "a refresh inserts what the registry announces",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64500);
          const first = hoursAgo(30);
          const second = hoursAgo(2);
          announced.body = registryBody(
            { prefix: "192.0.2.0/24", endtime: first },
            { prefix: "2001:db8::/48", endtime: second },
          );
          const before = await revision(asnId);
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 2,
            refreshed: 0,
            deactivated: 0,
            unchanged: 0,
          });
          assert.deepEqual(
            (await rows(asnId)).map((row) => ({
              cidr: row.cidr,
              route: row.route_active,
              seen: row.last_seen_at?.toISOString() ?? null,
            })),
            [
              { cidr: "192.0.2.0/24", route: true, seen: first },
              { cidr: "2001:db8::/48", route: true, seen: second },
            ],
          );
          // Neither has a location yet, so no feed input moved, and nothing is
          // published.
          assert.equal(await revision(asnId), before);
          assert.equal(
            (await admin.query("SELECT count(*)::int AS n FROM feed_versions"))
              .rows[0].n,
            0,
          );
          assert.equal(
            (await admin.query("SELECT count(*)::int AS n FROM feed_pointers"))
              .rows[0].n,
            0,
          );
          // The registry was asked for this record's own number, once.
          assert.equal(announced.calls.length, 1);
          assert.equal(announced.calls[0].asNumber, 64500);
          assert.ok(
            Math.abs(announced.calls[0].now.getTime() - Date.now()) < 5_000,
          );
        },
      );

      await t.test(
        "a known network keeps its row, id and annotation while last-seen advances",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64501);
          const seen = new Date(hoursAgo(40));
          const id = await annotated(owner, asnId, "192.0.2.0/24", seen);
          const untouched = await annotated(owner, asnId, "10.0.0.0/8", seen);
          const before = (await rows(asnId)).find((row) => row.id === id)!;
          const vanishedBefore = (await rows(asnId)).find(
            (row) => row.id === untouched,
          )!;
          const later = hoursAgo(1);
          announced.body = registryBody(
            { prefix: "192.0.2.0/24", endtime: later },
            // The record's other network is no longer announced, and the set is
            // not empty, so it goes inactive while keeping its annotation.
            { prefix: "10.9.0.0/16", endtime: later },
          );
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 1,
            refreshed: 1,
            deactivated: 1,
            unchanged: 0,
          });
          const after = (await rows(asnId)).find((row) => row.id === id)!;
          assert.equal(after.cidr, before.cidr);
          assert.equal(after.route_active, true);
          assert.equal(after.last_seen_at?.toISOString(), later);
          // Every other column — the annotation above all — is unchanged.
          assert.deepEqual(
            { ...after, last_seen_at: before.last_seen_at },
            before,
          );

          const stillThere = (await rows(asnId)).find(
            (row) => row.id === untouched,
          )!;
          assert.equal(stillThere.route_active, false);
          // A vanished row keeps the last sighting, the id and the annotation:
          // only the state moves, so a later announcement revives this row.
          assert.deepEqual(
            { ...stillThere, route_active: true },
            vanishedBefore,
          );
        },
      );

      await t.test(
        "a vanished prefix revives on the same row when it is announced again",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64514);
          const seen = new Date(hoursAgo(40));
          const id = await annotated(owner, asnId, "192.0.2.0/24", seen);
          await annotated(owner, asnId, "10.0.0.0/8", seen);
          const fresh = hoursAgo(1);
          // Only the other network is announced: the annotated row goes inactive
          // with its location and its last sighting intact.
          announced.body = registryBody({
            prefix: "10.0.0.0/8",
            endtime: fresh,
          });
          const vanished = await refresh(asnId, token);
          assert.equal(vanished.status, 200);
          assert.deepEqual(vanished.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 1,
            unchanged: 0,
          });
          const inactive = (await rows(asnId)).find((row) => row.id === id)!;
          assert.equal(inactive.route_active, false);
          assert.equal(inactive.country_code, "US");
          assert.equal(inactive.subdivision_code, "CA");
          assert.equal(
            inactive.last_seen_at?.toISOString(),
            seen.toISOString(),
          );

          // The network is back: the same row is raised instead of a second one
          // being inserted, and the annotation was never lost.
          announced.body = registryBody(
            { prefix: "192.0.2.0/24", endtime: fresh },
            { prefix: "10.0.0.0/8", endtime: fresh },
          );
          const back = await refresh(asnId, token);
          assert.equal(back.status, 200);
          assert.deepEqual(back.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 0,
            unchanged: 1,
          });
          const revived = (await rows(asnId)).find((row) => row.id === id)!;
          assert.equal(revived.route_active, true);
          assert.equal(revived.last_seen_at?.toISOString(), fresh);
          assert.equal(revived.country_code, "US");
          assert.equal(revived.subdivision_code, "CA");
          assert.equal((await rows(asnId)).length, 2);
        },
      );

      await t.test(
        "a published feed omits a deactivated row and keeps its annotation",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId, publicId } = await record(owner, 64515);
          const seen = new Date(hoursAgo(40));
          const gone = await annotated(owner, asnId, "198.51.100.0/24", seen);
          await annotated(owner, asnId, "192.0.2.0/24", seen);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(1),
          });
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 1,
            unchanged: 0,
          });
          const vanished = (await rows(asnId)).find((row) => row.id === gone)!;
          assert.equal(vanished.route_active, false);
          assert.equal(vanished.country_code, "US");

          // A real generation reads the same SQL the worker uses, so the inactive
          // network cannot appear in the published CSV while its annotation stays.
          const { job } = await jobs.enqueue(token, asnId, randomUUID());
          assert.ok(job.id);
          const outcome = await runOneFeedJob({
            queue,
            source: feedSource,
            generator,
            lookup,
            files,
          });
          assert.equal(outcome.state, "succeeded");
          const served = await published.read(publicId);
          assert.equal(served.status, 200);
          assert.equal(await served.text(), "192.0.2.0/24,US,US-CA,,\r\n");
          const stillAnnotated = (await rows(asnId)).find(
            (row) => row.id === gone,
          )!;
          assert.equal(stillAnnotated.country_code, "US");
          assert.equal(stillAnnotated.subdivision_code, "CA");
        },
      );

      await t.test(
        "a publish that already read its rows ends stale after a deactivation",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId, publicId } = await record(owner, 64518);
          const seen = new Date(hoursAgo(40));
          await annotated(owner, asnId, "192.0.2.0/24", seen);
          await annotated(owner, asnId, "198.51.100.0/24", seen);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(1),
          });
          await jobs.enqueue(token, asnId, randomUUID());
          // The job reads the record once, without a lock, and only then asks the
          // registry: the sync that flips one row comes in between. Storing the
          // promise before awaiting ensures concurrent prefetch lookups trigger
          // exactly one refresh instead of racing two against the single-flight lock.
          let refreshing:
            | Promise<Awaited<ReturnType<typeof refresh>>>
            | undefined;
          const outcome = await runOneFeedJob({
            queue,
            source: feedSource,
            generator,
            lookup: {
              async overview() {
                refreshing ??= refresh(asnId, token);
                await refreshing;
                return lookup.overview();
              },
            },
            files,
          });
          const refreshed = await refreshing;
          assert.equal(announced.calls.length, 1);
          assert.equal(refreshed?.status, 200);
          assert.deepEqual(refreshed?.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 1,
            unchanged: 0,
          });
          assert.equal(
            (await rows(asnId)).find((row) => row.cidr === "198.51.100.0/24")!
              .route_active,
            false,
          );
          // Its file still has the prefix that went away, so it is never public.
          assert.deepEqual(outcome, { state: "failed", failureCode: "stale" });
          assert.equal((await published.read(publicId)).status, 404);
        },
      );

      await t.test(
        "a state-only flip still advances the revision exactly once",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64519);
          const fresh = hoursAgo(1);
          // The announced network is already recorded exactly as announced, so it
          // plans as unchanged; only the other active row has to flip.
          const kept = await annotated(
            owner,
            asnId,
            "192.0.2.0/24",
            new Date(fresh),
          );
          const gone = await annotated(
            owner,
            asnId,
            "198.51.100.0/24",
            new Date(hoursAgo(40)),
          );
          const keptBefore = (await rows(asnId)).find(
            (row) => row.id === kept,
          )!;
          const goneBefore = (await rows(asnId)).find(
            (row) => row.id === gone,
          )!;
          const startingRevision = await revision(asnId);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: fresh,
          });
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 0,
            refreshed: 0,
            deactivated: 1,
            unchanged: 1,
          });
          // The deactivation alone moved the record's input version, so an
          // in-flight generation cannot publish as if the route state had not
          // changed (AD-7).
          assert.equal(await revision(asnId), startingRevision + 1);
          const after = await rows(asnId);
          const keptAfter = after.find((row) => row.id === kept)!;
          const goneAfter = after.find((row) => row.id === gone)!;
          // The unchanged row is byte-identical; the flipped row differs only in
          // its state.
          assert.deepEqual(keptAfter, keptBefore);
          assert.deepEqual({ ...goneAfter, route_active: true }, goneBefore);
        },
      );

      await t.test(
        "the owner list carries both states with route active and last seen",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64516);
          const seen = new Date(hoursAgo(40));
          const inactive = await annotated(
            owner,
            asnId,
            "198.51.100.0/24",
            seen,
          );
          const active = await annotated(owner, asnId, "192.0.2.0/24", seen);
          const fresh = hoursAgo(1);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: fresh,
          });
          assert.equal((await refresh(asnId, token)).status, 200);

          const list = prefixHandlers(() => ({
            prefixes: new PostgresPrefixes(store),
            origin,
          }));
          const response = await list.list(
            new Request(
              `${origin}/api/manage/asns/${asnId}/prefixes?limit=50`,
              { headers: { cookie: `geofeed_pg_session=${token}` } },
            ),
            asnId,
          );
          assert.equal(response.status, 200);
          noStore(response);
          const body = (await response.json()) as {
            code: number;
            data: {
              prefixes: Array<{
                id: string;
                cidr: string;
                routeActive: boolean;
                lastSeenAt: string | null;
                countryCode: string | null;
              }>;
            };
          };
          assert.equal(body.code, 0);
          assert.deepEqual(
            body.data.prefixes.map((row) => ({
              id: row.id,
              cidr: row.cidr,
              routeActive: row.routeActive,
              lastSeenAt: row.lastSeenAt,
              countryCode: row.countryCode,
            })),
            [
              // Network order, and both states listed: an inactive row is refused
              // by the next publication, not hidden from its owner.
              {
                id: active,
                cidr: "192.0.2.0/24",
                routeActive: true,
                lastSeenAt: fresh,
                countryCode: "US",
              },
              {
                id: inactive,
                cidr: "198.51.100.0/24",
                routeActive: false,
                lastSeenAt: seen.toISOString(),
                countryCode: "US",
              },
            ],
          );
        },
      );

      await t.test(
        "another owner's active row is never deactivated",
        async () => {
          resetRegistry();
          const first = await user();
          const second = await user();
          const firstToken = await full(first);
          const { id: mine } = await record(first, 64517);
          const { id: theirs } = await record(second, 64517);
          const seen = new Date(hoursAgo(40));
          const mineRow = await annotated(first, mine, "203.0.113.0/24", seen);
          const theirRow = await annotated(
            second,
            theirs,
            "203.0.113.0/24",
            seen,
          );
          const theirsBefore = await snapshot([theirs]);
          const startingRevision = await revision(theirs);
          // The caller's announced set says nothing about 203.0.113.0/24, so the
          // caller's own row goes inactive while the other account's stays.
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(1),
          });
          const response = await refresh(mine, firstToken);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 1,
            refreshed: 0,
            deactivated: 1,
            unchanged: 0,
          });
          assert.equal(
            (await rows(mine)).find((row) => row.id === mineRow)!.route_active,
            false,
          );
          assert.equal(await snapshot([theirs]), theirsBefore);
          assert.equal(await revision(theirs), startingRevision);
          assert.equal(
            (await rows(theirs)).find((row) => row.id === theirRow)!
              .route_active,
            true,
          );
          assert.equal((await rows(theirs)).length, 1);
          assert.equal((await rows(mine)).length, 2);
        },
      );

      await t.test(
        "an equivalent IPv6 writing refreshes its row instead of adding one",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64502);
          const id = await annotated(
            owner,
            asnId,
            "2001:db8::/48",
            new Date(hoursAgo(40)),
          );
          announced.body = registryBody({
            prefix: "2001:DB8:0000::/48",
            endtime: hoursAgo(1),
          });
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 0,
            unchanged: 0,
          });
          const listed = await rows(asnId);
          assert.equal(listed.length, 1);
          assert.equal(listed[0].id, id);
          assert.equal(listed[0].cidr, "2001:db8::/48");
        },
      );

      await t.test(
        "an empty or stale announcement changes no row and leaves a candidate",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64503);
          const first = await annotated(
            owner,
            asnId,
            "192.0.2.0/24",
            new Date(hoursAgo(40)),
          );
          // An already inactive row is not part of the snapshot: confirming this
          // candidate must not reach it.
          const inactive = await annotated(
            owner,
            asnId,
            "198.51.100.0/24",
            new Date(hoursAgo(40)),
          );
          await admin.query(
            "UPDATE prefixes SET route_active = false WHERE id = $1",
            [inactive],
          );
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            // Outside the window, so it does not count as announced.
            endtime: hoursAgo(60),
          });
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          const stale = candidateOf(response.body);
          assert.equal(
            response.body.message,
            "Nothing announced. Confirm to deactivate.",
          );
          assert.equal(stale.affected, 1);
          assert.equal(stale.recordRevision, startingRevision);
          assert.equal(stale.inputDigest, sha256(Buffer.from("")));
          // Ten minutes, measured by the database, and no row or revision moved.
          const lifetime = new Date(stale.expiresAt).getTime() - Date.now();
          assert.ok(lifetime > 9 * 60_000, `expiry ${stale.expiresAt}`);
          assert.ok(
            lifetime <= candidateTtlMs + 5_000,
            `expiry ${stale.expiresAt}`,
          );
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
          // The snapshot is the currently active rows and nothing else.
          const [recorded] = await candidateHistory(asnId);
          assert.equal(recorded.state, "pending");
          assert.equal(recorded.record_revision, startingRevision);
          assert.equal(recorded.input_digest, stale.inputDigest);
          assert.deepEqual(recorded.affected_prefix_ids, [first]);
          assert.equal(recorded.finished_at, null);

          // Nothing at all is the same answer, and it replaces the pending
          // candidate instead of stacking a second one.
          announced.body = { data: { prefixes: [] } };
          const empty = await refresh(asnId, token);
          assert.equal(empty.status, 200);
          const replaced = candidateOf(empty.body);
          assert.notEqual(replaced.id, stale.id);
          assert.equal(replaced.affected, 1);
          const history = await candidateHistory(asnId);
          assert.deepEqual(
            history.map((row) => row.state),
            ["cancelled", "pending"],
          );
          assert.ok(history[0].finished_at instanceof Date);
          assert.equal(
            history.filter((row) => row.state === "pending").length,
            1,
          );
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
        },
      );

      await t.test(
        "confirming a candidate flips exactly its snapshot and keeps annotations",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64600);
          const seen = new Date(hoursAgo(40));
          const first = await annotated(owner, asnId, "192.0.2.0/24", seen);
          const second = await annotated(owner, asnId, "198.51.100.0/24", seen);
          const before = await Promise.all(
            [first, second].map(async (id) =>
              (await rows(asnId)).find((row) => row.id === id)!,
            ),
          );
          // One sync records the candidate; a second would replace it, so only the
          // syntax of this one matters here.
          const candidate = candidateOf((await refresh(asnId, token)).body);
          assert.equal(candidate.affected, 2);
          assert.equal(await revision(asnId), candidate.recordRevision);

          const confirmed = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(confirmed.status, 200);
          assert.deepEqual(confirmed.body.data?.confirmed, {
            id: candidate.id,
            deactivated: 2,
          });

          // Only `route_active` moved: every annotation, instant and id is intact.
          const after = await Promise.all(
            [first, second].map(async (id) =>
              (await rows(asnId)).find((row) => row.id === id)!,
            ),
          );
          for (const [index, row] of after.entries()) {
            assert.equal(row.route_active, false);
            assert.equal(row.country_code, "US");
            assert.equal(row.subdivision_code, "CA");
            assert.deepEqual({ ...row, route_active: true }, before[index]);
          }
          assert.equal(await revision(asnId), candidate.recordRevision + 1);
          const decided = (await candidateHistory(asnId))[0];
          assert.equal(decided.state, "confirmed");
          assert.ok(decided.finished_at instanceof Date);

          // The candidate is gone from the page and cannot be applied twice.
          const loaded = await pending(asnId, token);
          assert.equal(loaded.status, 200);
          assert.equal(loaded.body.data?.candidate, null);
          const again = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(again.status, 404);
          assert.equal(again.body.code, "not_found");
        },
      );

      await t.test(
        "a candidate over an empty record confirms without a revision bump",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64610);
          const startingRevision = await revision(asnId);
          const candidate = candidateOf((await refresh(asnId, token)).body);
          assert.equal(candidate.affected, 0);
          assert.deepEqual(
            (await candidateHistory(asnId))[0].affected_prefix_ids,
            [],
          );
          const confirmed = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(confirmed.status, 200);
          assert.deepEqual(confirmed.body.data?.confirmed, {
            id: candidate.id,
            deactivated: 0,
          });
          // Nothing moved, so nothing was versioned either: a generation running
          // now must not be cancelled by a confirmation that changed no row.
          assert.equal(await revision(asnId), startingRevision);
          assert.equal((await candidateHistory(asnId))[0].state, "confirmed");
          assert.equal((await rows(asnId)).length, 0);
        },
      );

      await t.test(
        "an expired candidate is refused and changes nothing",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64601);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          // The database wrote the deadline, so only it can be aged: the store
          // compares `expires_at` with `clock_timestamp()`, never the process clock.
          await admin.query(
            "UPDATE prefix_sync_candidates SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
            [candidate.id],
          );
          const refused = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(refused.status, 409);
          assert.equal(refused.body.code, "candidate_expired");
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
          assert.equal((await candidateHistory(asnId))[0].state, "pending");
          // The page still shows it (so it can be cancelled) and says it expired.
          const loaded = await pending(asnId, token);
          assert.equal(loaded.body.data?.candidate?.id, candidate.id);
        },
      );

      await t.test("a record that moved refuses the confirmation", async () => {
        resetRegistry();
        const owner = await user();
        const token = await full(owner);
        const { id: asnId } = await record(owner, 64602);
        await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
        const candidate = candidateOf((await refresh(asnId, token)).body);
        const before = await snapshot([asnId]);

        // The record moves on: its revision goes with this prefix, and the
        // candidate's snapshot is of the one before.
        await addPrefix(owner, asnId, "203.0.113.0/24");
        const movedRevision = await revision(asnId);
        assert.equal(movedRevision, candidate.recordRevision + 1);
        const moved = await snapshot([asnId]);
        assert.notEqual(moved, before);

        const refused = await confirmRequest(asnId, candidate.id, token, {
          recordRevision: candidate.recordRevision,
          inputDigest: candidate.inputDigest,
        });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.code, "stale_candidate");
        // Nothing changed — not even the row the owner has just added.
        assert.equal(await snapshot([asnId]), moved);
        assert.equal(await revision(asnId), movedRevision);
        assert.equal((await candidateHistory(asnId))[0].state, "pending");
        // Echoing the *current* revision is not enough: the stored revision is
        // still the older one, so the snapshot itself is out of date.
        const forged = await confirmRequest(asnId, candidate.id, token, {
          recordRevision: movedRevision,
          inputDigest: candidate.inputDigest,
        });
        assert.equal(forged.status, 409);
        assert.equal(forged.body.code, "stale_candidate");
        assert.equal(await snapshot([asnId]), moved);
      });

      await t.test("a digest that does not match is refused", async () => {
        resetRegistry();
        const owner = await user();
        const token = await full(owner);
        const { id: asnId } = await record(owner, 64603);
        await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
        const candidate = candidateOf((await refresh(asnId, token)).body);
        const before = await snapshot([asnId]);
        const startingRevision = await revision(asnId);
        const refused = await confirmRequest(asnId, candidate.id, token, {
          recordRevision: candidate.recordRevision,
          inputDigest: "0".repeat(64),
        });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.code, "stale_candidate");
        assert.equal(await snapshot([asnId]), before);
        assert.equal(await revision(asnId), startingRevision);
        assert.equal((await candidateHistory(asnId))[0].state, "pending");
      });

      await t.test("cancelling leaves every row untouched", async () => {
        resetRegistry();
        const owner = await user();
        const token = await full(owner);
        const { id: asnId } = await record(owner, 64604);
        await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
        const candidate = candidateOf((await refresh(asnId, token)).body);
        const before = await snapshot([asnId]);
        const startingRevision = await revision(asnId);

        const cancelled = await cancelRequest(asnId, candidate.id, token);
        assert.equal(cancelled.status, 200);
        assert.deepEqual(cancelled.body.data?.cancelled, {
          id: candidate.id,
        });
        assert.equal(await snapshot([asnId]), before);
        assert.equal(await revision(asnId), startingRevision);
        const decided = (await candidateHistory(asnId))[0];
        assert.equal(decided.state, "cancelled");
        assert.ok(decided.finished_at instanceof Date);

        // Gone from the page, refused as a confirmation, and not cancellable twice.
        assert.equal((await pending(asnId, token)).body.data?.candidate, null);
        const confirm = await confirmRequest(asnId, candidate.id, token, {
          recordRevision: candidate.recordRevision,
          inputDigest: candidate.inputDigest,
        });
        assert.equal(confirm.status, 404);
        assert.equal(confirm.body.code, "not_found");
        assert.equal(
          (await cancelRequest(asnId, candidate.id, token)).status,
          404,
        );
        assert.equal(await snapshot([asnId]), before);
      });

      await t.test(
        "a non-empty refresh cancels a pending candidate",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64605);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(1),
          });
          const refreshed = await refresh(asnId, token);
          assert.equal(refreshed.status, 200);
          assert.deepEqual(refreshed.body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 0,
            unchanged: 0,
          });
          const decided = (await candidateHistory(asnId))[0];
          assert.equal(decided.id, candidate.id);
          assert.equal(decided.state, "cancelled");
          assert.equal(
            (await pending(asnId, token)).body.data?.candidate,
            null,
          );
          // The candidate it replaced is dead: confirming it is a 404, not a wipe.
          assert.equal(
            (
              await confirmRequest(asnId, candidate.id, token, {
                recordRevision: candidate.recordRevision,
                inputDigest: candidate.inputDigest,
              })
            ).status,
            404,
          );
        },
      );

      await t.test(
        "a confirmed wipe leaves the published pointer and bytes alone",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId, publicId } = await record(owner, 64606);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const bytes = Buffer.from("192.0.2.0/24,US,US-CA,,\r\n");
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          await admin.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,1,'successful',$3,$4,$5)`,
            [versionId, asnId, sha256(bytes), bytes.byteLength, 1],
          );
          await admin.query(
            "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
            [asnId, versionId],
          );
          const pointerBefore = (
            await admin.query(
              "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
              [asnId],
            )
          ).rows[0];
          const servedBefore = Buffer.from(
            await (await published.read(publicId)).arrayBuffer(),
          );

          const candidate = candidateOf((await refresh(asnId, token)).body);
          const confirmed = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(confirmed.status, 200);

          // The wipe is a database change only: the public link still serves the
          // version that was published before it, byte for byte.
          const served = await published.read(publicId);
          assert.equal(served.status, 200);
          assert.deepEqual(
            Buffer.from(await served.arrayBuffer()),
            servedBefore,
          );
          assert.deepEqual(
            (
              await admin.query(
                "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
                [asnId],
              )
            ).rows[0],
            pointerBefore,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id = $1",
                [asnId],
              )
            ).rows[0].n,
            1,
          );
        },
      );

      await t.test(
        "a stranger sees 404 for the record and for its candidate",
        async () => {
          resetRegistry();
          const owner = await user();
          const stranger = await user();
          const token = await full(owner);
          const strangerToken = await full(stranger);
          const { id: asnId } = await record(owner, 64607);
          const { id: otherAsn } = await record(owner, 64608);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          await annotated(
            owner,
            otherAsn,
            "198.51.100.0/24",
            new Date(hoursAgo(40)),
          );
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const otherCandidate = candidateOf(
            (await refresh(otherAsn, token)).body,
          );
          const before = await snapshot([asnId, otherAsn]);
          const revisions = [await revision(asnId), await revision(otherAsn)];

          // The other account, an unknown record and a candidate that belongs to
          // another record all answer with one indistinguishable body.
          const foreign = await confirmRequest(
            asnId,
            candidate.id,
            strangerToken,
            {
              recordRevision: candidate.recordRevision,
              inputDigest: candidate.inputDigest,
            },
          );
          assert.equal(foreign.status, 404);
          const body = JSON.stringify(foreign.body);
          assert.equal(
            body,
            JSON.stringify({
              code: "not_found",
              message: "This ASN is not available for your account.",
            }),
          );
          const missing = await confirmRequest(asnId, randomUUID(), token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(missing.status, 404);
          assert.equal(JSON.stringify(missing.body), body);
          const crossed = await confirmRequest(
            asnId,
            otherCandidate.id,
            token,
            {
              recordRevision: otherCandidate.recordRevision,
              inputDigest: otherCandidate.inputDigest,
            },
          );
          assert.equal(crossed.status, 404);
          assert.equal(JSON.stringify(crossed.body), body);
          assert.equal(
            (await cancelRequest(asnId, candidate.id, strangerToken)).status,
            404,
          );
          assert.equal((await pending(asnId, strangerToken)).status, 404);
          assert.equal((await pending(randomUUID(), token)).status, 404);

          // Neither record, its rows nor its candidate moved.
          assert.equal(await snapshot([asnId, otherAsn]), before);
          assert.deepEqual(
            [await revision(asnId), await revision(otherAsn)],
            revisions,
          );
          assert.deepEqual(
            (await candidateHistory(asnId)).map((row) => row.state),
            ["pending"],
          );
          assert.deepEqual(
            (await candidateHistory(otherAsn)).map((row) => row.state),
            ["pending"],
          );
        },
      );

      await t.test(
        "a moderated record shows no candidate to confirm",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64611);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          // The read applies the same authority the confirmation re-checks: a
          // blocked record must not show a banner whose buttons could only 404.
          await admin.query(
            "UPDATE user_asns SET moderation_block = true WHERE id = $1",
            [asnId],
          );
          const listed = await pending(asnId, token);
          assert.equal(listed.status, 404);
          assert.equal(listed.body.code, "not_found");
          const refused = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(refused.status, 404);
          assert.equal(refused.body.code, "not_found");
          assert.equal((await candidateHistory(asnId))[0].state, "pending");
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
        },
      );

      await t.test(
        "the candidate endpoints keep the origin, session and body order",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64609);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const body = {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          };

          for (const action of ["confirm", "cancel"] as const) {
            // Origin precedes the cookie, the cookie precedes the body.
            const noOrigin = await handlers[action](
              candidateRequest(asnId, candidate.id, action, {
                token,
                originAt: null,
              }),
              asnId,
              candidate.id,
            );
            assert.equal(noOrigin.status, 403, action);
            noStore(noOrigin);
            assert.equal((await noOrigin.json()).code, "origin_not_allowed");
            const anonymous = await handlers[action](
              candidateRequest(asnId, candidate.id, action, {
                originAt: null,
                body: "not json",
              }),
              asnId,
              candidate.id,
            );
            assert.equal(anonymous.status, 403, action);
            const noCookie = await handlers[action](
              candidateRequest(asnId, candidate.id, action, {
                body: "not json",
              }),
              asnId,
              candidate.id,
            );
            assert.equal(noCookie.status, 401, action);
          }

          for (const malformed of [
            "{",
            "null",
            "[]",
            '{"recordRevision":1}',
            '{"recordRevision":1,"inputDigest":"x"}',
            `{"recordRevision":1,"inputDigest":"${candidate.inputDigest}","extra":1}`,
          ]) {
            const response = await handlers.confirm(
              candidateRequest(asnId, candidate.id, "confirm", {
                token,
                body: malformed,
              }),
              asnId,
              candidate.id,
            );
            assert.equal(response.status, 400, malformed);
            noStore(response);
          }
          // Cancelling takes the same empty body as a refresh.
          for (const malformed of ['{"candidateId":"x"}', "[]", "null"]) {
            const response = await handlers.cancel(
              candidateRequest(asnId, candidate.id, "cancel", {
                token,
                body: malformed,
              }),
              asnId,
              candidate.id,
            );
            assert.equal(response.status, 400, malformed);
          }
          // A malformed candidate id is a 400 before any state is read.
          for (const bad of ["not-a-uuid", candidate.id.toUpperCase()]) {
            const response = await handlers.confirm(
              candidateRequest(asnId, bad, "confirm", {
                token,
                body: JSON.stringify(body),
              }),
              asnId,
              bad,
            );
            assert.equal(response.status, 400);
          }
          // The accepted shape still works and leaves one decision.
          const accepted = await handlers.confirm(
            candidateRequest(asnId, candidate.id, "confirm", {
              token,
              body: JSON.stringify(body),
            }),
            asnId,
            candidate.id,
          );
          assert.equal(accepted.status, 200);
          noStore(accepted);
        },
      );

      await t.test(
        "a refresh with only the same or newer sightings does not cancel a generation",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64504);
          const seen = new Date(hoursAgo(3));
          await annotated(owner, asnId, "192.0.2.0/24", seen);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: seen.toISOString(),
          });
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 0,
            refreshed: 0,
            deactivated: 0,
            unchanged: 1,
          });
          assert.equal(await revision(asnId), startingRevision);
          assert.equal(await snapshot([asnId]), before);

          // Seen more recently, the prefix prints the same line as before.
          const later = hoursAgo(1);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: later,
          });
          assert.deepEqual((await refresh(asnId, token)).body.data?.sync, {
            added: 0,
            refreshed: 1,
            deactivated: 0,
            unchanged: 0,
          });
          assert.equal(
            (await rows(asnId))[0].last_seen_at?.toISOString(),
            later,
          );
          assert.equal(await revision(asnId), startingRevision);
        },
      );

      await t.test(
        "two accounts with the same ASN number refresh independently",
        async () => {
          resetRegistry();
          const first = await user();
          const second = await user();
          const firstToken = await full(first);
          const secondToken = await full(second);
          const { id: mine } = await record(first, 64500);
          const { id: theirs } = await record(second, 64500);
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at)
             VALUES ($1,$2,'198.51.100.0/24',true,$3)`,
            [second, theirs, new Date(hoursAgo(1))],
          );
          const theirsBefore = await snapshot([theirs]);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(3),
          });
          const response = await refresh(mine, firstToken);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 1,
            refreshed: 0,
            deactivated: 0,
            unchanged: 0,
          });
          // The other account's record for the same number is untouched.
          assert.equal(await snapshot([theirs]), theirsBefore);
          assert.equal((await rows(mine)).length, 1);
          assert.equal((await rows(theirs)).length, 1);
          // A refresh of the other record reads that record's own number.
          await refresh(theirs, secondToken);
          assert.equal(announced.calls.at(-1)?.asNumber, 64500);
          assert.equal((await rows(theirs)).length, 2);
          assert.equal((await rows(mine)).length, 1);
        },
      );

      await t.test(
        "a published record keeps its pointer, versions and served bytes",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId, publicId } = await record(owner, 64505);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const bytes = Buffer.from(
            "192.0.2.0/24,US,US-CA,,\r\n198.51.100.0/24,US,US-CA,,\r\n",
          );
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          await admin.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,1,'successful',$3,$4,$5)`,
            [versionId, asnId, sha256(bytes), bytes.byteLength, 2],
          );
          await admin.query(
            "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
            [asnId, versionId],
          );
          const served = async () => {
            const response = await published.read(publicId);
            assert.equal(response.status, 200);
            return Buffer.from(await response.arrayBuffer());
          };
          const before = await served();
          const pointerBefore = (
            await admin.query(
              "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
              [asnId],
            )
          ).rows[0];
          announced.body = registryBody(
            { prefix: "192.0.2.0/24", endtime: hoursAgo(1) },
            { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
          );
          const response = await refresh(asnId, token);
          assert.equal(response.status, 200);
          assert.deepEqual(response.body.data?.sync, {
            added: 1,
            refreshed: 1,
            deactivated: 0,
            unchanged: 0,
          });
          assert.deepEqual(await served(), before);
          assert.deepEqual(
            (
              await admin.query(
                "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
                [asnId],
              )
            ).rows[0],
            pointerBefore,
          );
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id = $1",
                [asnId],
              )
            ).rows[0].n,
            1,
          );
        },
      );

      await t.test(
        "a second refresh of the same record answers 409 while the first runs",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64506);
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          let entered!: () => void;
          const started = new Promise<void>((resolve) => {
            entered = resolve;
          });
          announced.entered = entered;
          announced.gate = () => gate;
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(2),
          });
          const first = refresh(asnId, token);
          await started;
          const second = await handlers.create(
            request(asnId, { token }),
            asnId,
          );
          assert.equal(second.status, 409);
          noStore(second);
          assert.equal((await second.json()).code, "sync_in_progress");
          // A foreign caller gets the plain ownership miss even while the owner's
          // refresh is in flight: ownership precedes the single-flight lock, so it
          // can neither see the refusal nor delay the owner.
          const strangerToken = await full(await user());
          const foreign = await handlers.create(
            request(asnId, { token: strangerToken }),
            asnId,
          );
          assert.equal(foreign.status, 404);
          assert.equal((await foreign.json()).code, "not_found");
          release();
          const committed = await first;
          assert.equal(committed.status, 200);
          assert.deepEqual(committed.body.data?.sync, {
            added: 1,
            refreshed: 0,
            deactivated: 0,
            unchanged: 0,
          });
          assert.equal((await rows(asnId)).length, 1);
        },
      );

      await t.test(
        "two different accounts refresh at the same time without blocking",
        async () => {
          resetRegistry();
          const first = await user();
          const second = await user();
          const firstToken = await full(first);
          const secondToken = await full(second);
          const { id: mine } = await record(first, 64507);
          const { id: theirs } = await record(second, 64508);
          // Both refreshes must be inside the registry call at the same moment:
          // a record- or account-wide lock would hold one outside this barrier.
          const waiting: Array<() => void> = [];
          announced.gate = () =>
            new Promise<void>((resolve) => {
              waiting.push(resolve);
              if (waiting.length >= 2)
                for (const done of waiting.splice(0)) done();
            });
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(2),
          });
          const settled = Promise.all([
            refresh(mine, firstToken),
            refresh(theirs, secondToken),
          ]);
          const [one, two] = await Promise.race([
            settled,
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error("the two refreshes blocked each other")),
                10_000,
              ).unref(),
            ),
          ]);
          assert.equal(one.status, 200);
          assert.equal(two.status, 200);
          assert.equal((await rows(mine)).length, 1);
          assert.equal((await rows(theirs)).length, 1);
        },
      );

      // As the runtime composes it: the single-flight connections come from a
      // pool of their own instead of the one every page reads through.
      const withLockPool = async (
        max: number,
        run: (routes: ReturnType<typeof prefixSyncHandlers>) => Promise<void>,
      ) => {
        const locks = createPostgresPool(
          readPostgresConfig(process.env, "test", { searchPath: name }),
          { max },
        );
        try {
          const locked = new PostgresPrefixSync(store, announced, pool!, locks);
          await run(
            prefixSyncHandlers(() => ({ sync: locked, origin, limiter })),
          );
        } finally {
          await locks.end();
        }
      };
      /** Refreshes held inside the registry call until `release`. */
      const holdRegistry = (count: number) => {
        resetRegistry();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        announced.gate = () => gate;
        announced.body = registryBody({
          prefix: "192.0.2.0/24",
          endtime: hoursAgo(2),
        });
        const entered = new Promise<void>((resolve) => {
          announced.entered = () => {
            if (announced.calls.length >= count) resolve();
          };
        });
        return { release, entered };
      };
      const readCandidate = (
        routes: ReturnType<typeof prefixSyncHandlers>,
        asnId: string,
        token: string,
      ) =>
        routes.candidate(
          new Request(`${syncPath(asnId)}/candidates`, {
            headers: { cookie: `geofeed_pg_session=${token}` },
          }),
          asnId,
        );
      const within = <T>(ms: number, what: string, work: Promise<T>) => {
        let timer: NodeJS.Timeout;
        return Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(what)), ms);
          }),
        ]).finally(() => clearTimeout(timer));
      };

      await t.test(
        "five syncs at once all succeed and leave the app pool to the pages",
        async () => {
          await withLockPool(8, async (routes) => {
            const { release, entered } = holdRegistry(5);
            const owners: Array<{ token: string; asnId: string }> = [];
            for (let i = 0; i < 5; i++) {
              const owner = await user();
              owners.push({
                token: await full(owner),
                asnId: (await record(owner, 64640 + i)).id,
              });
            }
            const syncs = owners.map(({ token, asnId }) =>
              routes.create(request(asnId, { token }), asnId),
            );
            try {
              await within(10_000, "the syncs blocked each other", entered);
              // Every sync is waiting on the registry now and none of them holds
              // a connection of the app's pool.
              assert.equal(pool!.totalCount - pool!.idleCount, 0);
              const pages = await within(
                4_000,
                "a page waited for a sync",
                Promise.all(
                  owners.map(({ token, asnId }) =>
                    readCandidate(routes, asnId, token),
                  ),
                ),
              );
              for (const page of pages) assert.equal(page.status, 200);
            } finally {
              release();
            }
            for (const response of await Promise.all(syncs))
              assert.equal(response.status, 200);
            for (const { asnId } of owners)
              assert.equal((await rows(asnId)).length, 1);
          });
        },
      );

      await t.test(
        "a full lock pool refuses the extra sync alone, with nothing written",
        async () => {
          await withLockPool(1, async (routes) => {
            const { release, entered } = holdRegistry(1);
            const first = await user();
            const second = await user();
            const firstToken = await full(first);
            const secondToken = await full(second);
            const { id: held } = await record(first, 64645);
            const { id: extra } = await record(second, 64646);
            const before = await snapshot([extra]);
            const startingRevision = await revision(extra);
            const running = routes.create(
              request(held, { token: firstToken }),
              held,
            );
            try {
              await within(10_000, "the first sync never started", entered);
              const started = Date.now();
              const refused = routes.create(
                request(extra, { token: secondToken }),
                extra,
              );
              // Other routes keep answering while it waits for a connection.
              const page = await within(
                4_000,
                "a page waited for the lock pool",
                readCandidate(routes, extra, secondToken),
              );
              assert.equal(page.status, 200);
              const response = await refused;
              assert.equal(response.status, 503);
              noStore(response);
              assert.equal((await response.json()).code, "unavailable");
              const waited = Date.now() - started;
              assert.ok(waited >= 4_500 && waited < 9_000, `${waited} ms`);
            } finally {
              release();
            }
            assert.equal((await running).status, 200);
            // Only the first sync reached the registry.
            assert.equal(announced.calls.length, 1);
            assert.equal(await snapshot([extra]), before);
            assert.equal(await revision(extra), startingRevision);
            assert.equal((await candidateHistory(extra)).length, 0);
            // The connection is back: the refused sync works when tried again.
            const retried = await routes.create(
              request(extra, { token: secondToken }),
              extra,
            );
            assert.equal(retried.status, 200);
            assert.equal((await rows(extra)).length, 1);
          });
        },
      );

      await t.test(
        "a refresh waits for a dictionary apply to commit, then refreshes",
        async () => {
          // An apply holds the dictionary lock exclusive: the refresh's write
          // queues on it, after the registry answered, and lands once it is gone.
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64630);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(2),
          });
          const refreshed = await waitsForApply(admin, () =>
            refresh(asnId, token),
          );
          assert.equal(refreshed.status, 200);
          assert.deepEqual(refreshed.body.data?.sync, {
            added: 1,
            refreshed: 0,
            deactivated: 0,
            unchanged: 0,
          });
          assert.equal((await rows(asnId)).length, 1);
        },
      );

      await t.test(
        "a confirmation waits for a dictionary apply to commit, then confirms",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64631);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          assert.equal(candidate.affected, 1);
          const confirmed = await waitsForApply(admin, () =>
            confirmRequest(asnId, candidate.id, token, {
              recordRevision: candidate.recordRevision,
              inputDigest: candidate.inputDigest,
            }),
          );
          assert.equal(confirmed.status, 200);
          assert.deepEqual(confirmed.body.data?.confirmed, {
            id: candidate.id,
            deactivated: 1,
          });
          assert.deepEqual(
            (await rows(asnId)).map((row) => row.route_active),
            [false],
          );
        },
      );

      await t.test(
        "an upstream failure changes nothing and says so",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64509);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          const candidatesBefore = await candidateCount();
          announced.failure = new PrefixSyncFailure("upstream_unavailable");
          const failed = await handlers.create(
            request(asnId, { token }),
            asnId,
          );
          assert.equal(failed.status, 503);
          noStore(failed);
          const failure = (await failed.json()) as SyncBody;
          assert.equal(failure.code, "upstream_unavailable");
          assert.equal(
            failure.message,
            "The routing registry could not be read. Nothing was changed — try again shortly.",
          );
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
          assert.equal((await rows(asnId)).length, 1);
          // A failure is not "nothing is announced": no candidate is created.
          assert.equal(await candidateCount(), candidatesBefore);

          // A malformed answer is not "nothing is announced" and not a 400.
          announced.failure = null;
          announced.body = {
            data: {
              prefixes: [
                {
                  prefix: "192.0.2.1/24",
                  timelines: [{ endtime: hoursAgo(1) }],
                },
              ],
            },
          };
          const malformed = await refresh(asnId, token);
          assert.equal(malformed.status, 503);
          assert.equal(malformed.body.code, "upstream_unavailable");
          assert.equal(await snapshot([asnId]), before);
          assert.equal(await revision(asnId), startingRevision);
          assert.equal(await candidateCount(), candidatesBefore);
        },
      );

      await t.test(
        "an illegal CIDR anywhere in the payload fails the whole sync",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64620);
          const seen = new Date(hoursAgo(40));
          await annotated(owner, asnId, "192.0.2.0/24", seen);
          await annotated(owner, asnId, "198.51.100.0/24", seen);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          const candidatesBefore = await candidateCount();

          // One answer, one outcome: a legal announcement next to an illegal
          // network never half-applies. The illegal entry is checked in the window
          // and outside it, because "it would have been dropped as stale" is not a
          // reason to accept a malformed answer.
          for (const [label, broken] of [
            [
              "in window",
              registryBody(
                { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
                { prefix: "192.0.2.1/24", endtime: hoursAgo(1) },
              ),
            ],
            [
              "outside window",
              registryBody(
                { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
                { prefix: "192.0.2.1/24", endtime: hoursAgo(60) },
              ),
            ],
          ] as const) {
            announced.body = broken;
            const response = await handlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(response.status, 503, label);
            noStore(response);
            const failure = (await response.json()) as SyncBody;
            assert.equal(failure.code, "upstream_unavailable", label);
            assert.equal(await snapshot([asnId]), before, label);
            assert.equal(await revision(asnId), startingRevision, label);
            // A malformed answer is not "nothing is announced" either.
            assert.equal(await candidateCount(), candidatesBefore, label);
          }
          // The legal network in each answer was never inserted, and neither
          // active row was deactivated.
          assert.equal((await rows(asnId)).length, 2);
          assert.deepEqual(
            (await rows(asnId)).map((row) => row.route_active),
            [true, true],
          );
        },
      );

      await t.test(
        "a database error inside the write transaction rolls it all back",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64621);
          const seen = new Date(hoursAgo(40));
          await annotated(owner, asnId, "192.0.2.0/24", seen);
          await annotated(owner, asnId, "198.51.100.0/24", seen);
          // A candidate of an earlier zero-active answer. The failing refresh would
          // cancel it inside the same transaction, so the rollback has to bring it
          // back exactly as it was — not just leave the prefix rows alone.
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          const candidatesBefore = await candidateHistory(asnId);

          // The table refuses the network the refresh is about to insert. The
          // failure lands after the candidate was cancelled and after the plan was
          // computed, so only the rollback can keep the record as it was.
          await admin.query(
            "ALTER TABLE prefixes ADD CONSTRAINT prefix_sync_failure CHECK (canonical_cidr <> '203.0.113.0/24'::cidr) NOT VALID",
          );
          try {
            announced.body = registryBody(
              { prefix: "192.0.2.0/24", endtime: hoursAgo(1) },
              { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
            );
            const response = await handlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(response.status, 503);
            noStore(response);
            const text = await response.text();
            assert.equal(JSON.parse(text).code, "unavailable");
            assert.ok(!text.includes("prefix_sync_failure"));
            // Every row, every annotation, the revision and the pending candidate
            // are byte-identical to the pre-sync state.
            assert.equal(await snapshot([asnId]), before);
            assert.equal(await revision(asnId), startingRevision);
            assert.deepEqual(await candidateHistory(asnId), candidatesBefore);
          } finally {
            await admin.query(
              "ALTER TABLE prefixes DROP CONSTRAINT prefix_sync_failure",
            );
          }

          // The candidate the failed sync would have cancelled is still pending
          // and still describes the last good answer, so it is still actionable.
          const loaded = await pending(asnId, token);
          assert.equal(loaded.status, 200);
          assert.equal(loaded.body.data?.candidate?.id, candidate.id);
          assert.equal(
            loaded.body.data?.candidate?.inputDigest,
            candidate.inputDigest,
          );
          const confirmed = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(confirmed.status, 200);
          assert.deepEqual(confirmed.body.data?.confirmed, {
            id: candidate.id,
            deactivated: 2,
          });
        },
      );

      await t.test(
        "a failed sync leaves an earlier candidate pending and confirmable",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64624);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const candidate = candidateOf((await refresh(asnId, token)).body);
          const before = await snapshot([asnId]);
          const startingRevision = await revision(asnId);
          const candidatesBefore = await candidateHistory(asnId);

          for (const failure of ["unreachable", "malformed"] as const) {
            if (failure === "unreachable") {
              announced.failure = new PrefixSyncFailure("upstream_unavailable");
            } else {
              // An answer the parser cannot read: still not "nothing announced".
              announced.failure = null;
              announced.body = {
                data: {
                  prefixes: [
                    {
                      prefix: "192.0.2.1/24",
                      timelines: [{ endtime: hoursAgo(1) }],
                    },
                  ],
                },
              };
            }
            const failed = await refresh(asnId, token);
            assert.equal(failed.status, 503, failure);
            assert.equal(failed.body.code, "upstream_unavailable", failure);
            assert.equal(await snapshot([asnId]), before, failure);
            assert.equal(await revision(asnId), startingRevision, failure);
            // The last good answer is not discarded by a failed one.
            assert.deepEqual(
              await candidateHistory(asnId),
              candidatesBefore,
              failure,
            );
          }
          announced.failure = null;

          // Still the same candidate, with the revision and digest of the last
          // good answer, and still the decision the owner can act on.
          const loaded = await pending(asnId, token);
          assert.equal(loaded.body.data?.candidate?.id, candidate.id);
          assert.equal(
            loaded.body.data?.candidate?.recordRevision,
            candidate.recordRevision,
          );
          const confirmed = await confirmRequest(asnId, candidate.id, token, {
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          });
          assert.equal(confirmed.status, 200);
          assert.deepEqual(confirmed.body.data?.confirmed, {
            id: candidate.id,
            deactivated: 1,
          });
        },
      );

      await t.test(
        "a failed sync leaves a published feed on the same bytes",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId, publicId } = await record(owner, 64625);
          await annotated(owner, asnId, "192.0.2.0/24", new Date(hoursAgo(40)));
          const bytes = Buffer.from("192.0.2.0/24,US,US-CA,,\r\n");
          const versionId = randomUUID();
          await files.writeFeedVersion(versionId, bytes);
          await admin.query(
            `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,1,'successful',$3,$4,$5)`,
            [versionId, asnId, sha256(bytes), bytes.byteLength, 1],
          );
          await admin.query(
            "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
            [asnId, versionId],
          );
          const pointerBefore = (
            await admin.query(
              "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
              [asnId],
            )
          ).rows[0];
          const versionsOf = async () =>
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id = $1",
                [asnId],
              )
            ).rows[0].n;
          const versionsBefore = await versionsOf();
          const rowsBefore = await snapshot([asnId]);
          const revisionBefore = await revision(asnId);
          const served = async () => {
            const response = await published.read(publicId);
            assert.equal(response.status, 200);
            return Buffer.from(await response.arrayBuffer());
          };
          const servedBefore = await served();

          // Nothing a failed sync does may reach the pointer, the version count or
          // the bytes an anonymous reader gets.
          const unchanged = async (label: string) => {
            assert.equal(await snapshot([asnId]), rowsBefore, label);
            assert.equal(await revision(asnId), revisionBefore, label);
            assert.deepEqual(
              (
                await admin.query(
                  "SELECT version_id, updated_at FROM feed_pointers WHERE user_asn_id = $1",
                  [asnId],
                )
              ).rows[0],
              pointerBefore,
              label,
            );
            assert.equal(await versionsOf(), versionsBefore, label);
            assert.deepEqual(await served(), servedBefore, label);
          };

          const reject = async (expected: string) => {
            const response = await handlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(response.status, 503);
            noStore(response);
            assert.equal((await response.json()).code, expected);
          };

          // The registry could not be reached.
          announced.failure = new PrefixSyncFailure("upstream_unavailable");
          await reject("upstream_unavailable");
          await unchanged("unreachable");

          // An answer with an illegal network in it.
          announced.failure = null;
          announced.body = registryBody(
            { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
            { prefix: "192.0.2.1/24", endtime: hoursAgo(1) },
          );
          await reject("upstream_unavailable");
          await unchanged("malformed");

          // A database error inside the write transaction: the insert of the
          // announced network is refused, so the whole refresh rolls back.
          announced.body = registryBody(
            { prefix: "192.0.2.0/24", endtime: hoursAgo(1) },
            { prefix: "203.0.113.0/24", endtime: hoursAgo(1) },
          );
          await admin.query(
            "ALTER TABLE prefixes ADD CONSTRAINT prefix_sync_failure CHECK (canonical_cidr <> '203.0.113.0/24'::cidr) NOT VALID",
          );
          try {
            await reject("unavailable");
            await unchanged("database");
          } finally {
            await admin.query(
              "ALTER TABLE prefixes DROP CONSTRAINT prefix_sync_failure",
            );
          }
        },
      );

      await t.test(
        "a foreign, unknown, deleted or moderated record is 404 without a registry call",
        async () => {
          resetRegistry();
          const owner = await user();
          const stranger = await user();
          const token = await full(owner);
          const strangerToken = await full(stranger);
          const { id: asnId } = await record(owner, 64510);
          const foreign = await refresh(asnId, strangerToken);
          assert.equal(foreign.status, 404);
          assert.equal(foreign.body.code, "not_found");
          const body = JSON.stringify(foreign.body);

          const missing = await refresh(randomUUID(), token);
          assert.equal(missing.status, 404);
          assert.equal(JSON.stringify(missing.body), body);

          const deleted = await record(owner, 64511);
          await admin.query(
            "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
            [deleted.id],
          );
          const softDeleted = await refresh(deleted.id, token);
          assert.equal(softDeleted.status, 404);
          assert.equal(JSON.stringify(softDeleted.body), body);

          const moderated = await record(owner, 64512);
          await admin.query(
            "UPDATE user_asns SET moderation_block = true WHERE id = $1",
            [moderated.id],
          );
          const blocked = await refresh(moderated.id, token);
          assert.equal(blocked.status, 404);
          assert.equal(JSON.stringify(blocked.body), body);

          // A malformed path id is a 400 and never reaches the registry either.
          assert.equal((await refresh("not-a-uuid", token)).status, 400);
          assert.equal((await refresh(asnId.toUpperCase(), token)).status, 400);

          // Not one of those attempts spent upstream budget or wrote a row.
          assert.equal(announced.calls.length, 0);
          for (const id of [asnId, deleted.id, moderated.id])
            assert.equal((await rows(id)).length, 0);
        },
      );

      await t.test(
        "a refresh needs the exact origin, a full session and an empty body",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64513);
          announced.body = registryBody({
            prefix: "192.0.2.0/24",
            endtime: hoursAgo(2),
          });
          for (const wrong of [
            "null",
            "https://catalog.example.evil",
            "http://catalog.example",
          ]) {
            const response = await handlers.create(
              request(asnId, { token, originAt: wrong }),
              asnId,
            );
            assert.equal(response.status, 403, `origin ${wrong}`);
            noStore(response);
            assert.equal((await response.json()).code, "origin_not_allowed");
          }
          // The origin gate precedes the cookie check on writes.
          assert.equal(
            (
              await handlers.create(
                request(asnId, { originAt: "https://catalog.example.evil" }),
                asnId,
              )
            ).status,
            403,
          );
          assert.equal(
            (await handlers.create(request(asnId), asnId)).status,
            401,
          );
          const limited = await store.issueSession(
            owner,
            "password_verified",
            fixture,
          );
          assert.equal((await refresh(asnId, limited.token)).status, 403);
          // A body that names anything at all is refused before the registry.
          for (const body of ['{"cidr":"192.0.2.0/24"}', "[]", "null"]) {
            const response = await handlers.create(
              request(asnId, { token, body }),
              asnId,
            );
            assert.equal(response.status, 400, `body ${body}`);
            noStore(response);
          }
          assert.equal(
            (
              await handlers.create(
                request(asnId, {
                  token,
                  body: "{}",
                  contentType: "text/plain",
                }),
                asnId,
              )
            ).status,
            400,
          );
          assert.equal(
            (
              await handlers.create(
                request(asnId, {
                  token,
                  body: JSON.stringify({ pad: "x".repeat(9000) }),
                }),
                asnId,
              )
            ).status,
            413,
          );
          assert.equal(announced.calls.length, 0);
          assert.equal((await rows(asnId)).length, 0);

          // The accepted shape is exactly `{}` with the configured origin.
          const accepted = await handlers.create(
            request(asnId, { token }),
            asnId,
          );
          assert.equal(accepted.status, 200);
          noStore(accepted);
          assert.equal((await accepted.json()).code, 0);
          assert.equal(announced.calls.length, 1);
        },
      );

      await t.test(
        "an infrastructure fault is sanitized and uncached",
        async () => {
          const broken = prefixSyncHandlers(() => {
            throw new Error("postgres://secret-password@private-host");
          });
          const response = await broken.create(
            request(randomUUID(), { token: "x".repeat(43) }),
            randomUUID(),
          );
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.ok(!text.includes("secret"));
          assert.ok(!text.includes("postgres://"));
          assert.equal(JSON.parse(text).code, "unavailable");
        },
      );

      await t.test(
        "ticket 28 (A1/E2/E9): single-flight lock covers settleDraft for concurrent sync, confirm and cancel without charging sync quota",
        async () => {
          resetRegistry();
          const owner = await user();
          const other = await user();
          const token = await full(owner);
          const otherToken = await full(other);
          const { id: asnId } = await record(owner, 64680);
          const { id: otherAsn } = await record(other, 64681);
          announced.body = registryBody({
            prefix: "198.51.100.0/22",
            endtime: hoursAgo(1),
          });
          let enteredSettle!: () => void;
          const inSettle = new Promise<void>((resolve) => {
            enteredSettle = resolve;
          });
          let releaseSettle!: () => void;
          const settleGate = new Promise<void>((resolve) => {
            releaseSettle = resolve;
          });
          const taskLimiter = new PostgresTaskLimiter(pool!);
          const syncBucket = `sync:account:${sha256(Buffer.from(owner))}`;
          const lockPool = createPostgresPool(
            readPostgresConfig(process.env, "test", { searchPath: name }),
            { max: 8 },
          );
          try {
            const lockedSync = new PostgresPrefixSync(
              store,
              announced,
              pool!,
              lockPool,
            );
            let pausedFirst = false;
            const fullHandlers = prefixSyncHandlers(() => ({
              sync: lockedSync,
              origin,
              limiter: taskLimiter,
              settleDraft: async (id) => {
                if (id === asnId && !pausedFirst) {
                  pausedFirst = true;
                  enteredSettle();
                  await settleGate;
                }
                return false;
              },
            }));

            const first = fullHandlers.create(
              request(asnId, { token }),
              asnId,
            );
            await within(10_000, "first sync never reached settleDraft", inSettle);

            // A second sync on the same record while settleDraft runs must
            // immediately get 409 without spending the 60/15m sync quota or
            // calling the registry again.
            const second = await fullHandlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(second.status, 409);
            assert.equal((await second.json()).code, "sync_in_progress");
            assert.equal(announced.calls.length, 1);
            const syncAttempts = Number(
              (
                await admin.query(
                  "SELECT attempts FROM identity_rate_counters WHERE bucket = $1",
                  [syncBucket],
                )
              ).rows[0]?.attempts ?? 0,
            );
            assert.equal(syncAttempts, 1);

            // Confirm and cancel on the same record are also blocked with 409.
            const fakeCandidateId = randomUUID();
            const confirmDuring = await fullHandlers.confirm(
              candidateRequest(asnId, fakeCandidateId, "confirm", {
                token,
                body: JSON.stringify({
                  recordRevision: 1,
                  inputDigest: sha256(Buffer.from("")),
                }),
              }),
              asnId,
              fakeCandidateId,
            );
            assert.equal(confirmDuring.status, 409);
            assert.equal((await confirmDuring.json()).code, "sync_in_progress");

            const cancelDuring = await fullHandlers.cancel(
              candidateRequest(asnId, fakeCandidateId, "cancel", { token }),
              asnId,
              fakeCandidateId,
            );
            assert.equal(cancelDuring.status, 409);
            assert.equal((await cancelDuring.json()).code, "sync_in_progress");

            // A different record refreshes concurrently without blocking.
            const parallel = await within(
              5_000,
              "other record blocked on first record's settleDraft",
              fullHandlers.create(
                request(otherAsn, { token: otherToken }),
                otherAsn,
              ),
            );
            assert.equal(parallel.status, 200);

            releaseSettle();
            const done = await first;
            assert.equal(done.status, 200);
            const body = (await done.json()) as {
              data: { sync: Counts & { draft?: boolean } };
            };
            assert.equal(body.data.sync.draft, false);

            // Once finished, the lock is released and a subsequent sync passes.
            const after = await fullHandlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(after.status, 200);
          } finally {
            releaseSettle();
            await lockPool.end();
          }
        },
      );

      await t.test(
        "ticket 28 (A1/E9): settleDraft error releases lock without 409 misclassification, and unlock failure destroys lock connection",
        async () => {
          resetRegistry();
          const owner = await user();
          const token = await full(owner);
          const { id: asnId } = await record(owner, 64682);
          announced.body = registryBody({
            prefix: "198.51.100.0/22",
            endtime: hoursAgo(1),
          });
          let failSettle = true;
          const throwingHandlers = prefixSyncHandlers(() => ({
            sync,
            origin,
            limiter,
            settleDraft: async () => {
              if (failSettle)
                throw Object.assign(new Error("draft settlement boom"), {
                  code: "55P03",
                });
              return true;
            },
          }));
          // A 55P03 thrown by settleDraft must NOT be misreported as 409
          // sync_in_progress, and the advisory lock must be unlocked so the
          // record is not permanently stuck.
          const failed = await throwingHandlers.create(
            request(asnId, { token }),
            asnId,
          );
          assert.equal(failed.status, 503);
          assert.equal((await failed.json()).code, "unavailable");

          failSettle = false;
          const recovered = await throwingHandlers.create(
            request(asnId, { token }),
            asnId,
          );
          assert.equal(recovered.status, 200);
          assert.equal(
            ((await recovered.json()) as { data: { sync: { draft?: boolean } } })
              .data.sync.draft,
            true,
          );

          // If unlocking the advisory lock fails, the lock connection must be
          // destroyed via release(true) so PostgreSQL releases the session lock.
          const lockPool = createPostgresPool(
            readPostgresConfig(process.env, "test", { searchPath: name }),
            { max: 2 },
          );
          const releaseArgs: Array<boolean | Error | undefined> = [];
          let failUnlockOnce = true;
          const wrappedLockPool = {
            connect: async () => {
              const client = await lockPool.connect();
              const originalQuery = client.query.bind(client);
              const originalRelease = client.release.bind(client);
              return Object.assign(Object.create(client), {
                query: (...args: unknown[]) => {
                  const text = typeof args[0] === "string" ? args[0] : "";
                  if (
                    failUnlockOnce &&
                    text.includes("pg_advisory_unlock")
                  ) {
                    failUnlockOnce = false;
                    return Promise.reject(new Error("unlock transport error"));
                  }
                  return (originalQuery as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                },
                release: (err?: boolean | Error) => {
                  releaseArgs.push(err);
                  return originalRelease(err);
                },
              });
            },
          } as unknown as Pool;
          try {
            const flakyLockSync = new PostgresPrefixSync(
              store,
              announced,
              pool!,
              wrappedLockPool,
            );
            const flakyHandlers = prefixSyncHandlers(() => ({
              sync: flakyLockSync,
              origin,
              limiter,
              settleDraft: async () => false,
            }));
            const first = await flakyHandlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(first.status, 200);
            assert.equal(releaseArgs[0], true);
            // Because the broken connection was destroyed, the advisory lock is
            // gone and the next sync acquires it cleanly.
            const next = await flakyHandlers.create(
              request(asnId, { token }),
              asnId,
            );
            assert.equal(next.status, 200);
          } finally {
            await lockPool.end();
          }
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

/**
 * The adapter's own contract, against a local HTTP server: the query it makes, its
 * bounded retries, and that every failure is one sanitized refusal the sync can
 * answer with nothing written.
 */
test("RIPE announced-prefixes adapter", { timeout: 30_000 }, async (t) => {
  const now = new Date("2026-10-26T00:00:00Z");
  const requests: Array<{ url: string; headers: IncomingMessage["headers"] }> =
    [];
  let handler: (
    request: IncomingMessage,
    respond: (status: number, body: string) => void,
  ) => void = (_request, respond) => respond(200, "{}");
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", headers: request.headers });
    handler(request, (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/data.json`;
  const client = (maxRetry = 2) =>
    new RipeAnnouncedPrefixes({ url, timeoutMs: 300, maxRetry });

  try {
    await t.test("the request keeps the legacy shape", async () => {
      handler = (_request, respond) =>
        respond(
          200,
          JSON.stringify({
            data: {
              prefixes: [
                {
                  prefix: "192.0.2.0/24",
                  timelines: [{ endtime: "2026-10-25T12:00:00" }],
                },
              ],
            },
          }),
        );
      const announced = await client().list(
        64500,
        now,
        AbortSignal.timeout(5_000),
      );
      assert.deepEqual(announced, [
        {
          cidr: "192.0.2.0/24",
          lastSeenAt: new Date("2026-10-25T12:00:00Z"),
        },
      ]);
      assert.equal(requests.length, 1);
      const requested = new URL(requests[0].url, "http://127.0.0.1");
      assert.equal(requested.pathname, "/data.json");
      assert.equal(requested.searchParams.get("resource"), "AS64500");
      // The legacy refresh asked for every sighting, not a peer threshold.
      assert.equal(requested.searchParams.has("min_peers_seeing"), false);
      // The one addition: the identifier RIPEstat asks every caller for.
      assert.deepEqual(Object.fromEntries(requested.searchParams), {
        resource: "AS64500",
        sourceapp: "geofeed-maintain",
      });
      assert.equal(requests[0].headers.accept, "application/json");
    });

    await t.test("a failing status is retried, then refused", async () => {
      requests.length = 0;
      handler = (_request, respond) => respond(500, "{}");
      await assert.rejects(
        client(3).list(64500, now, AbortSignal.timeout(10_000)),
        (error: unknown) =>
          error instanceof PrefixSyncFailure &&
          error.code === "upstream_unavailable",
      );
      assert.equal(requests.length, 3);
    });

    await t.test("a malformed body is not retried", async () => {
      requests.length = 0;
      handler = (_request, respond) => respond(200, '{"data":{"prefixes":7}}');
      await assert.rejects(
        client(3).list(64500, now, AbortSignal.timeout(10_000)),
        (error: unknown) =>
          error instanceof PrefixSyncFailure &&
          error.code === "upstream_unavailable",
      );
      assert.equal(requests.length, 1);
    });

    await t.test("a non-JSON body is not retried either", async () => {
      requests.length = 0;
      handler = (_request, respond) => respond(200, "<html>not json</html>");
      await assert.rejects(
        client(3).list(64500, now, AbortSignal.timeout(10_000)),
        (error: unknown) =>
          error instanceof PrefixSyncFailure &&
          error.code === "upstream_unavailable",
      );
      assert.equal(requests.length, 1);
    });

    await t.test("the caller's budget ends the run", async () => {
      requests.length = 0;
      // Never answers: only the budget can end this call.
      handler = () => undefined;
      const started = Date.now();
      await assert.rejects(
        client(3).list(64500, now, AbortSignal.timeout(400)),
        (error: unknown) =>
          error instanceof PrefixSyncFailure &&
          error.code === "upstream_unavailable",
      );
      assert.ok(Date.now() - started < 5_000);
    });

    await t.test("configuration is explicit and bounded", () => {
      assert.deepEqual(readAnnouncedPrefixesConfig({}), {
        url: defaultAnnouncedPrefixesUrl,
        timeoutMs: 15_000,
        maxRetry: 3,
      });
      // Set but empty means "default", exactly like the numeric knobs.
      assert.deepEqual(
        readAnnouncedPrefixesConfig({
          RIPE_ANNOUNCED_PREFIXES_URL: "",
          RIPE_TIMEOUT_MS: "",
          RIPE_MAX_RETRY: "",
        }),
        {
          url: defaultAnnouncedPrefixesUrl,
          timeoutMs: 15_000,
          maxRetry: 3,
        },
      );
      assert.equal(
        readAnnouncedPrefixesConfig({
          RIPE_ANNOUNCED_PREFIXES_URL: url,
          RIPE_TIMEOUT_MS: "2000",
          RIPE_MAX_RETRY: "1",
        }).maxRetry,
        1,
      );
      for (const env of [
        { RIPE_ANNOUNCED_PREFIXES_URL: "not a url" },
        { RIPE_ANNOUNCED_PREFIXES_URL: "ftp://example.test/x" },
        { RIPE_TIMEOUT_MS: "10" },
        { RIPE_MAX_RETRY: "6" },
        { RIPE_MAX_RETRY: "1.5" },
      ])
        assert.throws(
          () => readAnnouncedPrefixesConfig(env),
          JSON.stringify(env),
        );
      assert.throws(
        () => new RipeAnnouncedPrefixes({ url, timeoutMs: 10, maxRetry: 1 }),
      );
      assert.throws(
        () => new RipeAnnouncedPrefixes({ url, timeoutMs: 1_000, maxRetry: 9 }),
      );
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
