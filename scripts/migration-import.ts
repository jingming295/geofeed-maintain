// Imports a read-only legacy copy into PostgreSQL once and idempotently
// (FR21/FR23). The JSON report is the only thing on stdout, so
// `npm run migration:import > report.json` is safe; a human summary goes to
// stderr. Exit 0 covers every skip the report names — only a copy, a target or a
// report that cannot be used is non-zero.
import { postgresErrorMessage } from "../src/infra/db/config";
import {
  MigrationImportError,
  runMigrationImport,
  serializeImportReport,
  type ImportReport,
} from "../src/infra/migration/import";
import {
  ReportWriteError,
  writeReportFile,
} from "../src/infra/migration/report";

function summary(report: ImportReport): string {
  const { created, existing, adopted, retired, feeds, skipped } = report.counts;
  const differences = report.differences.reduce(
    (counts, row) => ({ ...counts, [row.kind]: (counts[row.kind] ?? 0) + 1 }),
    {} as Record<string, number>,
  );
  return [
    `[migration] ${report.state} in ${report.source.path}:`,
    `created ${created.users} user(s), ${created.asns} ASN(s), ${created.prefixes} prefix(s), ${created.cities} city/cities, ${created.zipcodes} zipcode(s);`,
    `legacy feeds: ${created.feeds} version(s) imported, ${feeds.aliases} number alias(es) recorded, ${feeds.missing} missing, ${feeds.invalid} invalid;`,
    `already imported ${existing.users} user(s) and ${existing.feeds} feed(s);`,
    `adopted ${adopted.asns} ASN(s) and ${adopted.prefixes} prefix(es) already in the target;`,
    `${feeds.unchanged} feed(s) unchanged, ${feeds.republished} republished;`,
    `skipped ${skipped};`,
    `differences ${report.differences.length}${
      report.differences.length === 0
        ? ""
        : ` (${Object.entries(differences)
            .map(([kind, count]) => `${kind} ${count}`)
            .join(", ")})`
    } left in place;`,
    `retired ${retired.asns} ASN(s) and ${retired.prefixes} prefix(es) left behind.`,
  ].join(" ");
}

async function main() {
  let report: ImportReport;
  try {
    report = await runMigrationImport(process.env);
  } catch (error) {
    console.error(
      error instanceof MigrationImportError
        ? error.message
        : postgresErrorMessage(error),
    );
    process.exitCode = 1;
    return;
  }

  const json = serializeImportReport(report);
  const target = process.env.MIGRATION_REPORT_PATH?.trim();
  if (target) {
    try {
      await writeReportFile(target, report.source.path, json);
    } catch (error) {
      // The import is committed by now: withholding the report would leave the
      // operator unable to see what landed, so the bytes still go to stdout and
      // only the exit code reports the unusable path.
      console.error(
        error instanceof ReportWriteError
          ? error.message
          : "[migration] the report could not be written to MIGRATION_REPORT_PATH; no report was produced.",
      );
      process.stdout.write(json);
      console.error(summary(report));
      process.exitCode = 1;
      return;
    }
  }

  process.stdout.write(json);
  console.error(summary(report));
}

void main();
