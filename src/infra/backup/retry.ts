import { setTimeout as sleepFor } from "node:timers/promises";
import type { BackupReport } from "./snapshot";

// A backup that finds the barrier taken reads nothing and records no run, so it
// is safe to try again. That happens when the daily backup and the feed GC both
// catch up at once after downtime (both timers are `Persistent=true`): the GC
// holds the barrier row while it deletes, and the backup reports `busy`. Only
// `busy` is retried — every other failure is final for this run.

/** Three tries in all, five minutes apart: well inside the unit's 90 minutes. */
export const busyTries = 3;
export const busyDelayMs = 5 * 60 * 1000;

export async function runRetryingBusy(
  run: () => Promise<BackupReport>,
  options: {
    tries?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<unknown>;
    /** Told about each `busy` result that will be tried again. */
    onRetry?: (report: BackupReport, attempt: number) => void;
  } = {},
): Promise<BackupReport> {
  const tries = options.tries ?? busyTries;
  const delayMs = options.delayMs ?? busyDelayMs;
  const sleep = options.sleep ?? sleepFor;
  for (let attempt = 1; ; attempt += 1) {
    const report = await run();
    if (report.failure !== "busy" || attempt >= tries) return report;
    options.onRetry?.(report, attempt);
    await sleep(delayMs);
  }
}
