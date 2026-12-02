// Both migration commands (`migration:preflight`, `migration:import`) print their
// report on stdout and, when `MIGRATION_REPORT_PATH` is set, write the same bytes
// there. The one write neither may make is a write over the legacy copy, and a
// path comparison is not enough: a symlink or a hard link to the copy has a
// different path but the same file. So the check compares the real target and,
// once the report path exists, the file identity the filesystem reports for it.

import { realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Safe to print: fixed wording, no path, no driver message. */
export class ReportWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportWriteError";
  }
}

async function statOrNull(file: string) {
  try {
    return await stat(file);
  } catch {
    return null;
  }
}

/** The path the file really is, even when it does not exist yet. */
async function realTarget(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    const directory = await realpath(dirname(file)).catch(() => dirname(file));
    return join(directory, basename(file));
  }
}

/** Whether the report would land on the copy, through links included. */
export async function pointsAtCopy(
  reportPath: string,
  copyPath: string,
): Promise<boolean> {
  const [report, copy] = await Promise.all([
    statOrNull(reportPath),
    statOrNull(copyPath),
  ]);
  if (report && copy) return report.dev === copy.dev && report.ino === copy.ino;
  return (await realTarget(reportPath)) === (await realTarget(copyPath));
}

/**
 * Writes the report bytes, or throws `ReportWriteError`: a target that is the
 * copy, or one that cannot be written, produces no report at all. The script
 * never creates a directory of its own and never falls back to stdout only.
 */
export async function writeReportFile(
  reportPath: string,
  copyPath: string,
  json: string,
): Promise<void> {
  if (await pointsAtCopy(reportPath, copyPath))
    throw new ReportWriteError(
      "[migration] MIGRATION_REPORT_PATH must not be the legacy database; no report was written.",
    );
  try {
    await writeFile(reportPath, json, { mode: 0o600 });
  } catch {
    throw new ReportWriteError(
      "[migration] the report could not be written to MIGRATION_REPORT_PATH; no report was produced.",
    );
  }
}
