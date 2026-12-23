import type { PoolClient } from "pg";
import type {
  IdentityCapability,
  IdentitySession,
  IdentityUser,
  SessionPurpose,
} from "../domain/policy";
import type { TrustedSessionVerifier } from "./verifier";

// A reserved transaction supplied to trusted application code, never to HTTP input.
export type IdentityTransaction = Pick<PoolClient, "query">;
export type SessionToken = { token: string; session: IdentitySession };
export type AuthorizedActor = { user: IdentityUser; session: IdentitySession };
export type AuthorizationScope = {
  targetUserId?: string;
  administrative?: boolean;
  /**
   * Detail for the audit row a write commits with the business change, so an
   * owner-initiated write can be audited without pretending to be an
   * administrator. The adapter may fill `metadata` inside the callback: the store
   * inserts the row after the callback returns, still in the same transaction.
   * An administrative write is audited whether or not it sets this; any other
   * write is audited only when it does. `action` defaults to `admin_write`.
   */
  audit?: { action: string; metadata?: Record<string, unknown> };
};
export type AuthorizedContext = AuthorizedActor & { target: IdentityUser };
export type SecurityAction = "revoke_all" | "disable" | "soft_delete";
/**
 * What one account-security change did, as the store's own transaction saw it:
 * the state written, the version every existing session now fails against, and
 * how many sessions that same commit revoked. Reporting it from the mutation
 * keeps the surface from re-reading a row the action already knows.
 */
export type AccountSecurityChange = {
  userId: string;
  action: SecurityAction;
  status: IdentityUser["status"];
  authVersion: number;
  revokedSessions: number;
};
/** The administrator disable's outcome; `status` is narrowed to the state written. */
export type AccountDisableResult = {
  userId: string;
  status: "disabled";
  authVersion: number;
  revokedSessions: number;
};
/**
 * The administrator enable's outcome. `status` is the state the account was
 * restored to: `pending` when it had never verified its email, so an
 * administrative action never substitutes for verification.
 */
export type AccountEnableResult = {
  userId: string;
  status: "active" | "pending";
  authVersion: number;
};
/**
 * The administrator soft delete's outcome: the account now carries a
 * `deleted_at`, and `authVersion` is the version every session it had fails
 * against. Nothing else is reported because nothing else was written.
 */
export type AccountDeleteResult = {
  userId: string;
  authVersion: number;
};
/**
 * Administrator-supplied justification for one MFA reset. `reason` is why the
 * operator acted; `verification` is the note recording how the target's
 * identity was checked. Neither is ever echoed back to the target.
 */
export type MfaResetDetail = { reason: string; verification: string };
/**
 * The target of a reset notice, read inside the reset transaction after the
 * version bump so the queued token is valid against the new `auth_version`.
 * Declared here so the store stays free of any mail dependency: the adapter
 * supplies a callback that enqueues the notice on this transaction.
 */
export type MfaResetNoticeTarget = {
  id: string;
  email: string;
  authVersion: number;
};
export type MfaResetNotice = (
  tx: IdentityTransaction,
  target: MfaResetNoticeTarget,
) => Promise<void>;
export interface IdentityStore {
  issueSession(
    userId: string,
    purpose: SessionPurpose,
    verifier?: TrustedSessionVerifier,
  ): Promise<SessionToken>;
  rotateSession(
    token: string,
    purpose: SessionPurpose,
    verifier?: TrustedSessionVerifier,
    finalCheck?: (tx: IdentityTransaction) => Promise<void>,
  ): Promise<SessionToken>;
  currentSession(token: string): Promise<AuthorizedActor | null>;
  requireCapability(
    token: string,
    capability: IdentityCapability,
  ): Promise<AuthorizedActor>;
  revokeCurrentSession(token: string): Promise<boolean>;
  changeAccountSecurity(
    token: string,
    userId: string,
    action: SecurityAction,
  ): Promise<void>;
  /**
   * Administrator disable (FR20/FR32). The authority rule is the admin surface's,
   * not the mutation's: `admin` on a full session and never the actor's own
   * account. The write itself is `changeAccountSecurity`'s `disable`: one
   * transaction that bumps the target's `auth_version`, revokes every one of its
   * sessions, sets `status = 'disabled'` and writes one audit row. Pointers,
   * version rows, files and annotations are deliberately untouched (5.2 restores).
   */
  disableAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountDisableResult>;
  /**
   * Administrator re-enable (FR20/FR32), the mirror of `disableAccount`. The
   * authority rule is the admin surface's: `admin` on a full session, checked
   * from the locked users row inside this transaction. The write is the guarded
   * status update — `active`, or `pending` for an account that never verified
   * its email — plus a version bump and one audit row, committed together or not
   * at all. Nothing is revoked, because the disable already revoked every
   * session and an enable issues none. Pointers, version rows, files and
   * annotations are untouched: the public gate reads `users.status` per request,
   * so the feed 5.1 took down is served again exactly as it was.
   */
  enableAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountEnableResult>;
  /**
   * Administrator soft delete (FR33), the third member of the account-state
   * family. Authority is the admin surface's: `admin` on a full session, read
   * from the locked users row inside this transaction, and never the operator's
   * own account (a self-delete would take the last administrator out of every
   * surface at once). The write is one guarded update — `deleted_at`, an
   * `auth_version` bump and `updated_at`, only while the row is still undeleted —
   * plus the revoke of every session and one `soft_delete` audit row, committed
   * together or not at all. Pointers, version rows, files, `user_asns` rows and
   * annotations are untouched here: every public and private gate already reads
   * `users.deleted_at`, so the account goes dark on the next request. Nothing
   * restores it. 30 days later the clean-up of stale accounts erases its rows,
   * and the version collector then removes its files.
   */
  deleteAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountDeleteResult>;
  resetAccountMfa(
    token: string,
    targetUserId: string,
    detail: MfaResetDetail,
    notify: MfaResetNotice,
  ): Promise<void>;
  authorizedRead<T>(
    token: string,
    scope: AuthorizationScope,
    callback: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T>;
  authorizedWrite<T>(
    token: string,
    scope: AuthorizationScope,
    callback: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T>;
}
