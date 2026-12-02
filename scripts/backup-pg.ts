// Takes the GC barrier, dumps PostgreSQL, copies the version files that dump
// serves and publishes a manifest-verified directory (FR24/AD-16). stdout carries
// the JSON report, but npm's own two-line banner goes to stdout first, so a
// redirect needs `npm run --silent backup:pg > report.json` (or `npx tsx
// scripts/backup-pg.ts > report.json`); a human summary goes to stderr, built by
// the one redaction layer. After a published, successful run it prunes to the
// newest `BACKUP_KEEP` published backups (default 14, 0 = never); a failed run
// prunes nothing. A `busy` run (the barrier was taken, nothing was read) is
// tried again, up to 3 tries 5 minutes apart; no other failure is. Exit 0 only for a published, successful run whose pruning
// also went through. Can also be run bundled (`worker/backup-pg.mjs`) via `npm run build:worker`.
import {
  pruneAfterBackup,
  readBackupKeep,
  type PruneReport,
} from "../src/infra/backup/prune";
import { busyTries, runRetryingBusy } from "../src/infra/backup/retry";
import {
  BackupError,
  runBackup,
  type BackupReport,
} from "../src/infra/backup/snapshot";
import { postgresErrorMessage } from "../src/infra/db/config";
import { faultText, logLine } from "../src/infra/logging/redact";

/** The operator line: allowlisted fields only, through the redaction layer. */
function logReport(report: BackupReport, prune: PruneReport | null): void {
  const error = report.message ?? prune?.error;
  console.error(
    logLine("backup", report.state, {
      state: report.state,
      failure: report.failure,
      directory: report.directory,
      counts: report.counts,
      createdAt: report.manifest?.createdAt ?? report.startedAt,
      durationMs: report.durationMs,
      ...(prune
        ? {
            prune: {
              keep: prune.keep,
              deleted: prune.deleted.length,
              kept: prune.kept,
            },
          }
        : {}),
      ...(error ? { error } : {}),
    }),
  );
}

async function main() {
  let report: BackupReport;
  let keep: number;
  try {
    // Before the run: a bad BACKUP_KEEP is a configuration error, not a backup
    // that succeeds and then cannot be pruned.
    keep = readBackupKeep(process.env);
    report = await runRetryingBusy(() => runBackup(process.env), {
      onRetry: (busy, attempt) =>
        console.error(
          logLine("backup", "retrying", {
            state: busy.state,
            failure: busy.failure,
            attempt,
            of: busyTries,
            ...(busy.message ? { error: busy.message } : {}),
          }),
        ),
    });
  } catch (error) {
    // Only configuration failures reach here; the run reports everything else.
    console.error(
      logLine("backup", "failed", {
        error: faultText(
          error instanceof BackupError ? error : postgresErrorMessage(error),
        ),
      }),
    );
    process.exitCode = 1;
    return;
  }

  const pruned = await pruneAfterBackup(report, keep);
  process.stdout.write(
    `${JSON.stringify({ ...report, prune: pruned }, null, 2)}\n`,
  );
  logReport(report, pruned);
  if (report.state !== "succeeded" || pruned?.error) process.exitCode = 1;
}

void main();
