import "server-only";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/identity/runtime";
import { healthReport, schemaStatus } from "@/infra/db/health";
import { faultText, logLine } from "@/infra/logging/redact";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Up only when the server config is valid, PostgreSQL answers on the app's own
 * pool and its schema is at least as new as the newest migration this build
 * was built with. The deploy rolls back on a non-200 here, so a build with a
 * bad `SESSION_SECRET` or one that needs an unapplied migration never stays
 * live.
 */
export async function GET() {
  // `getPool()` sits inside the probe: a pool that can't be built (bad config)
  // is a database that is down, not an unhandled error.
  const report = await healthReport(
    () => schemaStatus(getPool()),
    () => Math.round(process.uptime()),
    () => {
      getConfig();
    },
  );
  // Only the allowlisted fields go to the log; `ok` would print as the marker.
  const { uptime } = report.body;
  if (report.event === "config_invalid") {
    // No message text: the config error names what is wrong with a secret.
    console.error(
      logLine("health", "config_invalid", { config: "invalid", uptime }),
    );
  } else if (report.event === "db_check_failed") {
    // The reason is a scrubbed message, never the driver's own text: a failed
    // connection is exactly the fault that tends to carry a credential.
    console.error(
      logLine("health", "db_check_failed", {
        db: "down",
        uptime,
        error: faultText(report.error),
      }),
    );
  } else if (report.event === "schema_behind") {
    console.error(
      logLine("health", "schema_behind", {
        db: "up",
        schema: "behind",
        uptime,
      }),
    );
  }
  return Response.json(report.body, {
    status: report.status,
    // Red-team E1-F2: every endpoint is uncacheable, the probe included — a
    // cached "up" could mask an outage behind a proxy that kept the answer.
    headers: { "cache-control": "no-store" },
  });
}
