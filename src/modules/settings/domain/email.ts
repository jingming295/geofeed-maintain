import { emailAddress } from "../../shared/email";

/*
 * Ticket 9: the gateway the site sends its email through, as the Settings page
 * fills it in and the server stores it. Pure on purpose (no Node, no React):
 * the page and the server run this very check, in the page's order, so they can
 * disagree neither about what is wrong nor about which field is named first.
 */

/** `tls` encrypts from the first byte; `starttls` upgrades, and must succeed. */
export type SmtpMode = "tls" | "starttls";

/** The port a mode usually has, which is the one port the other never has. */
export const usualPort: Record<SmtpMode, number> = { tls: 465, starttls: 587 };

/** The fields as typed into the page or sent to the server: nothing is trusted. */
export type EmailSettingsInput = {
  host: unknown;
  port: unknown;
  mode: unknown;
  username: unknown;
  password: unknown;
  from: unknown;
};

/** Fields that passed every check, in the form that is compared and stored. */
export type EmailSettings = {
  /** In lower case: the name the saved password is bound to. */
  host: string;
  port: number;
  mode: SmtpMode;
  username: string;
  /** Exactly as typed, or null to keep the saved one. */
  password: string | null;
  from: string;
};

/**
 * The saved settings as the page reads them and a save answers them. The
 * password is not here, in any form, so no page or answer can carry it.
 */
export type SavedEmailSettings = Omit<EmailSettings, "password"> & {
  /** False when the saved password was encrypted under a mail key the site no longer has. */
  passwordReadable: boolean;
  /** When the settings were last saved (ISO 8601), and by whom if that is known. */
  changedAt: string;
  changedBy: string | null;
};

/** The first thing wrong, named by its field: the page has one sentence for each. */
export type SettingsProblem =
  | { field: "host" | "mode" | "port" | "from" | "to"; reason: "invalid" }
  // Each mode refuses the other's usual port.
  | { field: "port"; reason: "tls_587" | "starttls_465" }
  | { field: "username" | "password" | "currentPassword"; reason: "missing" }
  // The saved password is only ever sent to the server it was saved for.
  | { field: "password"; reason: "new_server" };

/** Why a gateway did not take one email. Never the gateway's own words. */
export type MailFailure =
  | "unreachable"
  | "encryption"
  | "login"
  | "sender"
  | "recipient"
  | "rejected"
  // The connection was lost after the content went out: it may have arrived.
  | "unknown";

/** What one test email came to. */
export type TestResult = "accepted" | MailFailure;

// Letters, digits and inner hyphens in dot-separated parts: a host name or an
// IPv4 address, never a URL, a port or a space.
const serverName =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function portNumber(value: unknown): number | null {
  const port =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d{1,5}$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

// Text the database can store and the login can send as it is.
const usable = (value: string, longest: number) =>
  value !== "" &&
  value.length <= longest &&
  value.isWellFormed() &&
  !/\p{Cc}/u.test(value);

/**
 * Every field, from the top of the page down; the first one that fails is the
 * answer. `savedFor` is the server name whose password is saved and can still
 * be read, or null when there is none: only for that server may the password
 * stay blank.
 */
export function checkEmailSettings(
  input: EmailSettingsInput,
  savedFor: string | null,
): { values: EmailSettings } | { problem: SettingsProblem } {
  const host =
    typeof input.host === "string" ? input.host.trim().toLowerCase() : "";
  if (!serverName.test(host))
    return { problem: { field: "host", reason: "invalid" } };

  const { mode } = input;
  if (mode !== "tls" && mode !== "starttls")
    return { problem: { field: "mode", reason: "invalid" } };
  const port = portNumber(input.port);
  if (port === null) return { problem: { field: "port", reason: "invalid" } };
  if (mode === "tls" && port === usualPort.starttls)
    return { problem: { field: "port", reason: "tls_587" } };
  if (mode === "starttls" && port === usualPort.tls)
    return { problem: { field: "port", reason: "starttls_465" } };

  const username =
    typeof input.username === "string" ? input.username.trim() : "";
  if (!usable(username, 320))
    return { problem: { field: "username", reason: "missing" } };

  const { password } = input;
  if (password === "") {
    if (savedFor === null)
      return { problem: { field: "password", reason: "missing" } };
    if (savedFor !== host)
      return { problem: { field: "password", reason: "new_server" } };
  } else if (typeof password !== "string" || !usable(password, 1024))
    return { problem: { field: "password", reason: "missing" } };

  const from = emailAddress(input.from);
  if (from === null) return { problem: { field: "from", reason: "invalid" } };

  return {
    values: {
      host,
      port,
      mode,
      username,
      password: password === "" ? null : password,
      from,
    },
  };
}

/** Where a test goes: any address, checked after the settings themselves. */
export function checkRecipient(
  to: unknown,
): { to: string } | { problem: SettingsProblem } {
  const address = emailAddress(to);
  return address === null
    ? { problem: { field: "to", reason: "invalid" } }
    : { to: address };
}
