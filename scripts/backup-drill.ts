// Restores one published backup into a scratch database and proves what a
// restore has to preserve (FR24). The JSON report is the only thing this command
// writes to stdout, after npm's own two-line banner, so redirect it with
// `npm run --silent backup:drill > report.json` (or `npx tsx
// scripts/backup-drill.ts`). `BACKUP_DRILL_REPORT_PATH` writes the same bytes
// beside it. It records the measured duration and the dump's own timestamp —
// never an RPO/RTO promise — and exits 0 only when every check it ran passed.
import { writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  DrillError,
  runBackupDrill,
  type DrillReport,
} from "../src/infra/backup/drill";
import { filesystemErrorMessage } from "../src/infra/backup/storage-errors";
import { postgresErrorMessage } from "../src/infra/db/config";
import { faultText, logLine } from "../src/infra/logging/redact";

/** Whether `target` is the directory itself or anything inside it. */
function isInside(target: string, directory: string): boolean {
  const path = relative(directory, target);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** The operator line: counts only, through the one redaction layer. */
function logReport(result: DrillReport): void {
  console.error(
    logLine("backup-drill", result.state, {
      state: result.state,
      failure: result.failure,
      runId: result.backup.runId,
      pointInTime: result.backup.pointInTime,
      checks: {
        manifest: result.checks.manifest.state,
        login: result.checks.login.state,
        mfa: result.checks.mfa.state,
        identity: result.checks.identity.differs,
        ownership: result.checks.ownership.orphans,
        ownerMismatch: result.checks.ownership.ownerMismatch,
        takedown: result.checks.takedown.served,
        pointer: result.checks.pointer.verified,
        access: result.checks.access.state,
      },
      restore: {
        files: result.restore.files,
        dropped: result.restore.dropped,
        storageRemoved: result.restore.storageRemoved,
      },
      durationMs: result.durationMs,
      ...(result.message ? { error: result.message } : {}),
    }),
  );
}

async function main() {
  const argument = process.argv[2]?.trim();
  const requested = argument || process.env.BACKUP_DRILL_DIR?.trim();
  const target = process.env.BACKUP_DRILL_REPORT_PATH?.trim();

  // The backup is the input: a report path inside it could overwrite the manifest
  // or the dump the drill is about to verify. Refused before anything runs, the
  // way the migration commands refuse to write over their own copy.
  if (target && requested) {
    if (isInside(resolve(target), resolve(requested))) {
      console.error(
        logLine("backup-drill", "refused", {
          error:
            "BACKUP_DRILL_REPORT_PATH must not be inside the drilled backup directory; no report was written.",
        }),
      );
      process.exitCode = 1;
      return;
    }
  }

  let reportResult: DrillReport;
  try {
    reportResult = await runBackupDrill(
      process.env,
      argument ? { directory: argument } : {},
    );
  } catch (error) {
    console.error(
      logLine("backup-drill", "failed", {
        error: faultText(
          error instanceof DrillError
            ? error
            : (filesystemErrorMessage(error) ?? postgresErrorMessage(error)),
        ),
      }),
    );
    process.exitCode = 1;
    return;
  }

  const json = `${JSON.stringify(reportResult, null, 2)}\n`;
  if (target) {
    try {
      await writeFile(target, json, { mode: 0o600 });
    } catch {
      // The drill itself did run: the report is the only thing that is missing,
      // so its bytes still go to stdout and the exit code carries the failure.
      console.error(
        logLine("backup-drill", "report_unwritable", {
          error:
            "the report could not be written to BACKUP_DRILL_REPORT_PATH; it is printed on stdout instead.",
        }),
      );
      process.stdout.write(json);
      logReport(reportResult);
      process.exitCode = 1;
      return;
    }
  }
  process.stdout.write(json);
  logReport(reportResult);
  if (reportResult.state !== "succeeded") process.exitCode = 1;
}

void main();
