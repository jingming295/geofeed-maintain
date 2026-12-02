import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeEmail } from "../../modules/identity/application/password";
import type { MailSender } from "../mail/smtp";

// The failure alert behind `geofeed-alert@.service`: every Geofeed unit names it
// in `OnFailure=`, systemd starts one instance per failed unit, and this mails
// `OPS_ALERT_EMAIL` that the unit failed — its name, the host, the UTC time and
// the `journalctl` command to read. Nothing the failed unit logged, no
// environment value and no secret goes into the mail: the log stays on the host,
// behind the same access as the journal itself.
//
// One alert per unit per hour. The state is one small JSON file per unit under
// the template's `StateDirectory=`; a failure inside the hour is only counted,
// and the next mail says how many were not mailed. Every way this can go wrong
// (a bad instance, no recipient, SMTP refusing) ends the run non-zero with one
// line — the alert unit has no `OnFailure=` and no `Restart=`, so it never loops.

/** What a systemd unit name may look like here; anything else is refused. */
export const alertUnitPattern = /^[A-Za-z0-9@._:-]+$/;

/** At most one mail per unit inside this window. */
export const alertWindowMs = 60 * 60 * 1000;

export type AlertFailureCode =
  "bad_unit" | "no_recipient" | "config" | "state" | "send_failed";

/** Fixed wording only: never the recipient, an SMTP reply or a path's contents. */
export class AlertError extends Error {
  constructor(
    readonly code: AlertFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "AlertError";
  }
}

/** The instance (`%i`) as a unit name, or a refusal. */
export function alertUnit(instance: unknown): string {
  if (
    typeof instance !== "string" ||
    instance.length > 255 ||
    !alertUnitPattern.test(instance)
  )
    throw new AlertError(
      "bad_unit",
      "The instance is not a unit name; no alert was sent.",
    );
  return instance;
}

/** The one recipient, checked the way the app checks an address. */
export function alertRecipient(
  env: Record<string, string | undefined>,
): string {
  if (!env.OPS_ALERT_EMAIL?.trim())
    throw new AlertError(
      "no_recipient",
      "OPS_ALERT_EMAIL is not set; no alert was sent.",
    );
  try {
    return normalizeEmail(env.OPS_ALERT_EMAIL);
  } catch {
    throw new AlertError(
      "no_recipient",
      "OPS_ALERT_EMAIL is not an email address; no alert was sent.",
    );
  }
}

/** The host as it goes into the mail: a hostname's characters, or a fixed word. */
export function alertHost(hostname: string): string {
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})$/.test(hostname)
    ? hostname
    : "unknown host";
}

export type ThrottleState = {
  /** When the last mail for this unit went out, in UTC. */
  lastSentAt: string | null;
  /** Failures since then that were not mailed. */
  suppressed: number;
  /** When the first of those happened; null when there are none. */
  firstSuppressedAt: string | null;
};

/** Mail now, or count it: one mail per unit per window. */
export function throttleDecision(
  state: ThrottleState | null,
  now: Date,
): "send" | "suppress" {
  const last = state?.lastSentAt ? Date.parse(state.lastSentAt) : Number.NaN;
  if (Number.isNaN(last)) return "send";
  const elapsed = now.getTime() - last;
  // A clock that went backwards must not silence a unit for good.
  return elapsed >= 0 && elapsed < alertWindowMs ? "suppress" : "send";
}

const stateFile = (directory: string, unit: string) =>
  join(directory, `${unit}.json`);

/** A missing or unreadable state file is no state: the alert goes out. */
export async function readThrottle(
  directory: string,
  unit: string,
): Promise<ThrottleState | null> {
  try {
    const parsed = JSON.parse(
      await readFile(stateFile(directory, unit), "utf8"),
    ) as Partial<ThrottleState>;
    const count = parsed.suppressed;
    return {
      lastSentAt:
        typeof parsed.lastSentAt === "string" ? parsed.lastSentAt : null,
      suppressed:
        typeof count === "number" && Number.isSafeInteger(count) && count > 0
          ? count
          : 0,
      firstSuppressedAt:
        typeof parsed.firstSuppressedAt === "string"
          ? parsed.firstSuppressedAt
          : null,
    };
  } catch {
    return null;
  }
}

export async function writeThrottle(
  directory: string,
  unit: string,
  state: ThrottleState,
): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = stateFile(directory, unit);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await rename(temporary, target);
  } catch {
    throw new AlertError(
      "state",
      "The alert state could not be written to the state directory.",
    );
  }
}

/** `2026-11-26 09:00:00`: what `journalctl --since` reads, with ` UTC` after it. */
function journalTime(at: Date): string {
  return at.toISOString().slice(0, 19).replace("T", " ");
}

/** The mail: unit, host, UTC time, the command to read, and what was not mailed. */
export function alertMessage(input: {
  unit: string;
  host: string;
  at: Date;
  suppressed: number;
  /** The first failure this mail reports as not mailed, when there is one. */
  firstSuppressedAt?: Date | null;
}): { subject: string; text: string } {
  const at = `${input.at.toISOString().slice(0, 19)}Z`;
  // From an hour before the earliest failure this mail reports: a failed run
  // can have logged for a while before it failed, and the suppressed ones
  // happened before this one.
  const earliest =
    input.suppressed > 0 &&
    input.firstSuppressedAt &&
    !Number.isNaN(input.firstSuppressedAt.getTime()) &&
    input.firstSuppressedAt < input.at
      ? input.firstSuppressedAt
      : input.at;
  const since = journalTime(new Date(earliest.getTime() - alertWindowMs));
  const lines = [
    `${input.unit} failed on ${input.host} at ${at} (UTC).`,
    "",
    "Read its log on the host:",
    "",
    `  journalctl -u ${input.unit} --since "${since} UTC" --no-pager`,
    "",
  ];
  if (input.suppressed > 0)
    lines.push(
      input.suppressed === 1
        ? "1 earlier failure of this unit since the last alert was not mailed (one alert per unit per hour)."
        : `${input.suppressed} earlier failures of this unit since the last alert were not mailed (one alert per unit per hour).`,
      "",
    );
  lines.push("This mail carries no log text. Sent by geofeed-alert@.service.");
  return {
    subject: `Geofeed: ${input.unit} failed on ${input.host}`,
    text: `${lines.join("\n")}\n`,
  };
}

export type AlertOutcome = {
  unit: string;
  state: "sent" | "suppressed";
  /** Sent: failures the mail reported as not mailed. Suppressed: the count now. */
  suppressed: number;
};

/**
 * One alert run. The sender is built only after the unit and the recipient are
 * known to be good, so a bad instance or a missing recipient never reads the
 * SMTP settings. A failed send is counted like a suppressed one, so the next
 * mail that does go out still accounts for it.
 */
export async function runAlert(options: {
  instance: unknown;
  env: Record<string, string | undefined>;
  stateDirectory: string | undefined;
  host: string;
  now: Date;
  sender: (env: Record<string, string | undefined>) => MailSender;
}): Promise<AlertOutcome> {
  const unit = alertUnit(options.instance);
  const to = alertRecipient(options.env);
  // systemd may hand over several directories, colon-separated; ours is one.
  const directory = options.stateDirectory?.split(":")[0];
  if (!directory)
    throw new AlertError(
      "state",
      "STATE_DIRECTORY is not set; run it as geofeed-alert@<unit>.service.",
    );
  const state = await readThrottle(directory, unit);
  const suppressed = state?.suppressed ?? 0;
  const firstSuppressedAt =
    suppressed > 0 ? (state?.firstSuppressedAt ?? null) : null;
  // This failure counted as not mailed: the first one keeps its time.
  const counted: ThrottleState = {
    lastSentAt: state?.lastSentAt ?? null,
    suppressed: suppressed + 1,
    firstSuppressedAt: firstSuppressedAt ?? options.now.toISOString(),
  };

  if (throttleDecision(state, options.now) === "suppress") {
    await writeThrottle(directory, unit, counted);
    return { unit, state: "suppressed", suppressed: suppressed + 1 };
  }

  let send: MailSender;
  try {
    send = options.sender(options.env);
  } catch {
    throw new AlertError(
      "config",
      "The SMTP settings (IDENTITY_SMTP_*) are missing or invalid; no alert was sent.",
    );
  }
  const message = alertMessage({
    unit,
    host: alertHost(options.host),
    at: options.now,
    suppressed,
    firstSuppressedAt: firstSuppressedAt ? new Date(firstSuppressedAt) : null,
  });
  try {
    await send({
      to,
      ...message,
      messageId: `<alert-${randomUUID()}@geofeed-maintain>`,
    });
  } catch {
    await writeThrottle(directory, unit, counted).catch(() => undefined);
    throw new AlertError(
      "send_failed",
      "SMTP did not accept the alert; it was counted for the next one.",
    );
  }
  await writeThrottle(directory, unit, {
    lastSentAt: options.now.toISOString(),
    suppressed: 0,
    firstSuppressedAt: null,
  });
  return { unit, state: "sent", suppressed };
}
