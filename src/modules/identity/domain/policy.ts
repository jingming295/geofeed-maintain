export type SessionPurpose = "email_pending" | "password_verified" | "full";
export type IdentityUser = {
  id: string;
  /** The account's address; the sign-in page shows it and the shell greets by it. */
  email: string;
  role: "user" | "platform_admin";
  status: "pending" | "active" | "disabled";
  deletedAt: Date | null;
  emailVerifiedAt: Date | null;
  authVersion: number;
};
export type IdentitySession = {
  id: string;
  userId: string;
  purpose: SessionPurpose;
  authVersion: number;
  expiresAt: Date;
  revokedAt: Date | null;
  recoveryVerifiedAt: Date | null;
};
export type IdentityCapability =
  | "email_verification"
  | "mfa_challenge"
  | "logout"
  | "private_read"
  | "private_write"
  | "admin";
export class IdentityFailure extends Error {
  constructor(
    readonly code:
      "unauthenticated" | "forbidden" | "unavailable" | "invalid_request",
  ) {
    super(`Identity access ${code}.`);
    this.name = "IdentityFailure";
  }
}
export function assertSession(
  user: IdentityUser,
  session: IdentitySession,
  now: Date,
): void {
  if (
    session.userId !== user.id ||
    session.revokedAt ||
    session.authVersion !== user.authVersion ||
    session.expiresAt <= now ||
    user.deletedAt ||
    user.status === "disabled"
  ) {
    throw new IdentityFailure("unauthenticated");
  }
}
export function assertCapability(
  user: IdentityUser,
  session: IdentitySession,
  capability: IdentityCapability,
  now: Date,
): void {
  assertSession(user, session, now);
  if (capability === "logout") return;
  if (
    session.purpose === "email_pending" &&
    capability === "email_verification"
  )
    return;
  if (user.status === "active" && user.emailVerifiedAt) {
    if (
      session.purpose === "password_verified" &&
      capability === "mfa_challenge"
    )
      return;
    if (
      session.purpose === "full" &&
      (capability === "private_read" ||
        capability === "private_write" ||
        (capability === "admin" && user.role === "platform_admin"))
    )
      return;
  }
  throw new IdentityFailure("forbidden");
}
