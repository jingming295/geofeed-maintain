import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostgresIdentityStore } from "./identity-store";
import { clearIdentityMaterial } from "./identity-material";
import { eraseAccount } from "./erase-account";
import { PostgresCredentials } from "./identity-credentials";
import { liveSessionUserId } from "./rate-limit";
import {
  assertSession,
  IdentityFailure,
  type IdentitySession,
  type IdentityUser,
} from "../../modules/identity/domain/policy";
import {
  assertMfaSession,
  EraseOutcomeUnknown,
  recentPassword,
  type MfaBegin,
  type MfaBeginPurpose,
  type MfaEvidence,
  type MfaPurpose,
  type MfaReplaceStage,
  type MfaService,
} from "../../modules/identity/application/mfa";
import {
  createOpaqueToken,
  digestToken,
  isStrictOpaqueToken,
} from "../../modules/identity/application/service";
import {
  validatePassword,
  verifyPlainPassword,
  type Credential,
} from "../../modules/identity/application/password";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  createTotp,
  decryptTotp,
  verifyTotp,
  type MfaKeys,
} from "../security/totp";
import { createRecoveryCodes, recoveryDigest } from "../security/recovery";
import {
  passkeyOptions,
  registrationOptions,
  verifyPasskey,
  type PasskeyConfig,
  type Passkey,
} from "../security/passkey";

type User = IdentityUser & Credential & { email: string };
type Session = IdentitySession & {
  passwordVerifiedAt: Date | null;
  mfaVerifiedAt: Date | null;
};
type Factor = {
  id: string;
  user_id: string;
  key_id: string;
  ciphertext: string;
  enabled: boolean;
  last_verified_time_step: string | null;
  recovery_set_version: number;
};
type Challenge = {
  id: string;
  credential_id: string;
  expires_at: Date;
  factor_kind: "totp" | "passkey";
  webauthn_challenge: string | null;
  rp_id: string | null;
  origin: string | null;
};
const userColumns = `id,email,role,status,deleted_at AS "deletedAt",email_verified_at AS "emailVerifiedAt",auth_version AS "authVersion",password_hash AS "passwordHash",credential_scheme AS "credentialScheme"`;
const sessionColumns = `id,user_id AS "userId",purpose,auth_version AS "authVersion",expires_at AS "expiresAt",revoked_at AS "revokedAt",password_verified_at AS "passwordVerifiedAt",mfa_verified_at AS "mfaVerifiedAt",recovery_verified_at AS "recoveryVerifiedAt"`;
function reject(): never {
  throw new IdentityFailure("unauthenticated");
}

export class PostgresMfa implements MfaService {
  constructor(
    private readonly pool: Pool,
    private readonly sessions: PostgresIdentityStore,
    private readonly keys: MfaKeys,
    private readonly limiter: Pick<PostgresCredentials, "throttle">,
    private readonly passkeyConfig?: PasskeyConfig,
    private readonly preferredFactor: "totp" | "passkey" = "totp",
  ) {}
  private async now(tx: IdentityTransaction): Promise<Date> {
    return (await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now"))
      .rows[0].now;
  }
  private async input(
    token: string,
    source: string,
    action: "mfa" | "mfa_discovery" | "mfa_begin" = "mfa",
  ): Promise<void> {
    const owner = await liveSessionUserId(this.pool, token);
    // Whose bucket a try is charged to: the owner of a live session of any
    // purpose (the sign-in's second step comes from a restricted one), and
    // "invalid-session" for anything else — a signed-out, expired or
    // stale-version cookie never spends its former owner's budget. The
    // transaction re-checks everything; this hint only picks the bucket.
    // Discovery and begin each have their own bounded bucket: neither checks a
    // secret. Verification attempts share a budget across sessions and
    // challenges, including failed evidence.
    await this.limiter.throttle(action, source, owner ?? "invalid-session");
    if (!owner) reject();
  }
  private async locked(
    tx: IdentityTransaction,
    token: string,
    purpose: MfaPurpose | "authenticate",
  ) {
    const hint = (
      await tx.query<{ user_id: string }>(
        "SELECT user_id FROM sessions WHERE token_digest=$1",
        [digestToken(token)],
      )
    ).rows[0];
    if (!hint) reject();
    const user = (
      await tx.query<User>(
        `SELECT ${userColumns} FROM users WHERE id=$1 FOR UPDATE`,
        [hint.user_id],
      )
    ).rows[0];
    const session = (
      await tx.query<Session>(
        `SELECT ${sessionColumns} FROM sessions WHERE token_digest=$1 FOR UPDATE`,
        [digestToken(token)],
      )
    ).rows[0];
    if (!user || !session) reject();
    assertSession(user, session, await this.now(tx));
    assertMfaSession(user, session, purpose);
    return { user, session };
  }
  private async transaction<T>(
    fn: (tx: IdentityTransaction) => Promise<T>,
  ): Promise<T> {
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
  /*
   * `transaction` for the erase, whose outcome is never guessed: there is no
   * session left to look it up with. Whatever fails before COMMIT is sent
   * erased nothing. A COMMIT that fails or gets no answer may have done either,
   * so the account is read again on another connection. That read takes the
   * row's lock, so it waits for the first transaction to end and its answer is
   * final: no row, and the account is erased; the row, and nothing changed.
   */
  private async eraseTransaction<T>(
    userId: string,
    fn: (tx: IdentityTransaction) => Promise<T>,
  ): Promise<T> {
    const tx = await this.pool.connect();
    let result: T;
    try {
      await tx.query("BEGIN");
      result = await fn(tx);
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => undefined);
      tx.release();
      throw error;
    }
    let failure: unknown;
    try {
      // PostgreSQL answers ROLLBACK to the COMMIT of a failed transaction.
      if ((await tx.query("COMMIT")).command === "COMMIT") {
        tx.release();
        return result;
      }
      failure = new Error("The erase was rolled back at COMMIT.");
    } catch (error) {
      failure = error;
    }
    // Closed, not handed back: that also ends a transaction still open there.
    tx.release(true);
    const left = await this.transaction((again) =>
      again.query("SELECT 1 FROM users WHERE id=$1 FOR UPDATE", [userId]),
    ).catch(() => {
      throw new EraseOutcomeUnknown(failure);
    });
    if (left.rows.length > 0) throw failure;
    return result;
  }
  private async factor(
    tx: IdentityTransaction,
    userId: string,
  ): Promise<Factor | undefined> {
    return (
      await tx.query<Factor>(
        "SELECT a.*, c.key_id,c.ciphertext,c.last_verified_time_step FROM mfa_accounts a LEFT JOIN mfa_credentials c ON c.user_id=a.user_id WHERE a.user_id=$1 FOR UPDATE OF a",
        [userId],
      )
    ).rows[0];
  }
  private async hasEnabledFactor(tx: IdentityTransaction, userId: string) {
    return (
      (
        await tx.query(
          "SELECT 1 FROM mfa_credentials WHERE user_id=$1 AND enabled UNION ALL SELECT 1 FROM passkey_credentials WHERE user_id=$1",
          [userId],
        )
      ).rows.length > 0
    );
  }
  private async audit(tx: IdentityTransaction, userId: string, action: string) {
    await tx.query(
      "INSERT INTO identity_audit_events(actor_user_id,target_user_id,action) VALUES($1,$1,$2)",
      [userId, action],
    );
  }
  private async replaceCodes(tx: IdentityTransaction, factor: Factor) {
    const material = createRecoveryCodes(factor.user_id, factor.id);
    await tx.query("DELETE FROM mfa_recovery_codes WHERE user_id=$1", [
      factor.user_id,
    ]);
    await tx.query(
      "INSERT INTO mfa_recovery_codes(user_id,credential_id,set_version,code_digest) SELECT $1,$2,$3,unnest($4::text[])",
      [
        factor.user_id,
        factor.id,
        factor.recovery_set_version,
        material.digests,
      ],
    );
    return material.codes;
  }
  async actions(token: string, source: string) {
    await this.input(token, source, "mfa_discovery");
    return this.transaction(async (tx) => {
      const current = (
        await tx.query("SELECT purpose FROM sessions WHERE token_digest=$1", [
          digestToken(token),
        ])
      ).rows[0];
      if (!current) reject();
      const management = current.purpose === "full";
      const { user } = await this.locked(
        tx,
        token,
        management ? "reset" : "authenticate",
      );
      const account = await this.factor(tx, user.id);
      const passkey =
        (
          await tx.query("SELECT 1 FROM passkey_credentials WHERE user_id=$1", [
            user.id,
          ])
        ).rowCount === 1;
      return {
        enrollment: !account?.enabled,
        totp: !!account?.ciphertext && !!account.enabled,
        passkey,
        management,
        recovery: !!account?.enabled,
      };
    });
  }
  async begin(
    token: string,
    requested: MfaBeginPurpose,
    source: string,
  ): Promise<MfaBegin> {
    // Begin issues a challenge and checks no secret, so it spends the separate
    // `mfa_begin` budget; only completions spend the `mfa` guessing budget.
    await this.input(token, source, "mfa_begin");
    // Only a passkey is replaced, so the TOTP service never opens a replace. In
    // the passkey service a replace, like regenerate and reset, needs the stored
    // passkey below, so its options are authentication options for that passkey.
    if (requested === "replace" && this.preferredFactor !== "passkey") reject();
    return this.transaction(async (tx) => {
      const { user, session } = await this.locked(tx, token, requested);
      if (session.purpose === "password_verified")
        recentPassword(session.passwordVerifiedAt, await this.now(tx));
      // User lock serializes begin against all completions before factor locking.
      let factor = await this.factor(tx, user.id);
      const credential = (
        await tx.query<Passkey>(
          "SELECT * FROM passkey_credentials WHERE user_id=$1",
          [user.id],
        )
      ).rows[0];
      if (
        requested === "authenticate" &&
        factor?.enabled &&
        (this.preferredFactor === "passkey" ? !credential : !factor.ciphertext)
      )
        reject();
      let options: MfaBegin["options"];
      let uri: string | undefined, recoveryCodes: string[] | undefined;
      let action: MfaPurpose =
        requested === "authenticate" ? "login" : requested;
      if (requested === "authenticate" && !factor?.enabled) {
        if (await this.hasEnabledFactor(tx, user.id)) reject();
        action = "setup";
        // An abandoned setup can be restarted, but no endpoint can redisplay its
        // seed/codes. Replacing pending material invalidates all old challenges.
        await tx.query("DELETE FROM mfa_credentials WHERE user_id=$1", [
          user.id,
        ]);
        if (factor)
          await tx.query("DELETE FROM mfa_accounts WHERE id=$1", [factor.id]);
        const id = randomUUID();
        factor = (
          await tx.query<Factor>(
            "INSERT INTO mfa_accounts(id,user_id) VALUES($1,$2) RETURNING *",
            [id, user.id],
          )
        ).rows[0];
        if (this.preferredFactor === "totp") {
          const material = createTotp(this.keys, user.id, id, user.email);
          uri = material.uri;
          await tx.query(
            "INSERT INTO mfa_credentials(id,user_id,key_id,ciphertext) VALUES($1,$2,$3,$4)",
            [id, user.id, material.keyId, material.ciphertext],
          );
          recoveryCodes = await this.replaceCodes(tx, factor);
        }
      } else if (!factor?.enabled) reject();
      if (!factor) reject();
      const factorKind = this.preferredFactor;
      if (factorKind === "passkey") {
        if (!this.passkeyConfig || (action !== "setup" && !credential))
          reject();
        options = await passkeyOptions(this.passkeyConfig, user, credential);
      }
      const challenge = createOpaqueToken();
      await tx.query(
        "UPDATE mfa_challenges SET consumed_at=clock_timestamp() WHERE session_id=$1 AND purpose=$2 AND consumed_at IS NULL",
        [session.id, action],
      );
      const row = (
        await tx.query<{ expires_at: Date }>(
          `INSERT INTO mfa_challenges(user_id,session_id,credential_id,token_digest,purpose,auth_version,expires_at) VALUES($1,$2,$3,$4,$5,$6,least($7,clock_timestamp()+interval '5 minutes')) RETURNING expires_at`,
          [
            user.id,
            session.id,
            factor.id,
            digestToken(challenge),
            action,
            user.authVersion,
            session.expiresAt,
          ],
        )
      ).rows[0];
      await tx.query(
        "UPDATE mfa_challenges SET factor_kind=$2,webauthn_challenge=$3,rp_id=$4,origin=$5 WHERE token_digest=$1",
        [
          digestToken(challenge),
          factorKind,
          options?.challenge ?? null,
          this.passkeyConfig?.rpId ?? null,
          this.passkeyConfig?.origin ?? null,
        ],
      );
      await this.locked(tx, token, requested);
      const now = await this.now(tx);
      if (row.expires_at <= now) reject();
      const recoveryEvidence =
        session.recoveryVerifiedAt !== null &&
        session.recoveryVerifiedAt <= now &&
        session.recoveryVerifiedAt.getTime() >= now.getTime() - 600_000;
      return {
        challenge,
        action,
        expiresAt: row.expires_at.toISOString(),
        ...(uri ? { uri, recoveryCodes } : {}),
        recoveryEvidence,
        recoveryEvidenceExpiresAt: recoveryEvidence
          ? new Date(
              session.recoveryVerifiedAt!.getTime() + 600_000,
            ).toISOString()
          : undefined,
        factorKind,
        options,
      };
    });
  }
  private async challenge(
    tx: IdentityTransaction,
    token: unknown,
    user: User,
    session: Session,
    purpose: MfaPurpose,
  ): Promise<Challenge> {
    if (typeof token !== "string" || !isStrictOpaqueToken(token)) reject();
    const row = (
      await tx.query<Challenge>(
        `SELECT * FROM mfa_challenges WHERE token_digest=$1 AND user_id=$2 AND session_id=$3 AND auth_version=$4 AND purpose=$5 AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
        [digestToken(token), user.id, session.id, user.authVersion, purpose],
      )
    ).rows[0];
    if (!row || row.factor_kind !== this.preferredFactor) reject();
    if (
      row.factor_kind === "passkey" &&
      (!this.passkeyConfig ||
        row.rp_id !== this.passkeyConfig.rpId ||
        row.origin !== this.passkeyConfig.origin)
    )
      reject();
    return row;
  }
  private async evidence(
    tx: IdentityTransaction,
    user: User,
    factor: Factor,
    purpose: MfaPurpose,
    evidence: MfaEvidence,
    challenge: Challenge,
  ) {
    if (challenge.factor_kind === "passkey") {
      if (
        !this.passkeyConfig ||
        challenge.rp_id !== this.passkeyConfig.rpId ||
        challenge.origin !== this.passkeyConfig.origin ||
        !challenge.webauthn_challenge ||
        evidence.code !== undefined ||
        evidence.recoveryCode !== undefined
      )
        reject();
      const credential = (
        await tx.query<Passkey>(
          "SELECT * FROM passkey_credentials WHERE user_id=$1 FOR UPDATE",
          [user.id],
        )
      ).rows[0];
      if ((purpose === "setup") === !!credential) reject();
      const result = await verifyPasskey(
        this.passkeyConfig,
        challenge.webauthn_challenge,
        user.id,
        evidence.response,
        credential,
      );
      if (
        !Number.isSafeInteger(result.counter) ||
        result.counter < 0 ||
        result.counter > 4294967295
      )
        reject();
      if (purpose === "setup") {
        await tx.query(
          "INSERT INTO passkey_credentials(id,user_id,account_id,public_key,counter,backup_eligible,backed_up) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            result.id,
            user.id,
            factor.id,
            result.publicKey,
            result.counter,
            result.backupEligible,
            result.backedUp,
          ],
        );
      } else {
        await tx.query(
          "UPDATE passkey_credentials SET counter=$2,backed_up=$3,updated_at=clock_timestamp() WHERE id=$1",
          [result.id, result.counter, result.backedUp],
        );
      }
      return;
    }
    const recovery = evidence.recoveryCode !== undefined;
    if (
      recovery &&
      (purpose === "setup" ||
        purpose === "login" ||
        evidence.code !== undefined)
    )
      reject();
    if (!recovery && purpose === "recovery") reject();
    if (recovery) {
      if (evidence.response !== undefined) reject();
      const digest = recoveryDigest(user.id, factor.id, evidence.recoveryCode);
      const result = await tx.query(
        `UPDATE mfa_recovery_codes SET consumed_at=clock_timestamp() WHERE user_id=$1 AND credential_id=$2 AND set_version=$3 AND code_digest=$4 AND consumed_at IS NULL RETURNING id`,
        [user.id, factor.id, factor.recovery_set_version, digest],
      );
      if (result.rowCount !== 1) reject();
      await this.audit(tx, user.id, "mfa_recovery_consumed");
    } else {
      if (
        !factor.ciphertext ||
        !factor.key_id ||
        evidence.response !== undefined
      )
        reject();
      const secret = decryptTotp(
        this.keys,
        user.id,
        factor.id,
        factor.key_id,
        factor.ciphertext,
      );
      const step = await verifyTotp(
        secret,
        evidence.code,
        await this.now(tx),
        factor.last_verified_time_step === null
          ? null
          : Number(factor.last_verified_time_step),
      );
      await tx.query(
        "UPDATE mfa_credentials SET last_verified_time_step=$2,updated_at=clock_timestamp() WHERE id=$1",
        [factor.id, step],
      );
    }
  }
  private async consume(tx: IdentityTransaction, challenge: Challenge) {
    const result = await tx.query(
      "UPDATE mfa_challenges SET consumed_at=clock_timestamp() WHERE id=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING id",
      [challenge.id],
    );
    if (result.rowCount !== 1) reject();
  }
  async complete(
    token: string,
    challengeToken: unknown,
    purpose: MfaPurpose,
    evidence: MfaEvidence,
    source: string,
  ): ReturnType<MfaService["complete"]> {
    await this.input(token, source);
    // The two passkey-replace stages take their own paths after the shared
    // budget above; every older purpose keeps exactly the path below.
    if (purpose === "replace")
      return this.replaceProof(token, challengeToken, evidence);
    if (purpose === "replace_finish")
      return this.replaceFinish(token, challengeToken, evidence);
    if (
      !["setup", "login", "recovery", "regenerate", "reset", "delete"].includes(
        purpose,
      )
    )
      reject();
    if (purpose === "setup" || purpose === "login" || purpose === "recovery") {
      let recoveryCodes: string[] | undefined;
      let passwordProof: Date | null = null;
      const issued = await this.sessions.rotateSession(
        token,
        "full",
        {
          verify: async (_context, tx) => {
            const { user, session } = await this.locked(tx, token, purpose);
            passwordProof = session.passwordVerifiedAt;
            const challenge = await this.challenge(
              tx,
              challengeToken,
              user,
              session,
              purpose,
            );
            const factor = await this.factor(tx, user.id);
            if (
              !factor ||
              factor.id !== challenge.credential_id ||
              factor.enabled !== (purpose !== "setup")
            )
              reject();
            if (
              purpose === "setup" &&
              (await this.hasEnabledFactor(tx, user.id))
            )
              reject();
            await this.evidence(tx, user, factor, purpose, evidence, challenge);
            if (purpose === "setup") {
              await tx.query(
                "UPDATE mfa_accounts SET enabled=true WHERE id=$1",
                [factor.id],
              );
              if (challenge.factor_kind === "totp")
                await tx.query(
                  "UPDATE mfa_credentials SET enabled=true,updated_at=clock_timestamp() WHERE id=$1",
                  [factor.id],
                );
              else recoveryCodes = await this.replaceCodes(tx, factor);
            }
            await this.audit(tx, user.id, `mfa_${purpose}`);
            await this.consume(tx, challenge);
            const now = await this.now(tx);
            if (session.expiresAt <= now || challenge.expires_at <= now)
              reject();
            return {
              passwordVerifiedAt: recentPassword(
                session.passwordVerifiedAt,
                now,
              ),
              mfaVerifiedAt: now,
              recoveryVerifiedAt: purpose === "recovery" ? now : undefined,
            };
          },
        },
        async (tx) => {
          const source = (
            await tx.query<{ expires_at: Date; revoked_at: Date | null }>(
              "SELECT expires_at,revoked_at FROM sessions WHERE token_digest=$1",
              [digestToken(token)],
            )
          ).rows[0];
          const challenge = (
            await tx.query<{ expires_at: Date; consumed_at: Date | null }>(
              "SELECT expires_at,consumed_at FROM mfa_challenges WHERE token_digest=$1",
              [digestToken(String(challengeToken))],
            )
          ).rows[0];
          const authority = (
            await tx.query(
              "SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_digest=$1 AND s.auth_version=u.auth_version AND u.status='active' AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL",
              [digestToken(token)],
            )
          ).rowCount;
          const current = await this.now(tx);
          recentPassword(passwordProof, current);
          if (
            authority !== 1 ||
            !source ||
            source.expires_at <= current ||
            !challenge ||
            !challenge.consumed_at ||
            challenge.expires_at <= current
          )
            reject();
        },
      );
      return {
        issued,
        recoveryCodes,
        recoveryEvidence: purpose === "recovery",
      };
    }
    if (purpose === "delete") {
      // A recovery code works by signing in with it first, as the page says.
      if (evidence.recoveryCode !== undefined) reject();
      // Who may not erase themselves is told so whatever password they typed.
      await this.transaction((tx) => this.locked(tx, token, purpose));
    }
    // Verify expensive password hashing outside locks, then compare the exact
    // credential and version under the user lock before consuming MFA evidence.
    const snapshot = (
      await this.pool.query<User>(
        `SELECT ${userColumns} FROM users WHERE id=(SELECT user_id FROM sessions WHERE token_digest=$1)`,
        [digestToken(token)],
      )
    ).rows[0];
    if (
      !snapshot ||
      !(await verifyPlainPassword(
        validatePassword(evidence.password, false),
        snapshot,
      ))
    )
      reject();
    const verifiedAt = Date.now();
    const manage = async (tx: IdentityTransaction) => {
      const { user, session } = await this.locked(tx, token, purpose);
      if (
        user.passwordHash !== snapshot.passwordHash ||
        user.credentialScheme !== snapshot.credentialScheme ||
        user.authVersion !== snapshot.authVersion ||
        Date.now() - verifiedAt > 300_000
      )
        reject();
      const challenge = await this.challenge(
        tx,
        challengeToken,
        user,
        session,
        purpose,
      );
      const factor = await this.factor(tx, user.id);
      if (!factor?.enabled || factor.id !== challenge.credential_id) reject();
      const now = await this.now(tx);
      const recentRecovery =
        session.recoveryVerifiedAt !== null &&
        session.recoveryVerifiedAt <= now &&
        session.recoveryVerifiedAt.getTime() >= now.getTime() - 600_000;
      if (!recentRecovery)
        await this.evidence(tx, user, factor, purpose, evidence, challenge);
      else
        await tx.query(
          "UPDATE sessions SET recovery_verified_at=NULL WHERE id=$1 AND recovery_verified_at IS NOT NULL",
          [session.id],
        );
      // An erase leaves one audit row of its own, which names nobody.
      if (purpose !== "delete") await this.audit(tx, user.id, `mfa_${purpose}`);
      await this.consume(tx, challenge);
      await this.locked(tx, token, purpose);
      if (purpose === "delete") {
        // Before the erase, not after it: the rows that carry these go too.
        const provenAt = await this.now(tx);
        if (
          Date.now() - verifiedAt > 300_000 ||
          (recentRecovery &&
            session.recoveryVerifiedAt!.getTime() + 600_000 <=
              provenAt.getTime()) ||
          session.expiresAt <= provenAt ||
          challenge.expires_at <= provenAt
        )
          reject();
        await eraseAccount(tx, user.id, "owner");
        return { deleted: true, recoveryEvidence: false };
      }
      if (purpose === "regenerate") {
        factor.recovery_set_version++;
        await tx.query(
          "UPDATE mfa_accounts SET recovery_set_version=$2 WHERE id=$1",
          [factor.id, factor.recovery_set_version],
        );
        await tx.query(
          "UPDATE mfa_credentials SET recovery_set_version=$2,updated_at=clock_timestamp() WHERE id=$1",
          [factor.id, factor.recovery_set_version],
        );
        const recoveryCodes = await this.replaceCodes(tx, factor);
        const final = await this.locked(tx, token, purpose);
        if (
          final.user.passwordHash !== snapshot.passwordHash ||
          final.user.credentialScheme !== snapshot.credentialScheme ||
          final.user.authVersion !== snapshot.authVersion
        )
          reject();
        const finalChallenge = (
          await tx.query<Challenge>(
            "SELECT * FROM mfa_challenges WHERE id=$1",
            [challenge.id],
          )
        ).rows[0];
        const finishedAt = await this.now(tx);
        if (!finalChallenge || finalChallenge.expires_at <= finishedAt)
          reject();
        if (
          challenge.expires_at <= finishedAt ||
          Date.now() - verifiedAt > 300_000 ||
          (recentRecovery &&
            session.recoveryVerifiedAt!.getTime() + 600_000 <=
              finishedAt.getTime())
        )
          reject();
        return { recoveryCodes, recoveryEvidence: false };
      }
      await tx.query(
        "UPDATE users SET auth_version=auth_version+1,updated_at=clock_timestamp() WHERE id=$1",
        [user.id],
      );
      // The administrator reset runs the same statements, so the two paths
      // cannot clear different sets of factors, sessions, tokens or mail.
      await clearIdentityMaterial(tx, user.id);
      const current = (
        await tx.query<User>(`SELECT ${userColumns} FROM users WHERE id=$1`, [
          user.id,
        ])
      ).rows[0];
      const finishedAt = await this.now(tx);
      if (
        Date.now() - verifiedAt > 300_000 ||
        (recentRecovery &&
          session.recoveryVerifiedAt!.getTime() + 600_000 <=
            finishedAt.getTime()) ||
        session.expiresAt <= finishedAt ||
        challenge.expires_at <= finishedAt ||
        current.passwordHash !== snapshot.passwordHash ||
        current.credentialScheme !== snapshot.credentialScheme ||
        current.authVersion !== user.authVersion + 1 ||
        current.status !== "active" ||
        current.deletedAt ||
        !current.emailVerifiedAt
      )
        reject();
      return { reset: true, recoveryEvidence: false };
    };
    return purpose === "delete"
      ? this.eraseTransaction(snapshot.id, manage)
      : this.transaction(manage);
  }
  /*
   * Passkey replace, stage one (epic 9 story 2). The proof is the management
   * proof, taken exactly as regenerate and reset take it: the current password,
   * hashed outside the locks and re-compared under them for at most five
   * minutes, plus an assertion from the stored passkey — or, within ten minutes
   * of a recovery-code sign-in, the session's one-use recovery evidence, which
   * this uses up. A proof that holds is consumed and answered with the
   * registration stage. The stored passkey, the recovery codes, the sessions and
   * auth_version stay as they are until stage two.
   */
  private async replaceProof(
    token: string,
    challengeToken: unknown,
    evidence: MfaEvidence,
  ): Promise<{ stage: MfaReplaceStage; recoveryEvidence: false }> {
    const config = this.passkeyConfig;
    if (
      this.preferredFactor !== "passkey" ||
      !config ||
      evidence.code !== undefined ||
      evidence.recoveryCode !== undefined
    )
      reject();
    const snapshot = (
      await this.pool.query<User>(
        `SELECT ${userColumns} FROM users WHERE id=(SELECT user_id FROM sessions WHERE token_digest=$1)`,
        [digestToken(token)],
      )
    ).rows[0];
    if (
      !snapshot ||
      !(await verifyPlainPassword(
        validatePassword(evidence.password, false),
        snapshot,
      ))
    )
      reject();
    const verifiedAt = Date.now();
    return this.transaction(async (tx) => {
      const { user, session } = await this.locked(tx, token, "replace");
      if (
        user.passwordHash !== snapshot.passwordHash ||
        user.credentialScheme !== snapshot.credentialScheme ||
        user.authVersion !== snapshot.authVersion ||
        Date.now() - verifiedAt > 300_000
      )
        reject();
      const challenge = await this.challenge(
        tx,
        challengeToken,
        user,
        session,
        "replace",
      );
      const factor = await this.factor(tx, user.id);
      if (!factor?.enabled || factor.id !== challenge.credential_id) reject();
      // Only an account that signs in with a passkey has one to replace.
      const stored = (
        await tx.query<Passkey>(
          "SELECT * FROM passkey_credentials WHERE user_id=$1 FOR UPDATE",
          [user.id],
        )
      ).rows[0];
      if (!stored) reject();
      const now = await this.now(tx);
      const recentRecovery =
        session.recoveryVerifiedAt !== null &&
        session.recoveryVerifiedAt <= now &&
        session.recoveryVerifiedAt.getTime() >= now.getTime() - 600_000;
      if (!recentRecovery)
        await this.evidence(tx, user, factor, "replace", evidence, challenge);
      else
        await tx.query(
          "UPDATE sessions SET recovery_verified_at=NULL WHERE id=$1 AND recovery_verified_at IS NOT NULL",
          [session.id],
        );
      await this.consume(tx, challenge);
      // The registration stage exists only from here: setup's options, bound
      // like every challenge to this user, session and auth_version for at most
      // five minutes, and one live stage per session.
      const options = await registrationOptions(config, user);
      const stage = createOpaqueToken();
      await tx.query(
        "UPDATE mfa_challenges SET consumed_at=clock_timestamp() WHERE session_id=$1 AND purpose='replace_finish' AND consumed_at IS NULL",
        [session.id],
      );
      const row = (
        await tx.query<{ expires_at: Date }>(
          `INSERT INTO mfa_challenges(user_id,session_id,credential_id,token_digest,purpose,auth_version,expires_at,factor_kind,webauthn_challenge,rp_id,origin) VALUES($1,$2,$3,$4,'replace_finish',$5,least($6,clock_timestamp()+interval '5 minutes'),'passkey',$7,$8,$9) RETURNING expires_at`,
          [
            user.id,
            session.id,
            factor.id,
            digestToken(stage),
            user.authVersion,
            session.expiresAt,
            options.challenge,
            config.rpId,
            config.origin,
          ],
        )
      ).rows[0];
      const final = await this.locked(tx, token, "replace");
      const finishedAt = await this.now(tx);
      if (
        final.user.passwordHash !== snapshot.passwordHash ||
        final.user.credentialScheme !== snapshot.credentialScheme ||
        final.user.authVersion !== snapshot.authVersion ||
        challenge.expires_at <= finishedAt ||
        row.expires_at <= finishedAt ||
        Date.now() - verifiedAt > 300_000 ||
        (recentRecovery &&
          session.recoveryVerifiedAt!.getTime() + 600_000 <=
            finishedAt.getTime())
      )
        reject();
      return {
        stage: {
          challenge: stage,
          action: "replace_finish",
          expiresAt: row.expires_at.toISOString(),
          factorKind: "passkey",
          options,
        },
        recoveryEvidence: false,
      };
    });
  }
  /*
   * Passkey replace, stage two: the registration the proof unlocked. The stage
   * must be this session's own — same user, session and auth_version,
   * unexpired, unconsumed — and the swap is one transaction: the stored passkey
   * out, the new one in, the stage consumed and `mfa_replace` audited. Any
   * failure rolls all of it back, so the old passkey keeps signing in. Recovery
   * codes, sessions and auth_version are untouched.
   */
  private async replaceFinish(
    token: string,
    challengeToken: unknown,
    evidence: MfaEvidence,
  ): Promise<{ replaced: true; recoveryEvidence: false }> {
    const config = this.passkeyConfig;
    if (
      this.preferredFactor !== "passkey" ||
      !config ||
      evidence.password !== undefined ||
      evidence.code !== undefined ||
      evidence.recoveryCode !== undefined
    )
      reject();
    return this.transaction(async (tx) => {
      const { user, session } = await this.locked(
        tx,
        token,
        "replace_finish",
      );
      const challenge = await this.challenge(
        tx,
        challengeToken,
        user,
        session,
        "replace_finish",
      );
      const factor = await this.factor(tx, user.id);
      if (
        !factor?.enabled ||
        factor.id !== challenge.credential_id ||
        !challenge.webauthn_challenge
      )
        reject();
      const stored = (
        await tx.query<Passkey>(
          "SELECT * FROM passkey_credentials WHERE user_id=$1 FOR UPDATE",
          [user.id],
        )
      ).rows[0];
      if (!stored) reject();
      // Without a stored credential the verifier checks a registration, with
      // exactly setup's origin, RP ID and user-verification requirements.
      const created = await verifyPasskey(
        config,
        challenge.webauthn_challenge,
        user.id,
        evidence.response,
      );
      if (
        !Number.isSafeInteger(created.counter) ||
        created.counter < 0 ||
        created.counter > 4294967295
      )
        reject();
      await tx.query("DELETE FROM passkey_credentials WHERE user_id=$1", [
        user.id,
      ]);
      await tx.query(
        "INSERT INTO passkey_credentials(id,user_id,account_id,public_key,counter,backup_eligible,backed_up) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          created.id,
          user.id,
          factor.id,
          created.publicKey,
          created.counter,
          created.backupEligible,
          created.backedUp,
        ],
      );
      await this.audit(tx, user.id, "mfa_replace");
      await this.consume(tx, challenge);
      // A stage proved against the passkey just swapped out must not swap out
      // its replacement: every other live stage of this user, from any session,
      // ends with this one.
      await tx.query(
        "UPDATE mfa_challenges SET consumed_at=clock_timestamp() WHERE user_id=$1 AND purpose='replace_finish' AND consumed_at IS NULL",
        [user.id],
      );
      const final = await this.locked(tx, token, "replace_finish");
      const finishedAt = await this.now(tx);
      if (
        final.user.authVersion !== user.authVersion ||
        session.expiresAt <= finishedAt ||
        challenge.expires_at <= finishedAt
      )
        reject();
      return { replaced: true, recoveryEvidence: false };
    });
  }
}
