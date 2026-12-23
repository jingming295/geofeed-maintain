import type { Pool, PoolClient } from "pg";
import {
  clearIdentityMaterial,
  revokeSessionsExcept,
} from "./identity-material";
import { redactAuditMetadata } from "../logging/redact";
import {
  assertCapability,
  assertSession,
  IdentityFailure,
  type IdentityCapability,
  type IdentitySession,
  type IdentityUser,
  type SessionPurpose,
} from "../../modules/identity/domain/policy";
import { isDeviceLabel } from "../../modules/identity/domain/device";
import { mfaResetNoteMax } from "../../modules/shared/limits";
import type {
  AccountDeleteResult,
  AccountDisableResult,
  AccountEnableResult,
  AccountSecurityChange,
  AuthorizationScope,
  AuthorizedActor,
  AuthorizedContext,
  IdentityStore,
  IdentityTransaction,
  MfaResetDetail,
  MfaResetNotice,
  SecurityAction,
  SessionToken,
} from "../../modules/identity/ports/store";
import {
  denyAllVerifier,
  type TrustedSessionVerifier,
} from "../../modules/identity/ports/verifier";
import {
  createOpaqueToken,
  digestToken,
  isStrictOpaqueToken,
  lifetimeFor,
  defaultSessionLifetimes,
  type SessionLifetimeConfig,
} from "../../modules/identity/application/service";

const userColumns = `id, email, role, status, deleted_at AS "deletedAt", email_verified_at AS "emailVerifiedAt", auth_version AS "authVersion"`;
const sessionColumns = `id, user_id AS "userId", purpose, auth_version AS "authVersion", expires_at AS "expiresAt", revoked_at AS "revokedAt", recovery_verified_at AS "recoveryVerifiedAt"`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What a password change did (story 9.4): this browser's session under its new
 * token — the same row, its expiry unchanged — and how many other sessions the
 * same commit signed out.
 */
export type PasswordChange = SessionToken & { revoked: number };

/**
 * One audit row, in the caller's transaction. Shared by the authorized writes
 * below, by the publish completion, which has no session to authorize, and by
 * the account erase, whose row names nobody.
 */
export async function writeAudit(
  tx: Pick<PoolClient, "query">,
  event: {
    actorUserId: string | null;
    targetUserId: string | null;
    action: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  // The row is built by the one redaction layer, which refuses a key nobody
  // allowlisted and scrubs every free-text value: a password, a token, a TOTP
  // seed or a recovery code cannot reach this table even when the caller
  // carries one in a justification.
  await tx.query(
    `INSERT INTO identity_audit_events (actor_user_id, target_user_id, action, metadata)
     VALUES ($1,$2,$3,$4::jsonb)`,
    [
      event.actorUserId,
      event.targetUserId,
      event.action,
      event.metadata === undefined
        ? null
        : JSON.stringify(redactAuditMetadata(event.metadata)),
    ],
  );
}

export class PostgresIdentityStore implements IdentityStore {
  constructor(
    private readonly pool: Pool,
    private readonly lifetimes: SessionLifetimeConfig = defaultSessionLifetimes,
  ) {
    for (const duration of Object.values(lifetimes)) {
      if (!Number.isSafeInteger(duration) || duration < 1 || duration > 604800)
        throw new IdentityFailure("invalid_request");
    }
  }
  private scopedTransaction(tx: PoolClient): IdentityTransaction {
    return {
      // Trusted application SQL only. This facade hides pool lifecycle methods;
      // it is not a SQL sandbox and must not accept client-supplied statements.
      query: (text: string, values?: unknown[]) => tx.query(text, values),
    } as IdentityTransaction;
  }
  private async transaction<T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.pool.connect();
    try {
      await tx.query("BEGIN");
      const result = await fn(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      tx.release();
    }
  }
  private async now(tx: PoolClient): Promise<Date> {
    return (await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now"))
      .rows[0].now;
  }
  private async user(
    tx: PoolClient,
    id: string,
    lock = false,
  ): Promise<IdentityUser> {
    if (!uuid.test(id)) throw new IdentityFailure("invalid_request");
    const row = (
      await tx.query<IdentityUser>(
        `SELECT ${userColumns} FROM users WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
        [id],
      )
    ).rows[0];
    if (!row) throw new IdentityFailure("unauthenticated");
    return row;
  }
  private async session(
    tx: PoolClient,
    token: string,
    lock = false,
  ): Promise<IdentitySession> {
    if (!isStrictOpaqueToken(token))
      throw new IdentityFailure("unauthenticated");
    const row = (
      await tx.query<IdentitySession>(
        `SELECT ${sessionColumns} FROM sessions WHERE token_digest = $1${lock ? " FOR UPDATE" : ""}`,
        [digestToken(token)],
      )
    ).rows[0];
    if (!row) throw new IdentityFailure("unauthenticated");
    return row;
  }
  // All mutators use users (sorted UUID) -> session. Initial session read locates
  // the user only; no authority is accepted until rows are locked and reread.
  private async locked(
    tx: PoolClient,
    token: string,
    targetId?: string,
  ): Promise<AuthorizedContext> {
    const hint = await this.session(tx, token);
    const ids = [...new Set([hint.userId, targetId ?? hint.userId])].sort();
    for (const id of ids) await this.user(tx, id, true);
    const session = await this.session(tx, token, true);
    const user = await this.user(tx, session.userId);
    assertSession(user, session, await this.now(tx));
    return { user, session, target: await this.user(tx, targetId ?? user.id) };
  }
  private async insert(
    tx: PoolClient,
    user: IdentityUser,
    purpose: SessionPurpose,
    verifier: TrustedSessionVerifier,
    session?: IdentitySession,
    deviceLabel: string | null = null,
  ): Promise<SessionToken> {
    if (!["email_pending", "password_verified", "full"].includes(purpose))
      throw new IdentityFailure("invalid_request");
    if (user.deletedAt || user.status === "disabled")
      throw new IdentityFailure("unauthenticated");
    if (
      purpose !== "email_pending" &&
      (user.status !== "active" || !user.emailVerifiedAt)
    )
      throw new IdentityFailure("forbidden");
    const evidence = await verifier.verify(
      {
        userId: user.id,
        sessionId: session?.id,
        purpose,
        authVersion: user.authVersion,
      },
      tx,
    );
    const now = await this.now(tx);
    const recent = (date: Date | undefined) =>
      date instanceof Date &&
      Number.isFinite(date.getTime()) &&
      date <= now &&
      date.getTime() >= now.getTime() - this.lifetimes.restrictedSeconds * 1000;
    if (
      (purpose !== "email_pending" && !recent(evidence.passwordVerifiedAt)) ||
      (purpose === "full" && !recent(evidence.mfaVerifiedAt))
    )
      throw new IdentityFailure("forbidden");
    // Verification may consume evidence in this transaction; it cannot silently
    // change the account's authority or let the source session expire.
    const current = await this.user(tx, user.id);
    if (
      current.authVersion !== user.authVersion ||
      current.status !== user.status ||
      current.deletedAt ||
      current.role !== user.role ||
      (purpose !== "email_pending" && !current.emailVerifiedAt)
    )
      throw new IdentityFailure("unauthenticated");
    if (session)
      assertSession(
        current,
        (
          await tx.query<IdentitySession>(
            `SELECT ${sessionColumns} FROM sessions WHERE id = $1`,
            [session.id],
          )
        ).rows[0],
        now,
      );
    const token = createOpaqueToken();
    const expires = new Date(
      now.getTime() + lifetimeFor(purpose, this.lifetimes) * 1000,
    );
    const row = (
      await tx.query<IdentitySession>(
        `INSERT INTO sessions (user_id, token_digest, purpose, auth_version, created_at, expires_at, password_verified_at, mfa_verified_at, recovery_verified_at, device_label)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${sessionColumns}`,
        [
          user.id,
          digestToken(token),
          purpose,
          user.authVersion,
          now,
          expires,
          purpose === "email_pending" ? null : evidence.passwordVerifiedAt,
          purpose === "full" ? evidence.mfaVerifiedAt : null,
          purpose === "full" ? (evidence.recoveryVerifiedAt ?? null) : null,
          // Only a label the sign-in parser could have produced is stored, so
          // the column's CHECK can never be what fails a sign-in.
          isDeviceLabel(deviceLabel) ? deviceLabel : null,
        ],
      )
    ).rows[0];
    return { token, session: row };
  }
  issueSession(
    userId: string,
    purpose: SessionPurpose,
    verifier: TrustedSessionVerifier = denyAllVerifier,
  ): Promise<SessionToken> {
    if (purpose === "full")
      return Promise.reject(new IdentityFailure("forbidden"));
    return this.transaction(async (tx) =>
      this.insert(tx, await this.user(tx, userId, true), purpose, verifier),
    );
  }
  // Only the trusted password adapter calls this; purpose comes from the locked user.
  // `deviceLabel` is the sign-in's coarse "Browser · OS" (story 9.3), or null.
  passwordSession(
    userId: string,
    verifier: TrustedSessionVerifier,
    deviceLabel: string | null = null,
  ): Promise<SessionToken> {
    return this.transaction(async (tx) => {
      const user = await this.user(tx, userId, true);
      return this.insert(
        tx,
        user,
        user.emailVerifiedAt ? "password_verified" : "email_pending",
        verifier,
        undefined,
        deviceLabel,
      );
    });
  }
  rotateSession(
    token: string,
    purpose: SessionPurpose,
    verifier: TrustedSessionVerifier = denyAllVerifier,
    finalCheck?: (tx: IdentityTransaction) => Promise<void>,
  ): Promise<SessionToken> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token);
      if (!(
        (actor.session.purpose === "email_pending" &&
          purpose === "password_verified") ||
        (actor.session.purpose === "password_verified" && purpose === "full")
      ))
        throw new IdentityFailure("forbidden");
      // The source row is locked above: the label its sign-in recorded moves to
      // the session it becomes, so the full session names the same browser.
      const source = (
        await tx.query<{ deviceLabel: string | null }>(
          `SELECT device_label AS "deviceLabel" FROM sessions WHERE id = $1`,
          [actor.session.id],
        )
      ).rows[0];
      const issued = await this.insert(
        tx,
        actor.user,
        purpose,
        verifier,
        actor.session,
        source?.deviceLabel ?? null,
      );
      await tx.query(
        "UPDATE sessions SET revoked_at = clock_timestamp() WHERE id = $1",
        [actor.session.id],
      );
      if (finalCheck) await finalCheck(tx);
      return issued;
    });
  }
  async currentSession(token: string): Promise<AuthorizedActor | null> {
    try {
      return await this.transaction(async (tx) => {
        const actor = await this.locked(tx, token);
        if (
          actor.session.purpose !== "email_pending" &&
          (actor.user.status !== "active" || !actor.user.emailVerifiedAt)
        ) {
          throw new IdentityFailure("unauthenticated");
        }
        return { user: actor.user, session: actor.session };
      });
    } catch (error) {
      if (error instanceof IdentityFailure && error.code === "unauthenticated")
        return null;
      throw error;
    }
  }
  requireCapability(
    token: string,
    capability: IdentityCapability,
  ): Promise<AuthorizedActor> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token);
      assertCapability(
        actor.user,
        actor.session,
        capability,
        await this.now(tx),
      );
      return { user: actor.user, session: actor.session };
    });
  }
  async revokeCurrentSession(token: string): Promise<boolean> {
    if (!isStrictOpaqueToken(token)) return false;
    return this.transaction(async (tx) => {
      const result = await tx.query(
        "UPDATE sessions SET revoked_at = clock_timestamp() WHERE token_digest = $1 AND revoked_at IS NULL",
        [digestToken(token)],
      );
      return result.rowCount === 1;
    });
  }
  private checkScope(
    actor: AuthorizedContext,
    capability: "private_read" | "private_write",
    scope: AuthorizationScope,
    now: Date,
  ): void {
    assertCapability(
      actor.user,
      actor.session,
      scope.administrative ? "admin" : capability,
      now,
    );
    if (actor.target.id !== actor.user.id && !scope.administrative)
      throw new IdentityFailure("forbidden");
    if (
      actor.target.deletedAt ||
      actor.target.status !== "active" ||
      !actor.target.emailVerifiedAt
    )
      throw new IdentityFailure("forbidden");
  }
  private authorized<T>(
    token: string,
    capability: "private_read" | "private_write",
    scope: AuthorizationScope,
    callback: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token, scope.targetUserId);
      this.checkScope(actor, capability, scope, await this.now(tx));
      const result = await callback(this.scopedTransaction(tx), actor);
      const current = await this.locked(tx, token, scope.targetUserId);
      this.checkScope(current, capability, scope, await this.now(tx));
      if (current.target.authVersion !== actor.target.authVersion)
        throw new IdentityFailure("unauthenticated");
      // The audit rides on the same transaction and the same statement as the
      // business write; `scope.audit.metadata` may have been filled by the
      // callback, which is how a before/after snapshot reaches the row. A scope
      // that names an audit is audited even when it is not administrative — the
      // owner's own hard delete — while every administrative write keeps the
      // default `admin_write` it always had.
      if (
        (scope.administrative || scope.audit) &&
        capability === "private_write"
      )
        await this.audit(
          tx,
          current,
          scope.audit?.action ?? "admin_write",
          scope.audit?.metadata,
        );
      assertCapability(
        current.user,
        current.session,
        scope.administrative ? "admin" : capability,
        await this.now(tx),
      );
      return result;
    });
  }
  authorizedRead<T>(
    token: string,
    scope: AuthorizationScope,
    callback: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T> {
    return this.authorized(token, "private_read", scope, callback);
  }
  authorizedWrite<T>(
    token: string,
    scope: AuthorizationScope,
    callback: (tx: IdentityTransaction, actor: AuthorizedContext) => Promise<T>,
  ): Promise<T> {
    return this.authorized(token, "private_write", scope, callback);
  }
  private audit(
    tx: PoolClient,
    actor: AuthorizedContext,
    action: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    return writeAudit(tx, {
      actorUserId: actor.user.id,
      targetUserId: actor.target.id,
      action,
      metadata,
    });
  }
  /**
   * The one account-security mutation. Both entry points (the self-service
   * `revoke_all` and the administrator actions) run this inside their own
   * transaction, so the version bump, the session revoke, the audit row and the
   * commit are identical no matter who asked.
   */
  private async applySecurity(
    tx: PoolClient,
    token: string,
    userId: string,
    action: SecurityAction,
  ): Promise<AccountSecurityChange> {
    if (!["revoke_all", "disable", "soft_delete"].includes(action))
      throw new IdentityFailure("invalid_request");
    const actor = await this.locked(tx, token, userId);
    assertCapability(
      actor.user,
      actor.session,
      action === "revoke_all" && actor.user.id === userId
        ? "private_write"
        : "admin",
      await this.now(tx),
    );
    const updated = (
      await tx.query<{ authVersion: number; status: IdentityUser["status"] }>(
        `UPDATE users SET auth_version = auth_version + 1, updated_at = clock_timestamp(),
        status = CASE WHEN $2 = 'disable' THEN 'disabled' ELSE status END,
        deleted_at = CASE WHEN $2 = 'soft_delete' THEN clock_timestamp() ELSE deleted_at END WHERE id = $1
        RETURNING auth_version AS "authVersion", status`,
        [userId, action],
      )
    ).rows[0];
    // The row was locked above, so this cannot be empty; the guard keeps an
    // unexpected miss a 401 instead of a TypeError-driven 503.
    if (!updated) throw new IdentityFailure("unauthenticated");
    const revoked = await tx.query(
      "UPDATE sessions SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL",
      [userId],
    );
    await this.audit(tx, actor, action);
    // The action intentionally invalidates its own session when targeting self;
    // expiry must nevertheless remain valid through the last database write.
    if (actor.session.expiresAt <= (await this.now(tx)))
      throw new IdentityFailure("unauthenticated");
    return {
      userId,
      action,
      status: updated.status,
      authVersion: updated.authVersion,
      revokedSessions: revoked.rowCount ?? 0,
    };
  }
  changeAccountSecurity(
    token: string,
    userId: string,
    action: SecurityAction,
  ): Promise<void> {
    return this.transaction(async (tx) => {
      await this.applySecurity(tx, token, userId, action);
    });
  }
  /**
   * Story 9.4: the signed-in password change. Like `resetAccountMfa` it cannot
   * ride on `authorizedWrite`, whose second locked read refuses the
   * `auth_version` bump that is the point here, so it is one transaction of its
   * own in the identity lock order (users, then the session):
   *
   *   1. the caller's rows are locked and the session must hold
   *      `private_write`, which only a live full session of an active, verified
   *      account does;
   *   2. `write` runs on the locked rows: the credentials adapter re-compares
   *      the credential it verified outside the lock, stores the new hash and
   *      consumes the account's outstanding identity tokens;
   *   3. `auth_version` moves on, so every session issued before it fails;
   *   4. every other session ends, whatever its purpose — the Sessions card's
   *      own `revokeSessionsExcept`, so the two end the same set;
   *   5. this browser's session takes a fresh token and the new version in
   *      place. It stays the same row, so its id, sign-in time, label, expiry
   *      and factor evidence are kept, and no session is issued (`insert()`
   *      would ask for the second factor again). The old token dies with its
   *      digest;
   *   6. the audit row, then the expiry check `applySecurity` makes.
   *
   * Any failure rolls all of it back: the old password and the old token keep
   * working, and nothing is revoked.
   */
  changePassword(
    token: string,
    write: (tx: IdentityTransaction, user: IdentityUser) => Promise<void>,
  ): Promise<PasswordChange> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token);
      assertCapability(
        actor.user,
        actor.session,
        "private_write",
        await this.now(tx),
      );
      await write(this.scopedTransaction(tx), actor.user);
      const bumped = (
        await tx.query<{ authVersion: number }>(
          `UPDATE users SET auth_version = auth_version + 1, updated_at = clock_timestamp()
            WHERE id = $1 AND auth_version = $2
          RETURNING auth_version AS "authVersion"`,
          [actor.user.id, actor.user.authVersion],
        )
      ).rows[0];
      // The row is locked above and `write` compared its version under that
      // lock, so a miss cannot happen; the guard keeps one a 401, never a
      // change on top of a version nobody checked.
      if (!bumped) throw new IdentityFailure("unauthenticated");
      const revoked = await revokeSessionsExcept(
        tx,
        actor.user.id,
        actor.session.id,
      );
      const next = createOpaqueToken();
      const session = (
        await tx.query<IdentitySession>(
          `UPDATE sessions SET token_digest = $2, auth_version = $3
            WHERE id = $1 AND revoked_at IS NULL
          RETURNING ${sessionColumns}`,
          [actor.session.id, digestToken(next), bumped.authVersion],
        )
      ).rows[0];
      if (!session) throw new IdentityFailure("unauthenticated");
      await this.audit(tx, actor, "password_change");
      // This browser stays signed in, so its session must still be unexpired
      // through the last database write.
      if (actor.session.expiresAt <= (await this.now(tx)))
        throw new IdentityFailure("unauthenticated");
      return { token: next, session, revoked };
    });
  }
  /**
   * Administrator disable. The extra checks are the admin surface's, applied
   * before the shared mutation writes anything: the actor must hold `admin` on a
   * full session, and an operator may not take their own account down (a
   * self-disable would lock them out until another administrator re-enables
   * them).
   */
  disableAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountDisableResult> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token, targetUserId);
      assertCapability(actor.user, actor.session, "admin", await this.now(tx));
      if (actor.user.id === actor.target.id)
        throw new IdentityFailure("forbidden");
      const changed = await this.applySecurity(
        tx,
        token,
        targetUserId,
        "disable",
      );
      return {
        userId: changed.userId,
        status: "disabled",
        authVersion: changed.authVersion,
        revokedSessions: changed.revokedSessions,
      };
    });
  }
  /**
   * Administrator re-enable (FR20/FR32), the sibling of `disableAccount`. It is
   * deliberately not a fourth `SecurityAction`: nothing is revoked, because the
   * disable already revoked every session and an enable issues none. The guarded
   * update carries the state check, so "already active" (or `pending`) is a
   * refusal with nothing written rather than a second audit row, and the target
   * must still be present — a soft-deleted account is 5.3's to restore.
   *
   * Only the status moves. The pointer, every version row, every file and every
   * annotation stay exactly as the disable left them, so the public gate
   * (`users.status = 'active'`) serves the pre-disable version again on the next
   * request, and a never-published record keeps answering the shared 404.
   */
  enableAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountEnableResult> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token, targetUserId);
      assertCapability(actor.user, actor.session, "admin", await this.now(tx));
      const restored = (
        await tx.query<{
          status: IdentityUser["status"];
          authVersion: number;
        }>(
          `UPDATE users
              SET status = CASE WHEN email_verified_at IS NULL THEN 'pending' ELSE 'active' END,
                  auth_version = auth_version + 1, updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'disabled' AND deleted_at IS NULL
          RETURNING status, auth_version AS "authVersion"`,
          [targetUserId],
        )
      ).rows[0];
      // No row means the account was not disabled (or has since been
      // soft-deleted), so this is a client error with nothing written — the same
      // answer as a malformed request, never a silent no-op that looks enabled.
      if (!restored) throw new IdentityFailure("invalid_request");
      await this.audit(tx, actor, "enable");
      // The actor keeps their own session; only expiry must remain valid through
      // the last database write.
      if (actor.session.expiresAt <= (await this.now(tx)))
        throw new IdentityFailure("unauthenticated");
      return {
        userId: targetUserId,
        // The CASE only ever writes these two states (the column CHECK forbids
        // the third), so the narrow cast cannot describe a value it cannot hold.
        status: restored.status as AccountEnableResult["status"],
        authVersion: restored.authVersion,
      };
    });
  }

  /**
   * Administrator soft delete (FR33). The authority rule is the admin surface's,
   * applied before anything is written: `admin` on a full session, and never the
   * operator's own account. The delete itself is one guarded update, so a repeat
   * is a miss with nothing rewritten and no second audit row; every session the
   * account still had is revoked in the same transaction, which is what makes the
   * next request answer 401 rather than merely 403.
   *
   * The guarded miss is `invalid_request` here — the port cannot answer a
   * catalog 404 — and the admin adapter turns it into the shared `not_found`,
   * because "already deleted" is the same answer as "no such account".
   */
  deleteAccount(
    token: string,
    targetUserId: string,
  ): Promise<AccountDeleteResult> {
    return this.transaction(async (tx) => {
      const actor = await this.locked(tx, token, targetUserId);
      assertCapability(actor.user, actor.session, "admin", await this.now(tx));
      if (actor.user.id === actor.target.id)
        throw new IdentityFailure("forbidden");
      // Only `deleted_at` and the version move: `status` is left as it was, so a
      // deleted account keeps saying whether it was active, disabled or pending
      // before the deletion for anyone reading the audit trail.
      const deleted = (
        await tx.query<{ authVersion: number }>(
          `UPDATE users
              SET deleted_at = clock_timestamp(),
                  auth_version = auth_version + 1, updated_at = clock_timestamp()
            WHERE id = $1 AND deleted_at IS NULL
          RETURNING auth_version AS "authVersion"`,
          [targetUserId],
        )
      ).rows[0];
      if (!deleted) throw new IdentityFailure("invalid_request");
      await tx.query(
        "UPDATE sessions SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL",
        [targetUserId],
      );
      await this.audit(tx, actor, "soft_delete");
      // The actor keeps their own session; only expiry must remain valid through
      // the last database write.
      if (actor.session.expiresAt <= (await this.now(tx)))
        throw new IdentityFailure("unauthenticated");
      return { userId: targetUserId, authVersion: deleted.authVersion };
    });
  }

  /**
   * Administrator MFA reset after identity verification (FR37). This cannot ride
   * on `authorizedWrite`: `authorized()` rejects any target `auth_version` change
   * between its two locked reads, and bumping that version is the point. The
   * shape follows `changeAccountSecurity` instead — one transaction, both users
   * rows locked, `admin` re-checked from the locked actor row.
   *
   * Everything the account can use to prove a second factor, plus every session,
   * token and queued mail, is cleared; account state (`status`, `role`, `email`,
   * `deleted_at`) is untouched, so a disabled, pending or soft-deleted target
   * stays exactly as it was. No session is issued, re-enabled or exempted.
   */
  resetAccountMfa(
    token: string,
    targetUserId: string,
    detail: MfaResetDetail,
    notify: MfaResetNotice,
  ): Promise<void> {
    return this.transaction(async (tx) => {
      // The domain parser enforces this for HTTP callers; the port re-checks it
      // so an audit row can never carry an empty or unbounded justification.
      const text = (value: unknown): string => {
        if (typeof value !== "string" || value !== value.trim())
          throw new IdentityFailure("invalid_request");
        if (value.length === 0 || value.length > mfaResetNoteMax)
          throw new IdentityFailure("invalid_request");
        return value;
      };
      const reason = text(detail?.reason),
        verification = text(detail?.verification);
      const actor = await this.locked(tx, token, targetUserId);
      assertCapability(actor.user, actor.session, "admin", await this.now(tx));
      // Self-recovery stays with the self-service reset, which must prove
      // possession of a factor; an operator may not clear their own factors.
      if (actor.user.id === actor.target.id)
        throw new IdentityFailure("forbidden");
      const before = actor.target.authVersion;
      const updated = (
        await tx.query<{ email: string; authVersion: number }>(
          `UPDATE users SET auth_version = auth_version + 1, updated_at = clock_timestamp()
             WHERE id = $1
           RETURNING email, auth_version AS "authVersion"`,
          [targetUserId],
        )
      ).rows[0];
      // The row was locked above, so this cannot be empty; the guard keeps an
      // unexpected miss a 401 instead of a TypeError-driven 503.
      if (!updated) throw new IdentityFailure("unauthenticated");
      // Factors, sessions, tokens and queued mail: the same statements the
      // self-service reset runs, so the two paths cannot clear different sets.
      await clearIdentityMaterial(tx, targetUserId);
      await this.audit(tx, actor, "admin_mfa_reset", {
        reason,
        verification,
        authVersion: { before, after: updated.authVersion },
      });
      // Still the same transaction: the notice token is issued against the new
      // version, so the worker's join holds and a rollback takes the mail with it.
      await notify(tx, {
        id: targetUserId,
        email: updated.email,
        authVersion: updated.authVersion,
      });
      // The actor keeps their own factors and session; only expiry must remain
      // valid through the last database write.
      if (actor.session.expiresAt <= (await this.now(tx)))
        throw new IdentityFailure("unauthenticated");
    });
  }
}
