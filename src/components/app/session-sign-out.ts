import type { ApiCall } from "@/lib/client/api";

/*
 * The Sessions card's sign-out outcome (story 9.3, pulled out by the epic 9
 * retrospective so it can be pinned without a browser). Pure: what the
 * identity service's answer to `revoke` or `revoke-others` means, the words
 * the card's status line then says, and whether the page is refreshed. Only
 * the server's answer decides any of it.
 */

export const sessionSignedOutMessage = "Session signed out.";
export const sessionEndedMessage = "That session had already ended.";
export const othersSignedOutMessage = "Other sessions signed out.";
export const noOthersMessage = "No other session was signed in.";
// The identity service refused: its transaction rolled back.
export const signOutFailedMessage = "Couldn't sign out. Nothing changed.";
// The answer was lost or unreadable, so the sign-out may have landed.
export const signOutUnknownMessage =
  "Couldn't confirm the sign-out. Reload to check.";

/** Which sign-out ran: one other session, or every other one. */
export type SignOutTarget = "one" | "others";

export type SignOutOutcome = {
  /** The status line under the card. */
  message: string;
  /** Re-read the page: after a success, and after a 401 (it goes to sign-in). */
  refresh: boolean;
  /** The server confirmed the sign-out: focus goes to the card, not the button. */
  settled: boolean;
};

/** The sessions a successful answer revoked, or null for any other answer. */
export function revokedCount(reply: ApiCall): number | null {
  const data = reply.result?.data;
  if (
    reply.status !== 200 ||
    reply.result?.code !== 0 ||
    data === null ||
    typeof data !== "object"
  )
    return null;
  const revoked = (data as { revoked?: unknown }).revoked;
  return Number.isSafeInteger(revoked) && (revoked as number) >= 0
    ? (revoked as number)
    : null;
}

/** `reply` is null when the request itself failed (no answer at all). */
export function signOutOutcome(
  target: SignOutTarget,
  reply: ApiCall | null,
): SignOutOutcome {
  const revoked = reply ? revokedCount(reply) : null;
  if (revoked !== null)
    return {
      message:
        target === "others"
          ? revoked > 0
            ? othersSignedOutMessage
            : noOthersMessage
          : revoked > 0
            ? sessionSignedOutMessage
            : sessionEndedMessage,
      refresh: true,
      settled: true,
    };
  if (reply && reply.result !== null && reply.status !== 200)
    // This browser's own session has ended: the refreshed page goes to
    // sign-in, as any page load would.
    return {
      message: signOutFailedMessage,
      refresh: reply.status === 401,
      settled: false,
    };
  return { message: signOutUnknownMessage, refresh: false, settled: false };
}
