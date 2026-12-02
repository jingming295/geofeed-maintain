// One repeatable load test over one named dataset (FR26/NFR1). The JSON report
// goes to stdout and a human summary to stderr, so `LOAD_REPORT_PATH` is the way
// to keep the JSON alone (`npm` prints its own banner on stdout, so redirecting
// stdout to a file keeps the banner too). Configuration is read before anything
// is created: a missing `PG_TEST_DATABASE_URL`, a database that is not
// `geofeed_test_*` or an unknown `LOAD_PROFILE` exits non-zero with no write.
import { writeFile } from "node:fs/promises";
import {
  PostgresConfigError,
  postgresErrorMessage,
} from "../src/infra/db/config";
import {
  LoadTestError,
  loadProfiles,
  loadTestSummary,
  namedProfile,
  runLoadTest,
  serializeLoadTestReport,
} from "../src/infra/loadtest/run";

async function main() {
  const profileName = process.env.LOAD_PROFILE?.trim() || "typical";
  const profile = namedProfile(profileName);
  if (!profile) {
    console.error(
      `[load-test] LOAD_PROFILE must be one of ${Object.keys(loadProfiles).join(", ")}; no run was started.`,
    );
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = await runLoadTest({
      profile,
      progress: (message) => console.error(`[load-test] ${message}`),
    });
  } catch (error) {
    console.error(
      error instanceof LoadTestError || error instanceof PostgresConfigError
        ? error.message
        : postgresErrorMessage(error),
    );
    process.exitCode = 1;
    return;
  }

  const json = serializeLoadTestReport(report);
  const target = process.env.LOAD_REPORT_PATH?.trim();
  if (target) {
    try {
      await writeFile(target, json, { mode: 0o600 });
    } catch {
      // The measurements are already taken; withholding them would leave the
      // operator unable to see what was measured, so the bytes still go to
      // stdout and only the exit code reports the unusable path.
      console.error(
        "[load-test] the report could not be written to LOAD_REPORT_PATH; no report file was produced.",
      );
      process.stdout.write(json);
      console.error(loadTestSummary(report));
      process.exitCode = 1;
      return;
    }
  }

  process.stdout.write(json);
  console.error(loadTestSummary(report));
}

void main();
