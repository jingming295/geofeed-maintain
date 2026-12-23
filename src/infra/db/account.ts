import type { PostgresIdentityStore } from "./identity-store";
import { revokeSessionsExcept } from "./identity-material";
import {
  IdentityFailure,
  type IdentityUser,
} from "../../modules/identity/domain/policy";
import type { AuthorizationScope } from "../../modules/identity/ports/store";
import { recoveryCodeCount } from "../security/recovery";

/*
 * Story 9.1: the account page's one read, inside an authorized read scoped to
 * the session's own user: the user id is derived from the token and never
 * appears as an input, so no page can show another account.
 *
 * The second factor mirrors what the MFA actions endpoint reports
 * (`PostgresMfa.actions`) without calling it — that endpoint spends the MFA
 * rate-limit budget and locks the factor rows, and rendering a page must do
 * neither. A passkey row means the account signs in with its passkey; failing
 * that, an enabled MFA account with an authenticator credential means TOTP;
 * anything else is off.
 *
 * Recovery codes left: the unconsumed codes of the account's current set
 * (`mfa_accounts.recovery_set_version`), out of the set size. A code from an
 * older set no longer works, so it is never counted.
 *
 * Story 9.3 adds the signed-in sessions to the same read (a second statement in
 * the same transaction) and the two sign-outs of the Sessions card. The epic 9
 * retrospective adds a third statement: the count of sign-ins waiting at their
 * two-step step, which Sign out all other sessions also ends.
 */

export type AccountFactor = "passkey" | "totp" | null;

export type AccountSession = {
  id: string;
  /** The sign-in's coarse "Browser · OS", or null when it was not recognised. */
  label: string | null;
  createdAt: Date;
  /** The session reading the page: this browser. */
  current: boolean;
};

export type AccountSummary = {
  id: string;
  email: string;
  role: IdentityUser["role"];
  emailVerified: boolean;
  createdAt: Date;
  factor: AccountFactor;
  recoveryLeft: number;
  recoveryTotal: number;
  /** The account's live full sessions, newest first. */
  sessions: AccountSession[];
  /**
   * Sign-ins waiting at their two-step step: live `password_verified`
   * sessions on the current `auth_version`. Shown as a count only; Sign out
   * all other sessions ends them.
   */
  waiting: number;
};

/** What a sign-out ended: how many sessions it revoked. */
export type SessionsSignedOut = { revoked: number };

// `mfa_accounts` and `mfa_credentials` hold at most one row per user (unique
// on user_id), so the joins never multiply the users row.
const summarySql = `
  SELECT u.email,
         u.role,
         u.email_verified_at IS NOT NULL AS email_verified,
         u.created_at,
         EXISTS (SELECT 1 FROM passkey_credentials p
                  WHERE p.user_id = u.id) AS passkey,
         coalesce(a.enabled, false) AND c.id IS NOT NULL AS totp,
         (SELECT count(*)::int
            FROM mfa_recovery_codes r
           WHERE r.user_id = u.id
             AND r.credential_id = a.id
             AND r.set_version = a.recovery_set_version
             AND r.consumed_at IS NULL) AS recovery_left
    FROM users u
    LEFT JOIN mfa_accounts a ON a.user_id = u.id
    LEFT JOIN mfa_credentials c ON c.user_id = u.id
   WHERE u.id = $1`;

/*
 * A live session, of any purpose: not revoked, not expired by the database
 * clock, and issued on the account's current `auth_version`.
 */
const liveAny = `
         auth_version = $2
     AND revoked_at IS NULL
     AND expires_at > clock_timestamp()`;
/*
 * A live full session is one that could still read this page (a sign-in still
 * at its restricted step is not one yet). The reader's own session always
 * qualifies.
 */
const liveSession = `
         purpose = 'full'
     AND ${liveAny}`;

const sessionsSql = `
  SELECT id, device_label, created_at
    FROM sessions
   WHERE user_id = $1
     AND ${liveSession}
   ORDER BY created_at DESC, id DESC`;

// Sign-ins still at their two-step step, live by the same rule: the card counts
// them and never lists them.
const waitingSql = `
  SELECT count(*)::int AS waiting
    FROM sessions
   WHERE user_id = $1
     AND purpose = 'password_verified'
     AND ${liveAny}`;

// Only one of the caller's own live sessions can end; any other id matches
// nothing. The caller's own session is refused before this runs.
const revokeSql = `
  UPDATE sessions SET revoked_at = clock_timestamp()
   WHERE user_id = $1
     AND ${liveSession}
     AND id = $3`;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type SummaryRow = {
  email: string;
  role: IdentityUser["role"];
  email_verified: boolean;
  created_at: Date;
  passkey: boolean;
  totp: boolean;
  recovery_left: number;
};

type SessionRow = {
  id: string;
  device_label: string | null;
  created_at: Date;
};

export class PostgresAccount {
  constructor(private readonly identity: PostgresIdentityStore) {}

  summary(token: string): Promise<AccountSummary> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const row = (await tx.query<SummaryRow>(summarySql, [actor.user.id]))
        .rows[0];
      // The authorized read has the users row locked, so a miss means the
      // identity itself is gone, not that the page has nothing to show.
      if (!row) throw new IdentityFailure("unauthenticated");
      const sessions = (
        await tx.query<SessionRow>(sessionsSql, [
          actor.user.id,
          actor.user.authVersion,
        ])
      ).rows;
      const waiting = (
        await tx.query<{ waiting: number }>(waitingSql, [
          actor.user.id,
          actor.user.authVersion,
        ])
      ).rows[0].waiting;
      return {
        id: actor.user.id,
        email: row.email,
        role: row.role,
        emailVerified: row.email_verified,
        createdAt: new Date(row.created_at),
        factor: row.passkey ? "passkey" : row.totp ? "totp" : null,
        recoveryLeft: row.recovery_left,
        recoveryTotal: recoveryCodeCount,
        sessions: sessions.map((session) => ({
          id: session.id,
          label: session.device_label,
          createdAt: new Date(session.created_at),
          current: session.id === actor.session.id,
        })),
        waiting,
      };
    });
  }

  /*
   * Story 9.3: the Sessions card's two sign-outs. Both are owner writes on the
   * caller's own sessions, re-checked inside `authorizedWrite` like every other
   * write; neither touches `auth_version`, and the caller's own session is
   * never what ends (the sidebar's sign-out does that). The audit row commits
   * with the revoke, and only when a session actually ended: a sign-out that
   * matched nothing writes nothing at all.
   */

  /**
   * Signs out one other live session of the caller. An id that is not one of
   * them — already ended, unknown, or another account's — matches nothing and
   * answers `revoked: 0`, exactly as an ended session does, so ids of other
   * accounts cannot be probed. A malformed id and the caller's own id are
   * client errors, refused only once the token has been checked: a caller
   * without a live session learns nothing from the id it sent.
   */
  revokeSession(token: string, sessionId: unknown): Promise<SessionsSignedOut> {
    // `authorizedWrite` reads the audit off the scope after the callback, so
    // the callback names it only once something was revoked.
    const scope: AuthorizationScope = {};
    return this.identity.authorizedWrite(token, scope, async (tx, actor) => {
      if (
        typeof sessionId !== "string" ||
        !uuid.test(sessionId) ||
        sessionId === actor.session.id
      )
        throw new IdentityFailure("invalid_request");
      const revoked =
        (
          await tx.query(revokeSql, [
            actor.user.id,
            actor.user.authVersion,
            sessionId,
          ])
        ).rowCount ?? 0;
      if (revoked > 0) scope.audit = { action: "session_revoke" };
      return { revoked };
    });
  }

  /**
   * Signs out every other session of the caller, whatever its purpose, and
   * keeps this one — the shared helper story 9.4 reuses in its own
   * transaction.
   */
  revokeOtherSessions(token: string): Promise<SessionsSignedOut> {
    const scope: AuthorizationScope = {};
    return this.identity.authorizedWrite(token, scope, async (tx, actor) => {
      const revoked = await revokeSessionsExcept(
        tx,
        actor.user.id,
        actor.session.id,
      );
      if (revoked > 0) scope.audit = { action: "session_revoke_others" };
      return { revoked };
    });
  }
}
