import type { ApiCall } from "@/lib/client/api";
import {
  usualPort,
  type EmailSettings,
  type SavedEmailSettings,
  type SettingsProblem,
  type SmtpMode,
  type TestResult,
} from "@/modules/settings/domain/email";
import {
  tooManyAttemptsMessage,
  tryAgainIn,
} from "@/modules/shared/retry-after";
import { utcMinute } from "@/modules/shared/utc-time";

/*
 * Ticket 9: every word `/admin/settings` can say, and how it reads the server's
 * answers (DESIGN.md "Components · Settings page"). Pure, so the words can be
 * checked against the design contract without a browser; the page draws them.
 */

/**
 * One line of the page: what happened, in ink, then what to do about it, in
 * ink-secondary. Only good news carries the success tick.
 */
export type Line = { said?: string; then?: string; good?: boolean };

/** The inputs by name: the domain's fields, and the two that are not saved. */
export type FieldName =
  "host" | "port" | "username" | "password" | "from" | "to" | "currentPassword";

/** The form as typed. */
export type EmailForm = {
  host: string;
  port: string;
  mode: SmtpMode;
  username: string;
  password: string;
  from: string;
};

/* ---- what is saved ---- */

/**
 * Whether the site can send with what is saved. A password it can no longer
 * read (its mail key is gone) counts as nothing saved, except that the other
 * fields come back filled in.
 */
export const isSetUp = (saved: SavedEmailSettings | null): boolean =>
  saved !== null && saved.passwordReadable;

/** The server a blank password may be kept for, or null when none can be. */
export const keepsPasswordFor = (
  saved: SavedEmailSettings | null,
): string | null => (saved && saved.passwordReadable ? saved.host : null);

/** The page's sentence and its note. */
export const settingsHeadline = (saved: SavedEmailSettings | null) =>
  isSetUp(saved)
    ? siteSettings
    : {
        title: "This site can't send email yet.",
        note: "Sign-up and password reset emails wait until you set it up.",
      };

/** The same sentence over a page whose settings could not be read. */
export const siteSettings = {
  title: "Site settings.",
  note: "They apply to everyone who uses this site.",
};
export const settingsReadFailed =
  "Couldn't load the settings. Reload to try again.";

/* ---- the form ---- */

/** The form to start from: what is saved, or TLS and its port and the rest empty. */
export const formFor = (saved: SavedEmailSettings | null): EmailForm =>
  saved
    ? {
        host: saved.host,
        port: String(saved.port),
        mode: saved.mode,
        username: saved.username,
        password: "",
        from: saved.from,
      }
    : {
        host: "",
        port: String(usualPort.tls),
        mode: "tls",
        username: "",
        password: "",
        from: "",
      };

/** Another encryption: a usual port, or none, follows it; any other stays. */
export function withMode(form: EmailForm, mode: SmtpMode): EmailForm {
  const port = form.port.trim();
  const follows =
    port === "" || Object.values(usualPort).some((each) => `${each}` === port);
  return { ...form, mode, port: follows ? `${usualPort[mode]}` : form.port };
}

/** Whether a save would leave everything as it is. */
export const changesNothing = (
  values: EmailSettings,
  saved: SavedEmailSettings | null,
): boolean =>
  saved !== null &&
  values.password === null &&
  values.host === saved.host &&
  values.port === saved.port &&
  values.mode === saved.mode &&
  values.username === saved.username &&
  values.from === saved.from;

export const modeNames: Record<SmtpMode, string> = {
  tls: "TLS",
  starttls: "STARTTLS",
};
export const modeNotes: Record<SmtpMode, string> = {
  tls: "Encrypted from the start, usually port 465.",
  starttls: "Encrypted right after connecting, usually port 587.",
};

/** What the inputs show while empty; nothing is suggested once set up. */
export function placeholders(
  form: EmailForm,
  saved: SavedEmailSettings | null,
) {
  const keptFor = keepsPasswordFor(saved);
  return keptFor === null
    ? { host: "smtp.example.com", password: "", from: "noreply@example.com" }
    : {
        host: "",
        password:
          form.host.trim().toLowerCase() === keptFor
            ? "Leave blank to keep the saved one"
            : "The new server's password",
        from: "",
      };
}

/** The line at the card's foot. */
export function footNote(
  saved: SavedEmailSettings | null,
  editing: boolean,
): string {
  if (!saved || !isSetUp(saved))
    return "Saving asks for your sign-in password.";
  if (editing) return "The old settings stay in use until you save.";
  const by = saved.changedBy ? ` by ${saved.changedBy}` : "";
  return `Changed ${utcMinute(new Date(saved.changedAt))} UTC${by}.`;
}

/* ---- what is wrong with a field ---- */

// By field and reason, as the shared check and the server name them.
const problemTexts: Record<
  string,
  (host: string, savedHost: string) => string
> = {
  "host invalid": () => "Enter the SMTP server, like smtp.example.com.",
  "port invalid": () => "Enter a port from 1 to 65535.",
  "port tls_587": () =>
    "TLS doesn't use port 587. Use 465, or switch to STARTTLS.",
  "port starttls_465": () =>
    "STARTTLS doesn't use port 465. Use 587, or switch to TLS.",
  "username missing": () => "Enter the username.",
  "password missing": () => "Enter the SMTP password.",
  "password new_server": (host, savedHost) =>
    `Enter the password for ${host}. The saved one is only ever sent to ${savedHost}.`,
  "from invalid": () =>
    "Enter the full address emails come from, like noreply@example.com.",
  "to invalid": () => "Enter the full address to send the test to.",
  "currentPassword missing": () => "Enter your sign-in password.",
};

/**
 * The sentence for one refused field, or null for a refusal the page has no
 * field for. `host` is the server as typed, `savedHost` the one whose password
 * is saved.
 */
export function problemText(
  { field, reason }: { field: string; reason: string } | SettingsProblem,
  host: string,
  savedHost: string | null,
): { field: FieldName; text: string } | null {
  const key = `${field} ${reason}`;
  return Object.hasOwn(problemTexts, key)
    ? {
        field: field as FieldName,
        text: problemTexts[key](host.trim().toLowerCase(), savedHost ?? ""),
      }
    : null;
}

/* ---- the test ---- */

export const testNote = (editing: boolean): Line => ({
  then: editing
    ? "Uses what is filled in above. Nothing is saved."
    : "Uses the settings above.",
});

export const contacting = (host: string): Line => ({
  then: `Contacting ${host}. This can take up to 30 seconds.`,
});

/** What one test came to, for the values it was sent with. */
export function testLine(
  result: TestResult,
  {
    host,
    port,
    from,
    to,
  }: { host: string; port: number; from: string; to: string },
): Line {
  switch (result) {
    case "accepted":
      return {
        said: `${host} accepted it.`,
        then: `Check that it arrived at ${to}.`,
        good: true,
      };
    case "unreachable":
      return {
        said: `Couldn't reach ${host} on port ${port}.`,
        then: "Nothing was sent. Check the server and port.",
      };
    case "encryption":
      return {
        said: `Couldn't set up an encrypted connection to ${host}.`,
        then: "Nothing was sent. Check the server, encryption and port.",
      };
    case "login":
      return {
        said: `${host} refused the username or password.`,
        then: "Nothing was sent. Check both and try again.",
      };
    case "sender":
      return {
        said: `${host} refused ${from} as the sender.`,
        then: "Nothing was sent. Check the From address.",
      };
    case "recipient":
      return {
        said: `${host} refused ${to} as the recipient.`,
        then: "Nothing was sent. Try another address.",
      };
    case "rejected":
      return {
        said: `${host} didn't accept the email.`,
        then: "Nothing was sent. Your email provider can say why.",
      };
    case "unknown":
      return {
        said: "Couldn't tell whether the test was sent.",
        then: `Check ${to}, or try again.`,
      };
  }
}

export const testLimited = (retryAfter?: string | null): Line => ({
  said: "Too many test emails.",
  then: tryAgainIn(retryAfter),
});

export const testFailed: Line = {
  said: "Couldn't send the test.",
  then: "Nothing was sent. Try again.",
};

/* ---- the review and the save ---- */

/** How the last test of exactly these settings went, if one gave an answer. */
export type Tested = "accepted" | "failed" | null;

export const testedNote = (tested: Tested): Line =>
  tested === "accepted"
    ? { then: "A test with these settings was accepted.", good: true }
    : {
        then: tested
          ? "The last test with these settings failed."
          : "Not tested with these settings.",
      };

export const newPasswordNote = (saved: SavedEmailSettings | null) =>
  saved ? "Replaced with the one you typed" : "The one you typed";

export const reviewNote = (host: string) =>
  `Sign-up and password reset emails will go out through ${host}.`;

export const nothingChanged: Line = { then: "You haven't changed anything." };

/** `waiting`: the site could not send before, so a queue may have built up. */
export const savedLine = (host: string, waiting: boolean): Line => ({
  then: `Saved. New emails go out through ${host}.${waiting ? " Any that were waiting follow within a minute." : ""}`,
  good: true,
});

export const signInMismatch =
  "Your sign-in password didn't match. Nothing changed.";
export const saveLimited = tooManyAttemptsMessage;
export const saveUnknown =
  "Couldn't tell whether the settings were saved. Reload to check.";
export const saveFailed = "Couldn't save the settings. Nothing changed.";

/* ---- the server's answers, read as untrusted ---- */

/** A refused field, as both routes answer it. */
export type Refusal = {
  field: string;
  reason: string;
  savedHost: string | null;
};

export type TestReply =
  | { kind: "result"; result: TestResult }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "limited"; retryAfter?: string | null }
  | { kind: "failed" };

export type SaveReply =
  | { kind: "saved"; saved: SavedEmailSettings }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "mismatch" }
  | { kind: "limited"; retryAfter?: string | null }
  | { kind: "failed" }
  | { kind: "unknown" };

const results: readonly string[] = [
  "accepted",
  "unreachable",
  "encryption",
  "login",
  "sender",
  "recipient",
  "rejected",
  "unknown",
] satisfies TestResult[];

const dataOf = (reply: ApiCall): Record<string, unknown> =>
  reply.status === 200 &&
  reply.result?.code === 0 &&
  reply.result.data !== null &&
  typeof reply.result.data === "object"
    ? (reply.result.data as Record<string, unknown>)
    : {};

// A refusal is the site's own answer only when it can be read; a proxy's error
// page, a cut-off body or no answer at all says nothing about what happened.
// A 429 never ran, whoever sent it.
function refusalOf(reply: ApiCall): Refusal | null {
  const { field, reason, savedHost } = reply.result ?? {};
  return reply.status === 400 &&
    typeof field === "string" &&
    typeof reason === "string"
    ? {
        field,
        reason,
        savedHost: typeof savedHost === "string" ? savedHost : null,
      }
    : null;
}

/** What became of one test; `null` is a request that got no answer in time. */
export function readTestReply(reply: ApiCall | null): TestReply {
  if (reply?.status === 429)
    return { kind: "limited", retryAfter: reply.retryAfter };
  const result = reply ? dataOf(reply).result : undefined;
  if (typeof result === "string" && results.includes(result))
    return { kind: "result", result: result as TestResult };
  if (!reply || reply.status === 200 || reply.result === null)
    return { kind: "result", result: "unknown" };
  const refusal = refusalOf(reply);
  return refusal ? { kind: "refused", refusal } : { kind: "failed" };
}

function savedSettings(value: unknown): SavedEmailSettings | null {
  if (value === null || typeof value !== "object") return null;
  const saved = value as Partial<Record<keyof SavedEmailSettings, unknown>>;
  return typeof saved.host === "string" &&
    typeof saved.port === "number" &&
    (saved.mode === "tls" || saved.mode === "starttls") &&
    typeof saved.username === "string" &&
    typeof saved.from === "string" &&
    saved.passwordReadable === true &&
    typeof saved.changedAt === "string" &&
    !Number.isNaN(Date.parse(saved.changedAt)) &&
    (saved.changedBy === null || typeof saved.changedBy === "string")
    ? (value as SavedEmailSettings)
    : null;
}

/** What became of one save. Only the server's own word counts as saved. */
export function readSaveReply(reply: ApiCall | null): SaveReply {
  if (reply?.status === 429)
    return { kind: "limited", retryAfter: reply.retryAfter };
  const saved = reply ? savedSettings(dataOf(reply).settings) : null;
  if (saved) return { kind: "saved", saved };
  if (!reply || reply.status === 200 || reply.result === null)
    return { kind: "unknown" };
  if (reply.status === 401) return { kind: "mismatch" };
  const refusal = refusalOf(reply);
  return refusal ? { kind: "refused", refusal } : { kind: "failed" };
}
