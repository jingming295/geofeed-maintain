/*
 * The wait a 429 names, read from its `Retry-After` (the seconds left in the
 * window that refused). Shared by the task limits (publish, sync) and the
 * identity limits, on the server and in the browser: the copy is built from
 * the status and this header, never from the server's text.
 */

/**
 * N is the ceiling of `Retry-After / 60`, at least 1. A missing or unusable
 * header (a proxy's 429, an HTTP date, garbage) reads as the full window, 15.
 */
export function retryMinutes(retryAfter?: string | number | null): number {
  const seconds =
    typeof retryAfter === "number"
      ? retryAfter
      : typeof retryAfter === "string" && /^\s*\d+\s*$/.test(retryAfter)
        ? Number(retryAfter)
        : Number.NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 0) return 15;
  return Math.max(1, Math.ceil(seconds / 60));
}

/** "Try again in N minutes.", with 1 written "1 minute". */
export function tryAgainIn(retryAfter?: string | number | null): string {
  const minutes = retryMinutes(retryAfter);
  return `Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

/**
 * Every identity page's words for a 429 (sign-in, signup, mail, two-step and
 * the account page's forms): "Too many attempts. Try again in N minutes."
 */
export const tooManyAttemptsMessage = (retryAfter?: string | number | null) =>
  `Too many attempts. ${tryAgainIn(retryAfter)}`;

/**
 * What the two-step screens throw for a 429, so the catch can tell it from a
 * failed prompt and show its words as they are.
 */
export class TooManyAttemptsError extends Error {
  constructor(retryAfter?: string | number | null) {
    super(tooManyAttemptsMessage(retryAfter));
    this.name = "TooManyAttemptsError";
  }
}
