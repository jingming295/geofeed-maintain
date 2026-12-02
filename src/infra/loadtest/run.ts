import { randomUUID } from "node:crypto";
import { rm, mkdtemp, stat } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { PostgresAdmin } from "../db/admin";
import { createPostgresPool } from "../db/client";
import {
  postgresErrorMessage,
  readPostgresConfig,
  type PostgresConfig,
} from "../db/config";
import { PostgresFeedHistory } from "../db/feed-history";
import { PostgresFeedJobs, PostgresFeedQueue } from "../db/feed-jobs";
import { PostgresFeedSource } from "../db/feed-source";
import { PostgresIdentityStore } from "../db/identity-store";
import { migrateConnection, quoteSchema } from "../db/migrate";
import { PostgresPrefixes } from "../db/prefixes";
import { PostgresUserAsns } from "../db/user-asns";
import { FileFeedStore } from "../feed-store/file-store";
import { RipePrefixOverview } from "../ripe/prefix-overview";
import { createFeedAnchorSigner } from "../security/anchor";
import { userListLimitDefault } from "../../modules/catalog/domain/admin";
import { prefixLimitDefault } from "../../modules/catalog/domain/prefix";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../../modules/publication/application/generate";
import { feedJobBudgetMs } from "../../modules/publication/domain/job";
import type { TrustedSessionVerifier } from "../../modules/identity/ports/verifier";
import { adminHandlers } from "../../server/catalog/admin-http";
import { feedHistoryHandlers } from "../../server/catalog/feed-history-http";
import { feedJobHandlers } from "../../server/catalog/feed-http";
import { PostgresTaskLimiter } from "../db/rate-limit";
import { catalogHandlers, prefixHandlers } from "../../server/catalog/http";
import { identityCookieName } from "../../server/identity/http";
import {
  SampleCollector,
  optionalDistribution,
  resourceFacts,
  type Distribution,
  type ResourceFacts,
} from "./measure";
import {
  generationRecords,
  loadProfiles,
  namedProfile,
  seedProfile,
  validateProfile,
  type LoadProfile,
  type SeededDataset,
} from "./profiles";

/**
 * Every harness failure carries fixed wording: a URL, a credential or a driver
 * message must never reach the report, the summary or the console.
 */
export class LoadTestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoadTestError";
  }
}

/** How often each read endpoint is called. Each call is one sample. */
export const readSamplesPerEndpoint = 20;

/** A non-routable origin: requests are constructed, never sent. */
const origin = "https://loadtest.example";

const cookie = (token: string): Record<string, string> => ({
  cookie: `${identityCookieName}=${token}`,
});

/**
 * The harness issues its own sessions, against the scratch schema only, exactly
 * like the shared test fixture: the load test measures the read and generation
 * paths, not the password/MFA exchange (which the identity suites cover). The
 * evidence it answers comes from the database clock, as the store requires.
 */
const harnessVerifier: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0]
      .now as Date;
    if (!context.userId || context.authVersion < 1)
      throw new LoadTestError(
        "A harness session needs an account and version.",
      );
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};

async function fullSession(
  store: PostgresIdentityStore,
  userId: string,
): Promise<string> {
  const limited = await store.issueSession(
    userId,
    "password_verified",
    harnessVerifier,
  );
  return (await store.rotateSession(limited.token, "full", harnessVerifier))
    .token;
}

export type ReadEndpointReport = {
  id: string;
  method: "GET";
  route: string;
  /** The page size the request asked for; `null` when the route has none. */
  limit: number | null;
  /** Whether the route accepts a page size at all. */
  bounded: boolean;
  /** A bounded route that returned more rows than the page it was asked for. */
  ignoresPageSize: boolean;
  /** The response field whose length is reported in `itemCounts`. */
  collection: string;
  samples: number;
  statuses: number[];
  /** One entry per response: what that response actually contained. */
  itemCounts: number[];
  ms: Distribution;
};

export type JobSectionReport = {
  requested: number;
  succeeded: number;
  failed: number;
  successRate: number;
  /** Share of the requested jobs that failed with `deadline_exceeded`. */
  timeoutRatio: number;
  failureCodes: Record<string, number>;
  /** Workers whose run threw instead of recording a terminal state. */
  workerErrors: number;
  /** Version rows this run's records hold: one per successful publication. */
  publishedVersions: number;
  /** Receipt to claim, over every job a worker picked up. */
  queueMs: Distribution | null;
  /** Receipt to publish, over the jobs that succeeded. */
  clickToPublishMs: Distribution | null;
  /** Receipt to terminal state, over every job that ended. */
  completedMs: Distribution | null;
};

export type LoadTestTarget = {
  id: string;
  statement: string;
  measured: string;
  note?: string;
};

export type BottleneckReport = {
  slowestRead: { id: string; p95Ms: number } | null;
  largestUnpagedResponse: { id: string; items: number } | null;
  /** p50 queueing as a share of the p50 click-to-publish time, 0..1. */
  queueShare: number | null;
};

export type LoadTestReport = {
  profile: LoadProfile;
  dataset: {
    users: number;
    loadUsers: number;
    asns: number;
    prefixes: number;
    annotatedPrefixes: number;
    generation: { records: number; annotatedPrefixesPerRecord: number };
  };
  environment: ResourceFacts & {
    workerModel: string;
    stub: { kind: string; delayMs: number; requests: number };
  };
  scratch: {
    schema: string;
    storageRoot: string;
    dropped: boolean;
    storageRemoved: boolean;
  };
  scope: { inProcess: boolean; statement: string; unmeasured: string[] };
  reads: {
    samplesPerEndpoint: number;
    endpoints: ReadEndpointReport[];
    /** Routes that return a whole collection because they have no page size. */
    unpaginated: string[];
    notes: string[];
  };
  jobs: JobSectionReport;
  bottleneck: BottleneckReport;
  targets: { reached: LoadTestTarget[]; notReached: LoadTestTarget[] };
  durationMs: number;
};

export type LoadTestOptions = {
  profile: LoadProfile;
  env?: Record<string, string | undefined>;
  /** Human progress lines. The script sends them to stderr. */
  progress?: (message: string) => void;
};

/** The documented design limits (product-rules.md), cited so the gap is explicit. */
const design = { users: 1000, asnsPerUser: 20, prefixesPerRecord: 5000 };
const designPrefixRows =
  design.users * design.asnsPerUser * design.prefixesPerRecord;

type Collected = {
  dataset: SeededDataset;
  environment: LoadTestReport["environment"];
  reads: LoadTestReport["reads"];
  jobs: JobSectionReport;
  bottleneck: BottleneckReport;
  targets: LoadTestReport["targets"];
};

/**
 * Seeds a profile into a scratch `geofeed_test_*` schema, drives the real read
 * handlers and twenty concurrent generations, and returns a report whose every
 * number is tied to that dataset and to the resources it ran on. The schema and
 * the temporary feed tree are removed before the report is returned; a run that
 * cannot clean up fails instead of leaving either behind.
 */
export async function runLoadTest(
  options: LoadTestOptions,
): Promise<LoadTestReport> {
  const env = options.env ?? process.env;
  const progress = options.progress ?? (() => undefined);
  const profile = options.profile;
  const problem = validateProfile(profile);
  if (problem) throw new LoadTestError(problem);

  // Configuration is read before anything is created: a missing URL, a
  // non-test database or a bad query parameter must fail with no write at all.
  let config: PostgresConfig;
  try {
    config = readPostgresConfig(env, "test");
  } catch (error) {
    throw new LoadTestError(postgresErrorMessage(error));
  }
  const stubDelayMs = integerSetting(env, "LOAD_STUB_DELAY_MS", 0, 0, 120_000);
  const startedAt = Date.now();

  const root = createPostgresPool(config);
  const admin = await root.connect();
  const workerPools: Pool[] = [];
  const stub = await startUpstreamStub(stubDelayMs);
  let schema: string | undefined;
  let storage: string | undefined;
  let collected: Collected | undefined;
  let dropped = false;
  let storageRemoved = false;
  try {
    const database = (
      await admin.query<{ name: string }>("SELECT current_database() AS name")
    ).rows[0].name;
    if (!/^geofeed_test_/.test(database))
      throw new LoadTestError(
        "This connection is not a geofeed_test_* database; no writes were attempted.",
      );

    const scratch = await createScratchSchema(admin, profile.name);
    schema = scratch;
    const feedRoot = await mkdtemp(join(os.tmpdir(), "geofeed-load-"));
    storage = feedRoot;
    progress(`scratch schema ${scratch}, feed root ${feedRoot}`);

    const pool = createPostgresPool({ ...config, searchPath: scratch });
    try {
      const dataset = await seedProfile(admin, profile);
      progress(
        `seeded ${dataset.prefixes} prefixes across ${dataset.asns} records for ${dataset.users} accounts`,
      );

      const store = new PostgresIdentityStore(pool);
      const files = new FileFeedStore(feedRoot);
      const anchors = createFeedAnchorSigner(randomUUID() + randomUUID());
      const lookup = new RipePrefixOverview({
        url: stub.url,
        // The per-attempt bound is the whole budget: an intentionally slow stub
        // must be ended by the pipeline's own deadline, not by a shorter timeout
        // that would turn a timeout into a generation failure.
        timeoutMs: feedJobBudgetMs,
        maxRetry: 1,
      });
      const jobRoutes = feedJobHandlers(() => ({
        jobs: new PostgresFeedJobs(store),
        anchors,
        origin,
        // The real limiter: twenty clicks stay under the account's 60 new
        // jobs and its 600 requests.
        limiter: new PostgresTaskLimiter(pool),
      }));

      const reads = await measureReads(dataset, {
        ownerToken: await fullSession(store, dataset.readAccount.userId),
        adminToken: await fullSession(store, dataset.admin.userId),
        catalog: catalogHandlers(() => ({
          asns: new PostgresUserAsns(store),
          origin,
        })),
        prefixRoutes: prefixHandlers(() => ({
          prefixes: new PostgresPrefixes(store),
          origin,
        })),
        adminRoutes: adminHandlers(() => ({
          admin: new PostgresAdmin(store),
          origin,
        })),
        historyRoutes: feedHistoryHandlers(() => ({
          history: new PostgresFeedHistory(store),
          origin,
        })),
      });
      progress(
        `reads: ${reads.endpoints.map((endpoint) => `${endpoint.id} p95 ${endpoint.ms.p95Ms}ms`).join(", ")}`,
      );

      const jobs = await measureGenerations({
        admin,
        config,
        schema: scratch,
        dataset,
        generationToken: await fullSession(store, dataset.generation.userId),
        jobRoutes,
        anchors,
        lookup,
        files,
        workerPools,
      });
      progress(
        `generations: ${jobs.succeeded}/${jobs.requested} succeeded, ${jobs.failed} failed`,
      );

      collected = {
        dataset,
        environment: {
          ...(await resourceFacts(admin, env)),
          workerModel:
            "one PostgreSQL pool per simulated worker process, created by createPostgresPool",
          stub: {
            kind: "local HTTP stub answering RIPE prefix-overview",
            delayMs: stubDelayMs,
            requests: stub.requests(),
          },
        },
        reads,
        jobs,
        bottleneck: bottleneckOf(reads, jobs),
        targets: targetsOf(dataset, reads, jobs),
      };
    } finally {
      await pool.end().catch(() => undefined);
    }
  } finally {
    await stub.close().catch(() => undefined);
    for (const workerPool of workerPools)
      await workerPool.end().catch(() => undefined);
    let cleanupProblem: string | null = null;
    if (schema) {
      await admin
        .query(`DROP SCHEMA ${quoteSchema(schema)} CASCADE`)
        .catch(() => undefined);
      const remaining = await admin
        .query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])
        .catch(() => null);
      if (remaining === null || remaining.rowCount !== 0)
        cleanupProblem = `The scratch schema ${schema} could not be dropped; drop it manually.`;
      else dropped = true;
    }
    if (storage) {
      await rm(storage, { recursive: true, force: true });
      const left = await stat(storage).then(
        () => true,
        () => false,
      );
      if (left)
        cleanupProblem ??=
          "The temporary feed root could not be removed; remove it manually.";
      else storageRemoved = true;
    }
    admin.release();
    await root.end().catch(() => undefined);
    if (cleanupProblem) throw new LoadTestError(cleanupProblem);
  }

  if (!collected)
    throw new LoadTestError("The load test ended without a report.");
  return {
    profile,
    dataset: {
      users: collected.dataset.users,
      loadUsers: collected.dataset.loadUsers,
      asns: collected.dataset.asns,
      prefixes: collected.dataset.prefixes,
      annotatedPrefixes: collected.dataset.annotatedPrefixes,
      generation: {
        records: collected.dataset.generation.records.length,
        annotatedPrefixesPerRecord: profile.annotatedPrefixesPerJobRecord,
      },
    },
    environment: collected.environment,
    scratch: {
      schema: schema ?? "unknown",
      storageRoot: storage ?? "unknown",
      dropped,
      storageRemoved,
    },
    scope: {
      inProcess: true,
      statement:
        "Every timing is in-process: the real handlers, queue, source and generator were called directly on the same host as the database. No HTTP, TLS, browser or network hop is included.",
      unmeasured: [
        "Anything above the seeded dataset size: the documented design limits are far larger than any profile this machine can seed.",
        "HTTP, TLS, browser and network hops: calls are in-process, one process, one host.",
        "Real upstream variance: the RIPE prefix-overview is a local stub, so a timeout means the pipeline itself ran out of its sixty seconds.",
        "Password and MFA exchange: sessions are issued directly against the scratch schema (the identity suites cover that path).",
        "A mixture of concurrent sessions: read samples are taken one at a time.",
      ],
    },
    reads: collected.reads,
    jobs: collected.jobs,
    bottleneck: collected.bottleneck,
    targets: collected.targets,
    durationMs: Date.now() - startedAt,
  };
}

async function createScratchSchema(
  admin: PoolClient,
  label: string,
): Promise<string> {
  const name = `loadtest_${label}_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${quoteSchema(name)}`);
  try {
    await migrateConnection(admin, name);
  } catch (error) {
    await admin
      .query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`)
      .catch(() => undefined);
    throw error;
  }
  // Every statement below resolves unqualified names inside the scratch schema;
  // the pool used by the app adapters gets the same path through its options.
  await admin.query(`SET search_path TO ${quoteSchema(name)}`);
  return name;
}

type ApiBody = { data?: Record<string, unknown> };

const collectionCount = (body: ApiBody, key: string): number => {
  const value = body.data?.[key];
  return Array.isArray(value) ? value.length : 0;
};

type ReadPlan = {
  id: string;
  route: string;
  limit: number | null;
  bounded: boolean;
  collection: string;
  /**
   * Builds a fresh request and calls the handler. Every plan owns its own
   * request, so no response can be replayed and no path parameter is parsed out
   * of a URL after the fact.
   */
  call: (handlers: ReadHandlers) => Promise<Response>;
};

type ReadHandlers = {
  catalog: ReturnType<typeof catalogHandlers>;
  prefixRoutes: ReturnType<typeof prefixHandlers>;
  adminRoutes: ReturnType<typeof adminHandlers>;
  historyRoutes: ReturnType<typeof feedHistoryHandlers>;
};

/**
 * Drives the read endpoints the way the pages do — the real handlers, a real
 * `full` session, the real keyset cursors — one call at a time, and keeps every
 * response's item count beside its latency. A page that answers with the whole
 * collection is therefore visible in the report instead of looking fast.
 */
async function measureReads(
  dataset: SeededDataset,
  handlers: ReadHandlers & { ownerToken: string; adminToken: string },
): Promise<LoadTestReport["reads"]> {
  const { ownerToken, adminToken } = handlers;
  const asnId = dataset.readAccount.asnId;
  const asnPath = `${origin}/api/manage/asns/${asnId}`;
  const plans: ReadPlan[] = [
    {
      id: "asns.list",
      route: "GET /api/manage/asns",
      limit: null,
      bounded: false,
      collection: "asns",
      call: ({ catalog }) =>
        catalog.list(
          new Request(`${origin}/api/manage/asns`, {
            headers: cookie(ownerToken),
          }),
        ),
    },
    {
      id: "prefixes.page",
      route: `GET /api/manage/asns/<asnId>/prefixes?limit=${prefixLimitDefault}`,
      limit: prefixLimitDefault,
      bounded: true,
      collection: "prefixes",
      call: ({ prefixRoutes }) =>
        prefixRoutes.list(
          new Request(`${asnPath}/prefixes?limit=${prefixLimitDefault}`, {
            headers: cookie(ownerToken),
          }),
          asnId,
        ),
    },
    {
      id: "admin.users",
      route: `GET /api/admin/users?limit=${userListLimitDefault}`,
      limit: userListLimitDefault,
      bounded: true,
      collection: "users",
      call: ({ adminRoutes }) =>
        adminRoutes.users(
          new Request(
            `${origin}/api/admin/users?limit=${userListLimitDefault}`,
            { headers: cookie(adminToken) },
          ),
        ),
    },
    {
      id: "admin.resources",
      route: "GET /api/admin/users/<userId>/resources",
      limit: null,
      bounded: false,
      collection: "prefixes",
      call: ({ adminRoutes }) =>
        adminRoutes.resources(
          new Request(
            `${origin}/api/admin/users/${dataset.readAccount.userId}/resources`,
            { headers: cookie(adminToken) },
          ),
          dataset.readAccount.userId,
        ),
    },
    {
      id: "feed.versions",
      route: "GET /api/manage/asns/<asnId>/feed-versions",
      limit: null,
      bounded: false,
      collection: "versions",
      call: ({ historyRoutes }) =>
        historyRoutes.list(
          new Request(`${asnPath}/feed-versions`, {
            headers: cookie(ownerToken),
          }),
          asnId,
        ),
    },
  ];

  const notes: string[] = [];
  const endpoints: ReadEndpointReport[] = [];
  for (const plan of plans) {
    endpoints.push(await sample(plan));
    if (plan.id !== "prefixes.page") continue;
    // The second keyset page is measured against a cursor taken from one
    // unmeasured first page: the cursor is then a fixed value, so every sample
    // reads the same page instead of a different one each time.
    const firstPage = await handlers.prefixRoutes.list(
      new Request(`${asnPath}/prefixes?limit=${prefixLimitDefault}`, {
        headers: cookie(ownerToken),
      }),
      asnId,
    );
    const cursor = ((await firstPage.json()) as ApiBody).data?.nextAfter;
    if (typeof cursor !== "string" || cursor.length === 0) {
      notes.push(
        "prefixes.page2 was not measured: the first page returned no cursor, so the record holds no second page.",
      );
      continue;
    }
    endpoints.push(
      await sample({
        id: "prefixes.page2",
        route: `GET /api/manage/asns/<asnId>/prefixes?limit=${prefixLimitDefault}&after=<cursor>`,
        limit: prefixLimitDefault,
        bounded: true,
        collection: "prefixes",
        call: ({ prefixRoutes }) =>
          prefixRoutes.list(
            new Request(
              `${asnPath}/prefixes?limit=${prefixLimitDefault}&after=${encodeURIComponent(cursor)}`,
              { headers: cookie(ownerToken) },
            ),
            asnId,
          ),
      }),
    );
    notes.push(
      "prefixes.page2 is the second keyset page: its cursor came from one first-page request that is not one of the samples.",
    );
  }

  return {
    samplesPerEndpoint: readSamplesPerEndpoint,
    endpoints,
    unpaginated: endpoints
      .filter((endpoint) => !endpoint.bounded)
      .map((endpoint) => endpoint.id),
    notes,
  };

  async function sample(plan: ReadPlan): Promise<ReadEndpointReport> {
    const collector = new SampleCollector();
    const itemCounts: number[] = [];
    const statuses: number[] = [];
    const limit = plan.limit;
    for (let index = 0; index < readSamplesPerEndpoint; index++) {
      const started = performance.now();
      const response = await plan.call(handlers);
      collector.add(performance.now() - started);
      statuses.push(response.status);
      if (response.status !== 200)
        throw new LoadTestError(
          `The ${plan.id} read answered ${response.status} instead of 200.`,
        );
      itemCounts.push(
        collectionCount((await response.json()) as ApiBody, plan.collection),
      );
    }
    return {
      id: plan.id,
      method: "GET",
      route: plan.route,
      limit,
      bounded: plan.bounded,
      ignoresPageSize:
        plan.bounded &&
        limit !== null &&
        itemCounts.some((count) => count > limit),
      collection: plan.collection,
      samples: collector.count,
      statuses,
      itemCounts,
      ms: collector.distribution(),
    };
  }
}

/**
 * Twenty clicks through the real handler, then twenty worker processes' worth of
 * claims — one pool each, exactly like one `feed-worker` run per job. Queueing
 * and click-to-publish come from the recorded `feed_jobs` timestamps of this
 * run, not from the harness's own stopwatch.
 */
async function measureGenerations(dependencies: {
  admin: PoolClient;
  config: PostgresConfig;
  schema: string;
  dataset: SeededDataset;
  generationToken: string;
  jobRoutes: ReturnType<typeof feedJobHandlers>;
  anchors: ReturnType<typeof createFeedAnchorSigner>;
  lookup: RipePrefixOverview;
  files: FileFeedStore;
  workerPools: Pool[];
}): Promise<JobSectionReport> {
  const clicks = dependencies.dataset.generation.records.map((record) => ({
    record,
    // Distinct click per record: twenty records, twenty generations, twenty keys.
    idempotencyKey: randomUUID().replaceAll("-", ""),
  }));
  if (clicks.length !== generationRecords)
    throw new LoadTestError(
      "The generation account does not hold the twenty records the job section needs.",
    );

  const jobIds = await Promise.all(
    clicks.map(async ({ record, idempotencyKey }) => {
      const request = new Request(
        `${origin}/api/manage/asns/${record.id}/feed-jobs`,
        {
          method: "POST",
          headers: {
            ...cookie(dependencies.generationToken),
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            idempotencyKey,
            anchor: dependencies.anchors.issue(new Date()),
          }),
        },
      );
      const response = await dependencies.jobRoutes.create(request, record.id);
      const body = (await response.json()) as {
        data?: { job?: { id?: unknown } };
      };
      const id = body.data?.job?.id;
      if (response.status !== 202 || typeof id !== "string")
        throw new LoadTestError(
          `A generation click answered ${response.status} instead of 202.`,
        );
      return id;
    }),
  );

  const outcomes = await Promise.allSettled(
    clicks.map(() => {
      const workerPool = createPostgresPool({
        ...dependencies.config,
        searchPath: dependencies.schema,
      });
      dependencies.workerPools.push(workerPool);
      return runOneFeedJob({
        queue: new PostgresFeedQueue(workerPool),
        source: new PostgresFeedSource(workerPool),
        generator: new LegacyFeedGenerator(),
        lookup: dependencies.lookup,
        files: dependencies.files,
      });
    }),
  );
  const workerErrors = outcomes.filter(
    (outcome) => outcome.status === "rejected",
  ).length;

  const rows = (
    await dependencies.admin.query<{
      state: string;
      failure_code: string | null;
      queue_ms: number | string | null;
      publish_ms: number | string | null;
    }>(
      `SELECT state, failure_code,
              (EXTRACT(EPOCH FROM (started_at - received_at)) * 1000)::float8 AS queue_ms,
              (EXTRACT(EPOCH FROM (finished_at - received_at)) * 1000)::float8 AS publish_ms
         FROM feed_jobs
        WHERE id = ANY($1::uuid[])`,
      [jobIds],
    )
  ).rows;
  const succeeded = rows.filter((row) => row.state === "succeeded");
  const failed = rows.filter((row) => row.state === "failed");
  const failureCodes: Record<string, number> = {};
  for (const row of failed) {
    const code = row.failure_code ?? "unknown";
    failureCodes[code] = (failureCodes[code] ?? 0) + 1;
  }
  // A version row exists only for a publication that committed, so this is what
  // "nothing was published" looks like when every job ran out of budget.
  const publishedVersions = (
    await dependencies.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM feed_versions
        WHERE user_asn_id = ANY($1::uuid[])`,
      [clicks.map((click) => click.record.id)],
    )
  ).rows[0].n;

  return {
    requested: jobIds.length,
    succeeded: succeeded.length,
    failed: failed.length,
    successRate: jobIds.length === 0 ? 0 : succeeded.length / jobIds.length,
    timeoutRatio:
      (failureCodes.deadline_exceeded ?? 0) / Math.max(1, jobIds.length),
    failureCodes,
    workerErrors,
    publishedVersions,
    queueMs: optionalDistribution(
      recordedDurations(rows.map((row) => row.queue_ms)),
    ),
    clickToPublishMs: optionalDistribution(
      recordedDurations(succeeded.map((row) => row.publish_ms)),
    ),
    completedMs: optionalDistribution(
      recordedDurations(
        rows
          .filter((row) => row.state === "succeeded" || row.state === "failed")
          .map((row) => row.publish_ms),
      ),
    ),
  };
}

/**
 * The recorded durations of one timestamp column, with the rows that have none
 * left out. `Number(null)` is `0` and survives a finiteness check, so a job that
 * was never claimed would otherwise be reported as the fastest queueing sample
 * there is; a missing timestamp is "not measured", not zero milliseconds.
 */
export function recordedDurations(
  values: (number | string | null)[],
): number[] {
  const durations: number[] = [];
  for (const value of values) {
    if (value === null) continue;
    const duration = Number(value);
    if (Number.isFinite(duration)) durations.push(duration);
  }
  return durations;
}

function bottleneckOf(
  reads: LoadTestReport["reads"],
  jobs: JobSectionReport,
): BottleneckReport {
  const slowest = [...reads.endpoints].sort(
    (left, right) => right.ms.p95Ms - left.ms.p95Ms,
  )[0];
  const unpaged = reads.endpoints
    .filter((endpoint) => !endpoint.bounded)
    .map((endpoint) => ({
      id: endpoint.id,
      items: Math.max(...endpoint.itemCounts, 0),
    }))
    .sort((left, right) => right.items - left.items)[0];
  const queue = jobs.queueMs?.p50Ms;
  const publish = jobs.clickToPublishMs?.p50Ms;
  return {
    slowestRead: slowest ? { id: slowest.id, p95Ms: slowest.ms.p95Ms } : null,
    largestUnpagedResponse: unpaged ?? null,
    queueShare:
      queue !== undefined && publish !== undefined && publish > 0
        ? Math.round((queue / publish) * 1000) / 1000
        : null,
  };
}

const largest = (endpoint: { itemCounts: number[] }): number =>
  Math.max(...endpoint.itemCounts, 0);

/**
 * Reached and not-reached targets, kept apart. A target is only "reached" when
 * this run measured it; the documented design scale never is, because no profile
 * here seeds it.
 */
function targetsOf(
  dataset: SeededDataset,
  reads: LoadTestReport["reads"],
  jobs: JobSectionReport,
): { reached: LoadTestTarget[]; notReached: LoadTestTarget[] } {
  const reached: LoadTestTarget[] = [];
  const notReached: LoadTestTarget[] = [];

  const publishP95 = jobs.clickToPublishMs?.p95Ms;
  const budgetMet =
    jobs.succeeded === jobs.requested &&
    publishP95 !== undefined &&
    publishP95 < feedJobBudgetMs;
  const jobMeasured = `${jobs.succeeded}/${jobs.requested} succeeded, ${jobs.failed} failed, click-to-publish p50 ${formatMs(jobs.clickToPublishMs?.p50Ms)} / p95 ${formatMs(publishP95)}`;
  if (budgetMet)
    reached.push({
      id: "jobs-within-budget",
      statement:
        "Twenty concurrent generations publish inside the sixty-second budget, queueing included",
      measured: jobMeasured,
    });
  else
    notReached.push({
      id: "jobs-within-budget",
      statement:
        "Twenty concurrent generations publish inside the sixty-second budget, queueing included",
      measured: jobMeasured,
      note:
        jobs.timeoutRatio > 0
          ? "Some jobs ran out of the budget; see jobs.failureCodes."
          : "Not every click produced a published version; see jobs.failureCodes and jobs.workerErrors.",
    });

  const overPage = reads.endpoints.filter(
    (endpoint) => endpoint.ignoresPageSize,
  );
  const pagedMeasured = reads.endpoints
    .filter((endpoint) => endpoint.bounded)
    .map(
      (endpoint) =>
        `${endpoint.id} limit ${endpoint.limit}: max ${largest(endpoint)} rows, p95 ${endpoint.ms.p95Ms} ms`,
    )
    .join("; ");
  if (overPage.length === 0)
    reached.push({
      id: "paged-reads",
      statement:
        "Every paged read returns at most the page size it was asked for",
      measured: pagedMeasured,
    });
  else
    notReached.push({
      id: "paged-reads",
      statement:
        "Every paged read returns at most the page size it was asked for",
      measured: overPage
        .map(
          (endpoint) =>
            `${endpoint.id} returned up to ${largest(endpoint)} rows for limit ${endpoint.limit}`,
        )
        .join("; "),
    });

  // Routes that carry no page size at all are named individually: "this
  // endpoint has no page size" is a finding, not a defect in the load test.
  for (const id of reads.unpaginated) {
    const endpoint = reads.endpoints.find((entry) => entry.id === id);
    if (!endpoint) continue;
    notReached.push({
      id: `unpaged-${id}`,
      statement: `${endpoint.route} returns its whole collection in one response`,
      measured: `${largest(endpoint)} ${endpoint.collection} per response, p95 ${endpoint.ms.p95Ms} ms`,
      note: "The route has no page size, so this response grows with the account and is counted here as unbounded.",
    });
  }

  const share =
    Math.round((dataset.prefixes / designPrefixRows) * 100 * 10_000) / 10_000;
  notReached.push({
    id: "design-scale",
    statement: `Documented design limit: ≈${design.users} users × ${design.asnsPerUser} ASN × ${design.prefixesPerRecord} prefixes (≈${designPrefixRows.toLocaleString("en-US")} prefix rows)`,
    measured: `${dataset.users} accounts, ${dataset.asns} ASN records, ${dataset.prefixes.toLocaleString("en-US")} prefixes (${share}% of the design prefix volume)`,
    note: "Everything above the seeded size is not measured. The twenty-job concurrency was exercised; the design dataset volume was not.",
  });
  return { reached, notReached };
}

function formatMs(value: number | undefined): string {
  return value === undefined ? "n/a" : `${value} ms`;
}

/** A 0..1 ratio as a percentage, for the human summary only. */
function formatPercent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

/** A fixed summary of a run, for stderr; the JSON report is the artefact. */
export function loadTestSummary(report: LoadTestReport): string {
  const reads = report.reads.endpoints
    .map(
      (endpoint) =>
        `${endpoint.id} p95 ${formatMs(endpoint.ms.p95Ms)} (${largest(endpoint)} ${endpoint.collection})`,
    )
    .join(", ");
  const memory = `${Math.round(report.environment.totalMemoryBytes / 1024 ** 3)} GiB`;
  return [
    `[load-test] ${report.profile.name}: ${report.dataset.users} accounts, ${report.dataset.asns} ASN records, ${report.dataset.prefixes} prefixes (${report.dataset.annotatedPrefixes} annotated); in-process on ${report.environment.cpuCount} CPUs / ${memory}, PostgreSQL ${report.environment.postgresServerVersion}, node ${report.environment.nodeVersion}.`,
    `[load-test] ${report.jobs.requested} concurrent generations: ${report.jobs.succeeded} succeeded, ${report.jobs.failed} failed (${formatPercent(report.jobs.timeoutRatio)} of clicks timed out), ${report.jobs.publishedVersions} version(s) published; queue p50/p95 ${formatMs(report.jobs.queueMs?.p50Ms)}/${formatMs(report.jobs.queueMs?.p95Ms)}, click-to-publish p50/p95 ${formatMs(report.jobs.clickToPublishMs?.p50Ms)}/${formatMs(report.jobs.clickToPublishMs?.p95Ms)}.`,
    `[load-test] reads: ${reads}.`,
    `[load-test] not reached: ${report.targets.notReached.map((target) => target.id).join(", ")}; ${report.durationMs} ms total.`,
  ].join("\n");
}

export function serializeLoadTestReport(report: LoadTestReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function integerSetting(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new LoadTestError(`${name} must be an integer in ${min}..${max}.`);
  return value;
}

type StubUpstream = {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
};

/**
 * The upstream the pipeline talks to: a local HTTP server answering RIPE
 * `prefix-overview` for any resource with no related prefixes and no foreign
 * origin. It removes upstream variance from the job section; a deliberate delay
 * (`LOAD_STUB_DELAY_MS`) is how a slow upstream is exercised instead.
 */
async function startUpstreamStub(delayMs: number): Promise<StubUpstream> {
  let served = 0;
  const server = createServer((request, response) => {
    served += 1;
    const resource = new URL(
      request.url ?? "/",
      "http://127.0.0.1",
    ).searchParams.get("resource");
    const answer = () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: { resource, asns: [{ asn: 64512 }], related_prefixes: [] },
        }),
      );
    };
    if (delayMs > 0) setTimeout(answer, delayMs);
    else answer();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new LoadTestError("The local upstream stub could not bind a port.");
  return {
    url: `http://127.0.0.1:${address.port}/data/prefix-overview/data.json`,
    requests: () => served,
    close: () =>
      new Promise<void>((resolve) => {
        // Keep-alive connections from the fetch pool would otherwise hold the
        // close open until the idle timeout.
        server.closeIdleConnections();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export { loadProfiles, namedProfile };
