import { loopAccountCleanup } from "../src/infra/db/account-cleanup";
import { createPostgresPool } from "../src/infra/db/client";
import { readPostgresConfig } from "../src/infra/db/config";
import { PostgresFeedQueue } from "../src/infra/db/feed-jobs";
import { PostgresFeedSource } from "../src/infra/db/feed-source";
import {
  PostgresPrefixOverviews,
  RecordingPrefixLookup,
} from "../src/infra/db/prefix-overviews";
import { FileFeedStore } from "../src/infra/feed-store/file-store";
import { feedStorageRoot } from "../src/infra/feed-store/root";
import { faultText, logLine } from "../src/infra/logging/redact";
import { readRipeSourceApp, ripeGate } from "../src/infra/ripe/gate";
import {
  RipePrefixOverview,
  defaultRipeOverviewUrl,
} from "../src/infra/ripe/prefix-overview";
import {
  LegacyFeedGenerator,
  runOneFeedJob,
} from "../src/modules/publication/application/generate";
import {
  feedJobBudgetMs,
  feedJobLeaseMs,
} from "../src/modules/publication/domain/job";

function integer(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer in ${min}..${max}.`);
  return value;
}

/**
 * The immutable version root comes from the shared resolver, the same one the
 * read path uses: `@/server/config` is `server-only` and cannot be loaded by a
 * plain Node entry point, so computing the fallback here would be a second copy
 * of the rule that only looks right until one side changes.
 *
 * The lease is the run's own heartbeat: it is renewed while the job runs (see
 * `runClaimedFeedJob`), so a killed worker's job becomes claimable again about
 * one renewal interval later — long before its deadline — and the `attempts`
 * fence still lets exactly one of the two attempts publish.
 */
async function main() {
  const pool = createPostgresPool(readPostgresConfig());
  // One job per run: a click must not wait behind another record's generation,
  // and the deadline belongs to one job, so the worker never batches.
  const dependencies = {
    queue: new PostgresFeedQueue(pool, {
      leaseMs: integer(
        process.env,
        "FEED_JOB_LEASE_MS",
        feedJobLeaseMs,
        1_000,
        // The budget is the ceiling: a lease longer than it would be no lease
        // at all, so the rule lives in one place.
        feedJobBudgetMs,
      ),
    }),
    source: new PostgresFeedSource(pool),
    generator: new LegacyFeedGenerator(),
    // Every answer is kept for the page's preview, which never calls RIPE.
    lookup: new RecordingPrefixLookup(
      new RipePrefixOverview({
        url: defaultRipeOverviewUrl,
        timeoutMs: integer(
          process.env,
          "RIPE_TIMEOUT_MS",
          15_000,
          100,
          120_000,
        ),
        maxRetry: integer(process.env, "RIPE_MAX_RETRY", 3, 1, 5),
        // Shared by every run of the loop: the jobs' own read-ahead is wider.
        gate: ripeGate("worker"),
        sourceApp: readRipeSourceApp(),
      }),
      new PostgresPrefixOverviews(pool),
    ),
    files: new FileFeedStore(feedStorageRoot(process.env)),
  };

  // One allowlisted line: the outcome's own fields plus the queue's shape.
  async function runOne(logIdle: boolean): Promise<void> {
    const outcome = await runOneFeedJob(dependencies);
    if (outcome.state === "idle" && !logIdle) return;
    const states = await pool.query(
      "SELECT state, count(*)::int AS count FROM feed_jobs GROUP BY state ORDER BY state",
    );
    console.log(
      logLine("feed-worker", outcome.state, {
        state: outcome.state,
        ...("failureCode" in outcome
          ? { failureCode: outcome.failureCode }
          : {}),
        ...("versionId" in outcome ? { versionId: outcome.versionId } : {}),
        states: states.rows,
      }),
    );
  }

  /*
   * `--loop` is the supervised form: the
   * same one-job runs, started on a short tick instead of by a scheduler. Runs
   * overlap up to a small limit, for the reason above: a click must not wait
   * behind another record's 60 seconds. SIGTERM stops new runs and lets the
   * ones in flight finish.
   *
   * The clean-up of stale accounts lives here too, because this process always
   * runs. It has its own loop and its own connection, so however badly it goes
   * no publish waits for it. That goes for the next process as well, which takes
   * the publishes: SIGTERM lets the clean-up finish the account it is at, but no
   * longer than 5 seconds after the last job. A run stuck at a lock or at a slow
   * statement then ends with the process and leaves no line of its own.
   * PostgreSQL rolls its open erase back, so the account stays whole and the
   * next process begins with it.
   */
  async function loop(): Promise<void> {
    const limit = integer(process.env, "FEED_WORKER_CONCURRENCY", 3, 1, 16);
    const tickMs = integer(
      process.env,
      "FEED_WORKER_TICK_MS",
      1_500,
      100,
      60_000,
    );
    const running = new Set<Promise<void>>();
    const stopping = new AbortController();
    let wake = () => {};
    const stop = () => {
      stopping.abort();
      wake();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    console.log(logLine("feed-worker", "started", { state: "started" }));
    const cleanupPool = createPostgresPool(readPostgresConfig(), { max: 1 });
    const cleaning = loopAccountCleanup(cleanupPool, {
      signal: stopping.signal,
      log: (line) => console.log(line),
    }).finally(() => cleanupPool.end());
    while (!stopping.signal.aborted) {
      if (running.size < limit) {
        const run: Promise<void> = runOne(false)
          .catch((error) => {
            // One failed run is not the worker's end: its job's lease expires
            // and the next tick can claim it again.
            console.error(
              logLine("feed-worker", "failed", { error: faultText(error) }),
            );
          })
          .finally(() => {
            running.delete(run);
          });
        running.add(run);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, tickMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    await Promise.all(running);
    setTimeout(() => process.exit(), 5_000).unref();
    await cleaning;
  }

  try {
    if (process.argv.includes("--loop")) await loop();
    else await runOne(true);
  } finally {
    await pool.end();
  }
}
main().catch((error) => {
  // The message is scrubbed by the layer: a fault that carries a secret is
  // reported as a marker, not as the value that broke it.
  console.error(logLine("feed-worker", "failed", { error: faultText(error) }));
  process.exitCode = 1;
});
