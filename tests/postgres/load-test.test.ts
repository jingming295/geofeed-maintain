import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  distribution,
  optionalDistribution,
  percentile,
  type Distribution,
} from "../../src/infra/loadtest/measure";
import type { LoadProfile } from "../../src/infra/loadtest/profiles";
import {
  LoadTestError,
  readSamplesPerEndpoint,
  recordedDurations,
  runLoadTest,
  serializeLoadTestReport,
  type LoadTestReport,
} from "../../src/infra/loadtest/run";

const config = readPostgresConfig(process.env, "test");

// A dataset small enough for one suite but shaped exactly like a named profile:
// the same code paths, the same twenty generations, and a record that needs a
// second page (60 prefixes against the 50-row page the route defaults to).
const tiny: LoadProfile = {
  name: "tiny",
  users: 3,
  asnsPerUser: 2,
  prefixesPerRecord: 60,
  annotatedPrefixesPerJobRecord: 2,
};

/** Every distribution in the report is ordered by construction, not by luck. */
function assertMonotonic(where: string, value: Distribution) {
  assert.ok(value.count > 0, `${where} has no samples`);
  assert.ok(
    value.minMs <= value.p50Ms,
    `${where}: min ${value.minMs} > p50 ${value.p50Ms}`,
  );
  assert.ok(
    value.p50Ms <= value.p95Ms,
    `${where}: p50 ${value.p50Ms} > p95 ${value.p95Ms}`,
  );
  assert.ok(
    value.p95Ms <= value.maxMs,
    `${where}: p95 ${value.p95Ms} > max ${value.maxMs}`,
  );
}

test("PostgreSQL load test", { timeout: 180_000 }, async (t) => {
  // The percentiles are nearest rank over recorded samples: no interpolation, so
  // an even count answers with a sample that was actually taken.
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(distribution([4, 1, 3, 2]).maxMs, 4);
  assert.throws(() => distribution([]), /at least one sample/);
  assert.throws(() => percentile([1], 0), /percentile must be in/);

  // A job that was never claimed has no `started_at`. `Number(null)` is 0, so a
  // cast-first helper would have reported it as the fastest queueing sample;
  // the missing instant must leave the distribution entirely.
  assert.deepEqual(recordedDurations([null, 12.5, null]), [12.5]);
  assert.deepEqual(recordedDurations([null, "18"]), [18]);
  assert.deepEqual(recordedDurations([null]), []);
  assert.equal(optionalDistribution(recordedDurations([null])), null);
  assert.equal(
    optionalDistribution(recordedDurations([null, 7]))?.minMs,
    7,
    "a null timestamp must not become a 0 ms sample",
  );

  const report = await runLoadTest({ profile: tiny });
  const json = serializeLoadTestReport(report);

  await t.test("the report states the dataset it actually seeded", () => {
    const records = tiny.users * tiny.asnsPerUser;
    assert.equal(report.profile.name, "tiny");
    assert.equal(report.dataset.loadUsers, tiny.users);
    // The three read accounts, plus the administrator and the job account.
    assert.equal(report.dataset.users, tiny.users + 2);
    assert.equal(report.dataset.asns, records + 20);
    assert.equal(
      report.dataset.prefixes,
      records * tiny.prefixesPerRecord +
        20 * tiny.annotatedPrefixesPerJobRecord,
    );
    assert.equal(
      report.dataset.annotatedPrefixes,
      20 * tiny.annotatedPrefixesPerJobRecord,
    );
    assert.equal(report.dataset.generation.records, 20);
    assert.equal(
      report.dataset.generation.annotatedPrefixesPerRecord,
      tiny.annotatedPrefixesPerJobRecord,
    );
  });

  await t.test("the report states the resources it ran on", () => {
    assert.match(report.environment.nodeVersion, /^v\d+\./);
    assert.ok(report.environment.cpuCount >= 1);
    assert.ok(report.environment.totalMemoryBytes > 0);
    assert.match(report.environment.postgresServerVersion, /^\d+/);
    assert.match(report.environment.database, /^geofeed_test_/);
    assert.match(report.environment.postgresVersion, /^PostgreSQL \d+/);
    assert.equal(report.environment.stub.delayMs, 0);
    assert.ok(report.environment.stub.requests > 0);
    assert.equal(report.environment.stub.kind.length > 0, true);
    assert.equal(report.scope.inProcess, true);
    assert.match(report.scope.statement, /in-process/);
    assert.ok(report.scope.unmeasured.length >= 3);
  });

  await t.test("every read endpoint carries a P95 and each item count", () => {
    assert.equal(report.reads.samplesPerEndpoint, readSamplesPerEndpoint);
    const ids = report.reads.endpoints.map((endpoint) => endpoint.id);
    for (const id of [
      "asns.list",
      "prefixes.page",
      "prefixes.page2",
      "admin.users",
      "admin.resources",
      "feed.versions",
    ])
      assert.ok(ids.includes(id), `${id} was not measured`);

    for (const endpoint of report.reads.endpoints) {
      assert.equal(endpoint.samples, readSamplesPerEndpoint);
      assert.deepEqual(
        endpoint.statuses,
        Array.from({ length: readSamplesPerEndpoint }, () => 200),
      );
      assert.equal(endpoint.itemCounts.length, readSamplesPerEndpoint);
      assert.equal(endpoint.ms.count, readSamplesPerEndpoint);
      assertMonotonic(endpoint.id, endpoint.ms);
      assert.equal(endpoint.ignoresPageSize, false, endpoint.id);
      if (endpoint.limit !== null)
        for (const count of endpoint.itemCounts)
          assert.ok(
            count <= endpoint.limit,
            `${endpoint.id} returned ${count} rows for limit ${endpoint.limit}`,
          );
    }

    // The record holds 60 prefixes, so the first page is full and the second
    // page holds the remainder: a page that ignored its size could not look
    // like this.
    const first = report.reads.endpoints.find(
      (endpoint) => endpoint.id === "prefixes.page",
    );
    const second = report.reads.endpoints.find(
      (endpoint) => endpoint.id === "prefixes.page2",
    );
    assert.ok(first && second);
    assert.deepEqual(first.itemCounts, Array(20).fill(50));
    assert.deepEqual(
      second.itemCounts,
      Array(20).fill(tiny.prefixesPerRecord - 50),
    );
    assert.ok(report.reads.notes.length >= 1);
  });

  await t.test("the routes with no page size are named as unbounded", () => {
    assert.deepEqual([...report.reads.unpaginated].sort(), [
      "admin.resources",
      "asns.list",
      "feed.versions",
    ]);
    const unbounded = report.targets.notReached
      .filter((target) => target.id.startsWith("unpaged-"))
      .map((target) => target.id)
      .sort();
    assert.deepEqual(unbounded, [
      "unpaged-admin.resources",
      "unpaged-asns.list",
      "unpaged-feed.versions",
    ]);
    // The unbounded response is also the one the bottleneck section names.
    assert.equal(
      report.bottleneck.largestUnpagedResponse?.id,
      "admin.resources",
    );
  });

  await t.test(
    "twenty concurrent generations are measured from feed_jobs",
    () => {
      assert.equal(report.jobs.requested, 20);
      assert.equal(report.jobs.succeeded, 20);
      assert.equal(report.jobs.failed, 0);
      assert.equal(report.jobs.successRate, 1);
      assert.equal(report.jobs.timeoutRatio, 0);
      assert.equal(report.jobs.workerErrors, 0);
      assert.equal(report.jobs.publishedVersions, 20);
      assert.deepEqual(report.jobs.failureCodes, {});
      for (const [where, value] of [
        ["queue", report.jobs.queueMs],
        ["clickToPublish", report.jobs.clickToPublishMs],
        ["completed", report.jobs.completedMs],
      ] as const) {
        assert.ok(value, `${where} has no distribution`);
        assert.equal(value.count, 20);
        assertMonotonic(where, value);
      }
      // Every job fits the sixty-second budget the deadline allowed.
      assert.ok((report.jobs.clickToPublishMs?.maxMs ?? Infinity) < 60_000);
      assert.ok(report.bottleneck.queueShare !== null);
      assert.ok(report.bottleneck.slowestRead !== null);
      assert.ok(
        report.targets.reached.some(
          (target) => target.id === "jobs-within-budget",
        ),
      );
    },
  );

  await t.test("reached and not-reached targets stay apart", () => {
    const reached = report.targets.reached.map((target) => target.id);
    const notReached = report.targets.notReached;
    assert.deepEqual(reached.length > 0, true);
    assert.ok(reached.includes("paged-reads"));
    assert.ok(
      notReached.some((target) => target.id === "design-scale"),
      "the design scale was not listed as not reached",
    );
    for (const target of notReached)
      assert.ok(
        target.measured.length > 0,
        `${target.id} states no measurement`,
      );
    // The documented design limit is cited, and the seeded size is recorded as
    // the smaller number it is.
    const designTarget = notReached.find(
      (target) => target.id === "design-scale",
    );
    assert.match(designTarget?.statement ?? "", /5000 prefixes/);
    assert.match(designTarget?.note ?? "", /not measured/);
  });

  await t.test("the JSON report is the report", () => {
    const parsed = JSON.parse(json) as LoadTestReport;
    assert.deepEqual(parsed, report);
    assert.ok(json.endsWith("\n"));
  });

  await t.test("the scratch schema and the feed tree are gone", async () => {
    assert.match(report.scratch.schema, /^loadtest_tiny_[0-9a-f]{32}$/);
    assert.equal(report.scratch.dropped, true);
    assert.equal(report.scratch.storageRemoved, true);
    assert.ok(
      (await stat(report.scratch.storageRoot).then(
        () => true,
        () => false,
      )) === false,
    );

    const root = createPostgresPool(config);
    try {
      const schemas = await root.query<{ nspname: string }>(
        "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'loadtest_%'",
      );
      assert.deepEqual(schemas.rows, []);
    } finally {
      await root.end();
    }
  });

  await t.test("a non-test database is refused before any write", async () => {
    const env = {
      ...process.env,
      PG_TEST_DATABASE_URL:
        "postgresql://nobody:localtest@127.0.0.1:5432/geofeed_production",
    };
    await assert.rejects(runLoadTest({ profile: tiny, env }), (error) => {
      assert.ok(error instanceof LoadTestError);
      assert.match(error.message, /geofeed_test_/);
      assert.match(error.message, /No writes were attempted/);
      // No URL, user, password or database name of the refused target.
      assert.ok(!error.message.includes("localtest"));
      assert.ok(!error.message.includes("nobody"));
      assert.ok(!error.message.includes("geofeed_production"));
      return true;
    });
  });

  await t.test("a missing URL is refused before any write", async () => {
    const env = { ...process.env };
    delete env.PG_TEST_DATABASE_URL;
    await assert.rejects(runLoadTest({ profile: tiny, env }), (error) => {
      assert.ok(error instanceof LoadTestError);
      assert.match(error.message, /PG_TEST_DATABASE_URL is required/);
      assert.ok(!error.message.includes("localtest"));
      return true;
    });
  });

  await t.test("an unknown profile size is refused", async () => {
    await assert.rejects(
      runLoadTest({
        profile: { ...tiny, prefixesPerRecord: 5000 },
        env: process.env,
      }),
      (error) =>
        error instanceof LoadTestError &&
        /at most 512 prefixes per record/.test(error.message),
    );
  });
});
