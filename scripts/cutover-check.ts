// The cutover gate (FR26, Story 7.3): compare the frozen copy with the target and
// run the go-live checks, over the database and over HTTP. The JSON report is the
// only thing on stdout, so `npm run --silent cutover:check > report.json` keeps it
// alone; `CUTOVER_REPORT_PATH` writes the same bytes. The exit code is non-zero
// while any difference blocks or any check failed — the runbook's cutover step
// cannot be recorded as done on top of a non-zero gate.
import {
  CutoverError,
  runCutoverCheck,
  serializeCutoverReport,
  type CutoverReport,
} from "../src/infra/cutover/check";
import { postgresErrorMessage } from "../src/infra/db/config";
import { faultText, logLine } from "../src/infra/logging/redact";
import { legacyDatabasePath } from "../src/infra/migration/legacy-sqlite";
import {
  ReportWriteError,
  writeReportFile,
} from "../src/infra/migration/report";

/** The operator line: counts and check states only, through the redaction layer. */
function logReport(report: CutoverReport): void {
  console.error(
    logLine("cutover", report.state, {
      state: report.state,
      blocking: report.counts.blocking,
      informational: report.counts.informational,
      digest: report.source.sha256.slice(0, 12),
      importRun: report.importRun.state,
      checks: {
        login: report.checks.database.login.state,
        mfa: report.checks.database.mfa.state,
        isolation: report.checks.database.isolation.state,
        takedown: report.checks.database.takedown.state,
        public: report.checks.http.public.state,
        legacy: report.checks.http.legacy.state,
        missing: report.checks.http.missing.state,
        legacyMissing: report.checks.http.legacyMissing.state,
        withheld: report.checks.http.withheld.state,
      },
      durationMs: report.durationMs,
    }),
  );
}

async function main() {
  let report: CutoverReport;
  try {
    report = await runCutoverCheck(process.env);
  } catch (error) {
    console.error(
      logLine("cutover", "failed", {
        error: faultText(
          error instanceof CutoverError ? error : postgresErrorMessage(error),
        ),
      }),
    );
    process.exitCode = 1;
    return;
  }

  const json = serializeCutoverReport(report);
  const target = process.env.CUTOVER_REPORT_PATH?.trim();
  if (target) {
    try {
      // The same writer the migration commands use: it refuses a path that is the
      // frozen copy itself (through a symlink or a hard link too), which is the one
      // file this command must not replace — it is the input it hashes.
      await writeReportFile(target, legacyDatabasePath(process.env), json);
    } catch (error) {
      // Nothing was written to the target database, so the only thing missing is
      // the file: its bytes still go to stdout and the exit code reports the path.
      console.error(
        logLine("cutover", "report_unwritable", {
          error:
            error instanceof ReportWriteError
              ? "CUTOVER_REPORT_PATH must not be the frozen copy, or could not be written; the report is printed on stdout instead."
              : "the report could not be written to CUTOVER_REPORT_PATH; it is printed on stdout instead.",
        }),
      );
      process.stdout.write(json);
      logReport(report);
      process.exitCode = 1;
      return;
    }
  }

  process.stdout.write(json);
  logReport(report);
  if (report.state !== "succeeded") process.exitCode = 1;
}

void main();
