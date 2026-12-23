import type { AccountFactor, AccountSummary } from "@/infra/db/account";
import { IdentityFailure } from "@/modules/identity/domain/policy";

/*
 * Story 9.1: how the application speaks about the reader's own account. Pure on
 * purpose (no React, no Next, no "server-only"): the client shell and the
 * server-rendered account page share the role and initials wording, and the
 * tests read the page's words straight off database rows.
 */

/** Where the sidebar footer row and the mobile avatar lead. */
export const accountHref = "/account";

export function roleLabel(role: string): string {
  const text = role.replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function initialsOf(email: string): string {
  return email.trim().slice(0, 2).toUpperCase();
}

/** The page's one failure line: sanitized, never SQL, paths or configuration. */
export const accountReadFailed =
  "Couldn't load your account. Reload to try again.";

// The join date, in UTC like every date in the application: "4 Nov 2026".
const joinedDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** What a session shows when its sign-in did not name a browser we know. */
export const unknownDevice = "Unknown device";

// When a session signed in, in UTC like every time in the application:
// "13 Nov 09:12 UTC". A session lives days, never years, so no year.
const sessionDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});
const sessionTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// The factor's row label, and the word Reset's note uses for what it removes.
const factorWords: Record<
  NonNullable<AccountFactor> | "none",
  { label: string; noun: string }
> = {
  passkey: { label: "Passkey", noun: "passkey" },
  totp: { label: "Authenticator app", noun: "authenticator" },
  none: { label: "Second factor", noun: "second factor" },
};

/**
 * The Sessions card's waiting line after its (mono) count: "1 sign-in waiting
 * for two-step", "2 sign-ins waiting for two-step".
 */
export function waitingWords(count: number): string {
  return `${count === 1 ? "sign-in" : "sign-ins"} waiting for two-step`;
}

/** One row of the Sessions card (story 9.3). */
export type AccountSessionView = {
  id: string;
  /** "Chrome · Windows", or "Unknown device". */
  device: string;
  /** "13 Nov 09:12 UTC", and the instant it names (for `<time dateTime>`). */
  since: string;
  sinceIso: string;
  /** This browser: marked, and never signed out from the card. */
  current: boolean;
};

export type AccountView = {
  /**
   * Whose page this is: Delete (ticket 10) checks that the browser is still
   * signed in to this account.
   */
  id: string;
  initials: string;
  email: string;
  /** "Platform admin" / "User". */
  role: string;
  verified: "verified" | "not verified";
  /** The join date in UTC, and the instant it names (for `<time dateTime>`). */
  since: string;
  sinceIso: string;
  factor: { label: string; state: "On" | "Off" };
  /**
   * The account signs in with a passkey, so its row offers Replace (story
   * 9.2). An authenticator-only account changes factor through Reset. It also
   * picks the proof Regenerate, Reset (story 9.5) and Delete (ticket 10) ask
   * for: the passkey's device prompt, or the authenticator's code.
   */
  passkey: boolean;
  recovery: { left: number; total: number };
  /** What Reset takes away from this account, in the row's own words. */
  reset: string;
  /** The live signed-in sessions, newest first; "N active" counts them. */
  sessions: AccountSessionView[];
  /** Sign-ins waiting at their two-step step, counted on the card's foot. */
  waiting: number;
  /**
   * The page ends with the Delete account card (ticket 10): never for a
   * platform administrator, whom the server refuses too, and only with a
   * second factor on, because the proof needs one.
   */
  deletable: boolean;
};

export function accountView(summary: AccountSummary): AccountView {
  const words = factorWords[summary.factor ?? "none"];
  return {
    id: summary.id,
    initials: initialsOf(summary.email),
    email: summary.email,
    role: roleLabel(summary.role),
    verified: summary.emailVerified ? "verified" : "not verified",
    since: joinedDate.format(summary.createdAt),
    sinceIso: summary.createdAt.toISOString(),
    factor: { label: words.label, state: summary.factor ? "On" : "Off" },
    passkey: summary.factor === "passkey",
    recovery: { left: summary.recoveryLeft, total: summary.recoveryTotal },
    reset: `Removes ${words.noun} and codes, signs out everywhere`,
    sessions: summary.sessions.map((session) => ({
      id: session.id,
      device: session.label ?? unknownDevice,
      since: `${sessionDay.format(session.createdAt)} ${sessionTime.format(session.createdAt)} UTC`,
      sinceIso: session.createdAt.toISOString(),
      current: session.current,
    })),
    waiting: summary.waiting,
    deletable: summary.role !== "platform_admin" && summary.factor !== null,
  };
}

/**
 * The page's read, settled into what the page renders: the view, or `null` for
 * the one sanitized failure line, so a failed read never shows a value. An
 * identity failure is not the page's to show: it propagates, and the page sends
 * the reader to sign in the way every gate does.
 */
export async function settleAccount(
  read: Promise<AccountSummary>,
): Promise<AccountView | null> {
  try {
    return accountView(await read);
  } catch (error) {
    if (error instanceof IdentityFailure) throw error;
    return null;
  }
}
