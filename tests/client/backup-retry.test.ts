import assert from "node:assert/strict";
import test from "node:test";
import { busyDelayMs, runRetryingBusy } from "../../src/infra/backup/retry";
import type {
  BackupFailureCode,
  BackupReport,
} from "../../src/infra/backup/snapshot";

/*
 * `busy` after downtime, when the backup and the feed GC catch up together:
 * the backup tries again, up to 3 tries 5 minutes apart, and nothing else is
 * retried. No database: the run is a stub that returns reports in turn.
 */

const report = (failure: BackupFailureCode | null): BackupReport =>
  ({
    state: failure ? "failed" : "succeeded",
    failure,
    message: failure ? `${failure} message` : null,
  }) as BackupReport;

async function drive(results: Array<BackupFailureCode | null>) {
  let runs = 0;
  const sleeps: number[] = [];
  const retries: number[] = [];
  const final = await runRetryingBusy(async () => report(results[runs++]), {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onRetry: (_, attempt) => retries.push(attempt),
  });
  return { final, runs, sleeps, retries };
}

test("busy, then the GC lets go: the second try succeeds", async () => {
  const run = await drive(["busy", null]);
  assert.equal(run.final.state, "succeeded");
  assert.equal(run.runs, 2);
  assert.deepEqual(run.sleeps, [busyDelayMs]);
  assert.equal(busyDelayMs, 300_000);
  assert.deepEqual(run.retries, [1]);
});

test("busy three times: three tries, two waits, and the run stays busy", async () => {
  const run = await drive(["busy", "busy", "busy", null]);
  assert.equal(run.final.failure, "busy");
  assert.equal(run.runs, 3);
  assert.deepEqual(run.sleeps, [busyDelayMs, busyDelayMs]);
  assert.deepEqual(run.retries, [1, 2]);
});

test("no other failure is retried, and a success runs once", async () => {
  for (const failure of [
    "dump_failed",
    "corrupt",
    "aborted",
    "expired",
    null,
  ] as const) {
    const run = await drive([failure, null]);
    assert.equal(run.final.failure, failure);
    assert.equal(run.runs, 1);
    assert.deepEqual(run.sleeps, []);
  }
  // busy, then something else: that one ends the run.
  const mixed = await drive(["busy", "corrupt", null]);
  assert.equal(mixed.final.failure, "corrupt");
  assert.equal(mixed.runs, 2);
});
