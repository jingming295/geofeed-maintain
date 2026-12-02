// The only thing that removes a version file (AD-9): inside the transaction that
// holds the barrier row, delete the file of every `deleting` version past its
// grace period, of every `staged` orphan past its lease, and of every directory no
// `feed_versions` row names at all (a crash between the write and the commit). A
// live backup means nothing is deleted and the run says it skipped. The JSON
// report goes to stdout (npm's banner precedes it — use `npm run --silent` when
// redirecting); the operator line on stderr is built by the redaction layer. A
// skipped run is not a failure.
import { GcError, runFeedGc, type GcReport } from "../src/infra/backup/collect";
import { filesystemErrorMessage } from "../src/infra/backup/storage-errors";
import { postgresErrorMessage } from "../src/infra/db/config";
import { faultText, logLine } from "../src/infra/logging/redact";

async function main() {
  let report: GcReport;
  try {
    report = await runFeedGc(process.env);
  } catch (error) {
    // A storage failure is not a database failure: "check connectivity" would send
    // the operator to the wrong place.
    console.error(
      logLine("feed-gc", "failed", {
        error: faultText(
          error instanceof GcError
            ? error
            : (filesystemErrorMessage(error) ?? postgresErrorMessage(error)),
        ),
      }),
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  console.error(
    logLine("feed-gc", report.state, {
      state: report.state,
      reason: report.reason,
      holder: report.barrier.holder,
      deleted: report.deleted.length,
      orphans: report.orphans.deleted.length,
      bytes: report.deleted.reduce((sum, item) => sum + item.bytes, 0),
      alreadyGone: report.alreadyGone,
      scanned: report.scanned,
      durationMs: report.durationMs,
    }),
  );
}

void main();
