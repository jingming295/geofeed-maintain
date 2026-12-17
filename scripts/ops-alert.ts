// Failure alert script for a systemd `OnFailure=` template unit
// (`geofeed-alert@<failed unit>.service`), invoked with the failed unit's name
// as the only argument (`%i`). It mails OPS_ALERT_EMAIL through the host's own
// SMTP settings (IDENTITY_SMTP_*, not the ones saved on the Settings page: an
// alert must go out with the database down): the unit, the host, the UTC time
// and the journalctl command, never log text. One mail per unit per hour; the
// throttle state lives in STATE_DIRECTORY. Exit 0 when the mail went out or was
// counted; otherwise one redacted line on stderr and exit 1. Can be bundled
// into `worker/ops-alert.mjs` via `npm run build:worker`.
import { hostname } from "node:os";
import { logLine } from "../src/infra/logging/redact";
import { createSmtpSender, readSmtpConfig } from "../src/infra/mail/smtp";
import { AlertError, alertUnit, runAlert } from "../src/infra/ops/alert";

async function main() {
  const instance = process.argv[2];
  try {
    const outcome = await runAlert({
      instance,
      env: process.env,
      stateDirectory: process.env.STATE_DIRECTORY,
      host: hostname(),
      now: new Date(),
      sender: (env) => createSmtpSender(readSmtpConfig(env)),
    });
    console.error(
      logLine("alert", outcome.state, {
        unit: outcome.unit,
        suppressed: outcome.suppressed,
      }),
    );
  } catch (error) {
    // The raw instance is only echoed once it is known to be a unit name.
    let unit: string | null = null;
    try {
      unit = alertUnit(instance);
    } catch {
      // Not a unit name: the line says only that the run failed.
    }
    console.error(
      logLine("alert", "failed", {
        ...(unit ? { unit } : {}),
        error:
          error instanceof AlertError
            ? error.message
            : "The alert stopped unexpectedly; no alert was sent.",
      }),
    );
    process.exitCode = 1;
  }
}

void main();
