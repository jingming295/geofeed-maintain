// Reports every legacy conflict before anything is imported, without changing
// anything: the copy is opened read-only and PostgreSQL is never contacted.
// The JSON report is the only thing on stdout, so `npm run migration:preflight
// > report.json` is safe; a human summary goes to stderr.
import {
  legacyDatabasePath,
  readLegacyDatabase,
  LegacyDatabaseError,
  type LegacySnapshot,
} from "../src/infra/migration/legacy-sqlite";
import {
  buildPreflightReport,
  serializePreflightReport,
} from "../src/infra/migration/preflight";
import {
  ReportWriteError,
  writeReportFile,
} from "../src/infra/migration/report";

function summary(report: ReturnType<typeof buildPreflightReport>): string {
  const counts = Object.entries(report.counts)
    .map(([kind, count]) => `${kind} ${count}`)
    .join(", ");
  return `[migration] ${report.findings.length} finding(s) in ${report.source.path}: ${counts}`;
}

async function main() {
  const source = legacyDatabasePath(process.env);

  let snapshot: LegacySnapshot;
  try {
    snapshot = await readLegacyDatabase(source);
  } catch (error) {
    console.error(
      error instanceof LegacyDatabaseError
        ? error.message
        : `[migration] the legacy database could not be read: ${source}`,
    );
    process.exitCode = 1;
    return;
  }

  const report = buildPreflightReport(
    { path: source, sha256: snapshot.sha256, sidecars: snapshot.sidecars },
    snapshot,
  );
  const json = serializePreflightReport(report);

  const target = process.env.MIGRATION_REPORT_PATH?.trim();
  if (target) {
    // Writing the report over the copy would be the one write this command must
    // never make, whatever the operator configured — and a link to the copy is
    // the copy.
    try {
      await writeReportFile(target, source, json);
    } catch (error) {
      console.error(
        error instanceof ReportWriteError
          ? error.message
          : "[migration] the report could not be written to MIGRATION_REPORT_PATH; no report was produced.",
      );
      process.exitCode = 1;
      return;
    }
  }

  process.stdout.write(json);
  console.error(summary(report));
}

void main();
