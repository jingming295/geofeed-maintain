import { isIP } from "node:net";
import type { Pool, PoolClient } from "pg";
import { PostgresConfigError } from "./config";
import { PostgresIdentityStore, type PasswordChange } from "./identity-store";
import {
  countBuckets,
  hashBucketPart,
  RateLimitFailure,
  type Queryable,
  type RateBucket,
} from "./rate-limit";
import { enqueueIdentityToken, type TokenPurpose } from "./identity-tokens";
import { IdentityFailure } from "../../modules/identity/domain/policy";
import {
  digestToken,
  isStrictOpaqueToken,
} from "../../modules/identity/application/service";
import {
  dummyPasswordVerify,
  hashPlainPassword,
  normalizeEmail,
  validatePassword,
  verifyPlainPassword,
  type Credential,
} from "../../modules/identity/application/password";
import type { MailKeys } from "../mail/crypto";

type User = Credential & {
  id: string;
  email: string;
  authVersion: number;
  status: string;
  deletedAt: Date | null;
  emailVerifiedAt: Date | null;
};
const columns = `id,email,password_hash AS "passwordHash",credential_scheme AS "credentialScheme",auth_version AS "authVersion",status,deleted_at AS "deletedAt",email_verified_at AS "emailVerifiedAt"`;
export type { TokenPurpose } from "./identity-tokens";
export type PasswordAction =
  | "register"
  | "login"
  | "verify-email"
  | "resend-verification"
  | "request-reset"
  | "reset-password"
  | "change-password";
export { RateLimitFailure };

/**
 * Where a try came from. `value` keys the `source:` and `pair` buckets as it
 * always has; `perClient` is true only when it is the client's own IP
 * (`IDENTITY_SOURCE_MODE=trusted-ingress`), which turns on the per-IP buckets.
 * A bare string is a shared source: no per-IP bucket, the safe default.
 */
export type Source = string | { value: string; perClient: boolean };

/** Per client IP defaults, per 15 minutes. */
export const perClientLimits = { register: 5, login: 100, mail: 10 } as const;

/** Default distributed sign-in cap per account, per 15 minutes. */
export const defaultLoginAccountLimit = 100;

export type IdentityRateLimitConfig = {
  perClient: { register: number; login: number; mail: number };
  loginAccount: number;
};

export const defaultIdentityRateLimits: IdentityRateLimitConfig = {
  perClient: { ...perClientLimits },
  loginAccount: defaultLoginAccountLimit,
};

function parseLimit(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (!/^[1-9][0-9]*$/.test(trimmed))
    throw new PostgresConfigError(`${name} must be an integer in 1..10000.`);
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000)
    throw new PostgresConfigError(`${name} must be an integer in 1..10000.`);
  return parsed;
}

/**
 * Reads optional per-IP and login-account rate-limit overrides from the
 * environment. Absent or blank variables fall back to defaults.
 */
export function readIdentityRateLimits(
  env: Record<string, string | undefined> = process.env,
): IdentityRateLimitConfig {
  return {
    perClient: {
      register: parseLimit(
        env.IDENTITY_REGISTER_IP_LIMIT,
        "IDENTITY_REGISTER_IP_LIMIT",
        perClientLimits.register,
      ),
      login: parseLimit(
        env.IDENTITY_LOGIN_IP_LIMIT,
        "IDENTITY_LOGIN_IP_LIMIT",
        perClientLimits.login,
      ),
      mail: parseLimit(
        env.IDENTITY_MAIL_IP_LIMIT,
        "IDENTITY_MAIL_IP_LIMIT",
        perClientLimits.mail,
      ),
    },
    loginAccount: parseLimit(
      env.IDENTITY_LOGIN_ACCOUNT_LIMIT,
      "IDENTITY_LOGIN_ACCOUNT_LIMIT",
      defaultLoginAccountLimit,
    ),
  };
}
/**
 * Whose per-IP budget a source spends. IPv4 is the address itself. IPv6 is
 * its /64: one client usually holds a whole /64 and can rotate addresses
 * inside it, so a /128 key would give it a fresh budget per address. An
 * IPv4-mapped IPv6 address counts as its IPv4. Only the per-IP buckets use
 * this; `source:` and `pair` keep the full address.
 */
export function perClientKey(source: string): string {
  const bare = source.replace(/^\[(.*)\]$/, "$1");
  if (isIP(bare) !== 6) return source;
  // URL serialization compresses and writes any dotted tail in hex.
  const host = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  const [head, tail] = host.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  const n = groups.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff)
    return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join(".");
  return `${n
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

const clientSource = (from: Source) =>
  typeof from === "string" ? { value: from, perClient: false } : from;

/** The credential a sign-in password just matched; `confirmPassword` takes it back. */
export type ProvenPassword = Pick<
  User,
  "id" | "passwordHash" | "credentialScheme" | "authVersion"
>;

/**
 * Proves a signed-in account's own password before a write that asks for it
 * again (change the password, save the email settings). Outside every lock,
 * because Argon2 is slow, whatever the credential's scheme; the write then
 * hands the result to `confirmPassword`. The caller counts the try first.
 * The password is only checked for its bounds (an older one may be shorter
 * than today's rule); a wrong one is `unauthenticated`.
 */
export async function provePassword(
  q: Queryable,
  userId: string,
  input: unknown,
): Promise<ProvenPassword> {
  const password = validatePassword(input, false);
  const user = (
    await q.query<User>(`SELECT ${columns} FROM users WHERE id=$1`, [userId])
  ).rows[0];
  if (!user || !(await verifyPlainPassword(password, user)))
    throw new IdentityFailure("unauthenticated");
  return user;
}

/**
 * Under the write's locks: the credential must still be exactly the one just
 * proved (account, hash, scheme and `auth_version`). A change that committed in
 * between has moved it, and wins: the write is refused and nothing is written.
 */
export async function confirmPassword(
  tx: Queryable,
  userId: string,
  proven: ProvenPassword,
): Promise<void> {
  const row = (
    await tx.query<User>(`SELECT ${columns} FROM users WHERE id=$1`, [userId])
  ).rows[0];
  if (
    !row ||
    row.id !== proven.id ||
    row.passwordHash !== proven.passwordHash ||
    row.credentialScheme !== proven.credentialScheme ||
    row.authVersion !== proven.authVersion
  )
    throw new IdentityFailure("unauthenticated");
}

export class PostgresCredentials {
  constructor(
    private readonly pool: Pool,
    private readonly sessions: PostgresIdentityStore,
    private readonly mail: { keys: MailKeys; origin: string },
    private readonly limits: IdentityRateLimitConfig = defaultIdentityRateLimits,
  ) {}

  private async transaction<T>(
    callback: (tx: PoolClient) => Promise<T>,
  ): Promise<T> {
    const tx = await this.pool.connect();
    try {
      await tx.query("BEGIN");
      const result = await callback(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      tx.release();
    }
  }

  // Counters commit even on rejection; the shared upsert (`rate-limit.ts`)
  // locks all sorted buckets, so parallel failures cannot race past the fixed
  // window or reset it. A refused try counts on every bucket it touched.
  //
  // Per client IP (owner decision, 2026-11-22), only when the source is the
  // client's own IP (`trusted-ingress`): sign-in 100 here, signup and mail in
  // `throttleMail` below. In `shared` mode every client has the same source,
  // so these keys would be site-wide caps; there they are skipped and only the
  // buckets below apply.
  //
  // Answers the longest wait among the buckets this try filled (0 for none),
  // which `throttleMail` carries on.
  async throttle(
    action:
      PasswordAction | "email-settings" | "mfa" | "mfa_discovery" | "mfa_begin",
    from: Source,
    account: string,
  ): Promise<number> {
    const hash = hashBucketPart;
    const { value: source, perClient } = clientSource(from);
    if (action === "login") {
      const sourceBuckets: RateBucket[] = [
        { key: `source:${hash(source)}`, limit: 1000 },
        {
          key: `login:pair:${hash(JSON.stringify([source, account]))}`,
          limit: 10,
        },
      ];
      if (perClient)
        sourceBuckets.push({
          key: `login:ip:${hash(perClientKey(source))}`,
          limit: this.limits.perClient.login,
        });
      // Check source/pair/IP limits first so a single abusive IP cannot spend
      // the shared `login:account` budget and lock an account out globally.
      // The account bucket itself is deliberately NOT counted here: a login
      // try's account budget is charged only when the password fails, and a
      // successful sign-in clears it (red-team E2-F5) — the lockout then only
      // ever applies to failed tries, so knowing an address can never lock out
      // a owner who still has the password.
      return countBuckets(this.pool, sourceBuckets);
    }
    const buckets = [
      { key: `source:${hash(source)}`, limit: 1000 },
      {
        key: `${action}:account:${hash(account)}`,
        limit: ["mfa_discovery", "mfa_begin"].includes(action)
          ? 120
          : action === "mfa"
            ? 20
            : 10,
      },
      {
        key: `${action}:pair:${hash(JSON.stringify([source, account]))}`,
        limit: ["mfa_discovery", "mfa_begin"].includes(action)
          ? 60
          : action === "mfa"
            ? 10
            : 5,
      },
    ];
    return countBuckets(this.pool, buckets);
  }

  // The per-IP signup and mail budgets: signup 5, and one `mail:ip` bucket of
  // 10 that signup, resend-verification and request-reset share, so one client
  // cannot send mail to arbitrary addresses. Counted on its own once the input
  // is valid, so a typo spends neither, and always before the account is
  // looked up: whether it counts must never say which addresses are registered.
  // `wait` is what `throttle` answered for the same try.
  private async throttleMail(
    action: "register" | "resend-verification" | "request-reset",
    from: Source,
    wait: number,
  ): Promise<void> {
    const { value: source, perClient } = clientSource(from);
    if (!perClient) return;
    const ip = hashBucketPart(perClientKey(source));
    const buckets: RateBucket[] = [
      { key: `mail:ip:${ip}`, limit: this.limits.perClient.mail },
    ];
    if (action === "register")
      buckets.push({
        key: `register:ip:${ip}`,
        limit: this.limits.perClient.register,
      });
    await countBuckets(this.pool, buckets, wait);
  }

  private async emailInput(
    action: PasswordAction,
    source: Source,
    input: unknown,
  ): Promise<{ email: string; wait: number }> {
    // Invalid inputs consume these limits as well, before password
    // validation/hashing; the per-IP signup and mail ones count valid input only.
    const bucket =
      typeof input === "string"
        ? input.trim().toLowerCase().slice(0, 254)
        : "invalid";
    const wait = await this.throttle(action, source, bucket);
    return { email: normalizeEmail(input), wait };
  }
  private async enqueue(
    tx: PoolClient,
    user: User,
    purpose: TokenPurpose,
  ): Promise<void> {
    await enqueueIdentityToken(tx, user, purpose, this.mail);
  }
  async register(
    input: unknown,
    password: unknown,
    source: Source,
  ): Promise<void> {
    const { email, wait } = await this.emailInput("register", source, input);
    const valid = validatePassword(password);
    await this.throttleMail("register", source, wait);
    // Red-team E6-F1: a site-wide signup budget. The per-IP buckets fall when
    // the edge trusts a forged header; this one has no source part, so header
    // rotation cannot buy more of it. 200 new accounts per shared window is far
    // above any legitimate single-operator signup use and one deny misses no
    // honest request (retried keys join, and the window rolls every 15 min).
    await countBuckets(this.pool, [{ key: "register:total", limit: 200 }]);
    const passwordHash = await hashPlainPassword(valid);
    await this.transaction(async (tx) => {
      const user = (
        await tx.query<User>(
          `INSERT INTO users(email,password_hash,credential_scheme) VALUES($1,$2,'argon2id') ON CONFLICT(email) DO NOTHING RETURNING ${columns}`,
          [email, passwordHash],
        )
      ).rows[0];
      if (user) await this.enqueue(tx, user, "verify_email");
    });
  }
  async requestMail(
    input: unknown,
    purpose: TokenPurpose,
    source: Source,
  ): Promise<void> {
    const action =
      purpose === "verify_email" ? "resend-verification" : "request-reset";
    const { email, wait } = await this.emailInput(action, source, input);
    await this.throttleMail(action, source, wait);
    await this.transaction(async (tx) => {
      const user = (
        await tx.query<User>(
          `SELECT ${columns} FROM users WHERE email=$1 FOR UPDATE`,
          [email],
        )
      ).rows[0];
      if (
        !user ||
        user.deletedAt ||
        user.status === "disabled" ||
        (purpose === "verify_email" && user.emailVerifiedAt)
      )
        return;
      await this.enqueue(tx, user, purpose);
    });
  }
  // `deviceLabel` is the coarse "Browser · OS" the HTTP adapter read from the
  // request (story 9.3); it rides on the session and decides nothing here.
  async login(
    input: unknown,
    passwordInput: unknown,
    source: Source,
    deviceLabel: string | null = null,
  ) {
    const { email } = await this.emailInput("login", source, input);
    const password = validatePassword(passwordInput, false);
    const user = (
      await this.pool.query<User>(
        `SELECT ${columns} FROM users WHERE email=$1`,
        [email],
      )
    ).rows[0];
    if (!user) {
      await dummyPasswordVerify(password);
      throw new IdentityFailure("unauthenticated");
    }
    if (
      !(await verifyPlainPassword(password, user)) ||
      user.deletedAt ||
      user.status === "disabled"
    ) {
      // Red-team E2-F5: only a failed try against a real account spends its
      // account budget — the pre-check above no longer counts it, so a
      // successful sign-in is what can clear it again.
      await countBuckets(this.pool, [
        {
          key: `login:account:${hashBucketPart(email)}`,
          limit: this.limits.loginAccount,
        },
      ]);
      throw new IdentityFailure("unauthenticated");
    }
    // Expensive Argon2 work stays outside user locks; equality below proves the
    // exact credential just verified is still current before upgrading/issuing.
    const upgrade =
      user.credentialScheme !== "argon2id"
        ? await hashPlainPassword(password)
        : undefined;
    let issued;
    try {
      issued = await this.sessions.passwordSession(
        user.id,
        {
          verify: async (context, tx) => {
            const current = (
              await tx.query<User>(`SELECT ${columns} FROM users WHERE id=$1`, [
                context.userId,
              ])
            ).rows[0];
            if (
              !current ||
              current.passwordHash !== user.passwordHash ||
              current.credentialScheme !== user.credentialScheme ||
              current.authVersion !== user.authVersion
            )
              throw new IdentityFailure("unauthenticated");
            if (upgrade)
              await tx.query(
                "UPDATE users SET password_hash=$2,credential_scheme='argon2id',updated_at=clock_timestamp() WHERE id=$1",
                [user.id, upgrade],
              );
            return {
              passwordVerifiedAt: (
                await tx.query("SELECT clock_timestamp() AS now")
              ).rows[0].now as Date,
            };
          },
        },
        deviceLabel,
      );
    } catch (error) {
      // A race that failed after the password matched still counts as a
      // failed try for the account budget; anything else (infrastructure)
      // does not.
      if (error instanceof IdentityFailure)
        await countBuckets(this.pool, [
          {
            key: `login:account:${hashBucketPart(email)}`,
            limit: this.limits.loginAccount,
          },
        ]);
      throw error;
    }
    // Red-team E2-F5: a successful sign-in clears the account's login-failure
    // budget. The `login:account` lockout then only ever applies to *failed*
    // tries, so knowing an address cannot lock its owner out of a password
    // they still have. The source/pair/IP buckets stay: one abusive source
    // remains throttled even after the owner signs in.
    await this.pool.query(
      "DELETE FROM identity_rate_counters WHERE bucket=$1",
      [`login:account:${hashBucketPart(email)}`],
    );
    return issued;
  }
  private async tokenInput(
    action: PasswordAction,
    token: unknown,
    source: string,
  ): Promise<string> {
    const valid = typeof token === "string" && isStrictOpaqueToken(token);
    const hint = valid
      ? (
          await this.pool.query(
            "SELECT user_id FROM identity_tokens WHERE token_digest=$1",
            [digestToken(token)],
          )
        ).rows[0]
      : undefined;
    await this.throttle(action, source, hint?.user_id ?? "invalid-token");
    if (!valid) throw new IdentityFailure("invalid_request");
    return token;
  }
  private async consume(
    tx: PoolClient,
    token: string,
    purpose: TokenPurpose,
  ): Promise<User> {
    const hint = (
      await tx.query(
        "SELECT user_id FROM identity_tokens WHERE token_digest=$1",
        [digestToken(token)],
      )
    ).rows[0];
    if (!hint) throw new IdentityFailure("invalid_request");
    const user = (
      await tx.query<User>(
        `SELECT ${columns} FROM users WHERE id=$1 FOR UPDATE`,
        [hint.user_id],
      )
    ).rows[0];
    if (!user || user.deletedAt || user.status === "disabled")
      throw new IdentityFailure("invalid_request");
    const result = await tx.query(
      `UPDATE identity_tokens SET consumed_at=clock_timestamp() WHERE token_digest=$1 AND user_id=$2 AND purpose=$3 AND auth_version=$4 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,
      [digestToken(token), user.id, purpose, user.authVersion],
    );
    if (result.rowCount !== 1) throw new IdentityFailure("invalid_request");
    return user;
  }
  private async revokeTokens(
    tx: Pick<PoolClient, "query">,
    id: string,
    purpose?: TokenPurpose,
  ): Promise<void> {
    await tx.query(
      "UPDATE identity_tokens SET consumed_at=coalesce(consumed_at,clock_timestamp()) WHERE user_id=$1 AND ($2::text IS NULL OR purpose=$2)",
      [id, purpose ?? null],
    );
    await tx.query(
      `UPDATE mail_outbox SET state='cancelled',ciphertext=NULL,lease_until=NULL,finished_at=clock_timestamp(),fence=fence+1 WHERE state IN ('queued','running') AND token_id IN (SELECT id FROM identity_tokens WHERE user_id=$1 AND ($2::text IS NULL OR purpose=$2))`,
      [id, purpose ?? null],
    );
  }
  /**
   * A link mailed to the address came back, so it is the account's: a pending
   * account is active from here, and the audit says when. The caller holds the
   * users row and has checked that the account is not verified yet.
   */
  private async markAddressProven(tx: PoolClient, id: string): Promise<void> {
    await tx.query(
      "UPDATE users SET status='active',email_verified_at=clock_timestamp(),verification_source='email',updated_at=clock_timestamp() WHERE id=$1",
      [id],
    );
    await tx.query(
      "INSERT INTO identity_audit_events(target_user_id,action) VALUES($1,'verify_email')",
      [id],
    );
  }
  async verifyEmail(input: unknown, source: string): Promise<void> {
    const token = await this.tokenInput("verify-email", input, source);
    await this.transaction(async (tx) => {
      const user = await this.consume(tx, token, "verify_email");
      if (user.emailVerifiedAt) throw new IdentityFailure("invalid_request");
      await this.markAddressProven(tx, user.id);
      await tx.query(
        "UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND purpose='email_pending' AND revoked_at IS NULL",
        [user.id],
      );
      await this.revokeTokens(tx, user.id, "verify_email");
    });
  }
  async resetPassword(
    input: unknown,
    password: unknown,
    source: string,
  ): Promise<void> {
    const token = await this.tokenInput("reset-password", input, source);
    const passwordHash = await hashPlainPassword(validatePassword(password));
    await this.transaction(async (tx) => {
      const user = await this.consume(tx, token, "reset_password");
      await tx.query(
        "UPDATE users SET password_hash=$2,credential_scheme='argon2id',auth_version=auth_version+1,updated_at=clock_timestamp() WHERE id=$1",
        [user.id, passwordHash],
      );
      // The reset link goes to the address only, so it proves what the
      // verification link proves.
      if (!user.emailVerifiedAt) await this.markAddressProven(tx, user.id);
      await tx.query(
        "UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL",
        [user.id],
      );
      await this.revokeTokens(tx, user.id);
      await tx.query(
        "INSERT INTO identity_audit_events(target_user_id,action) VALUES($1,'reset_password')",
        [user.id],
      );
    });
  }
  /*
   * Story 9.4: the signed-in password change. It is `login`'s split: the
   * throttle and the Argon2 work happen here, outside every lock, and the store
   * owns the locks, the session, the version and the audit.
   *
   *   1. Every try counts against the `change-password` bucket of the account
   *      the cookie's live full session belongs to (10 per account, 5 per
   *      account and source), before anything is validated. A cookie that
   *      names no live full session — missing, unknown, signed out, expired,
   *      issued on an older `auth_version`, or a sign-in still at its two-step
   *      step — counts against "invalid-session" and is a 401 before any Argon2
   *      work, so it neither spends the owner's budget nor times a guess.
   *   2. Both passwords are validated: the current one only for its bounds (an
   *      older password may be shorter than today's rule), the new one under
   *      the 12–128 rule every new password follows.
   *   3. The current password is verified against the account's credential,
   *      whatever its scheme, and the new one is hashed with Argon2id.
   *   4. Under the store's locks the credential must still be exactly the one
   *      just verified (hash, scheme and `auth_version`), or nothing is written.
   *      Then the new hash is stored, and the account's identity tokens are
   *      consumed and their queued mail cancelled, as the email reset does.
   */
  async changePassword(
    token: string,
    currentInput: unknown,
    newInput: unknown,
    source: string,
  ): Promise<PasswordChange> {
    const hint = isStrictOpaqueToken(token)
      ? (
          await this.pool.query<{ user_id: string }>(
            `SELECT s.user_id FROM sessions s JOIN users u ON u.id=s.user_id
              WHERE s.token_digest=$1 AND s.purpose='full'
                AND s.auth_version=u.auth_version
                AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
            [digestToken(token)],
          )
        ).rows[0]
      : undefined;
    await this.throttle(
      "change-password",
      source,
      hint?.user_id ?? "invalid-session",
    );
    if (!hint) throw new IdentityFailure("unauthenticated");
    const newPassword = validatePassword(newInput);
    const proven = await provePassword(this.pool, hint.user_id, currentInput);
    const passwordHash = await hashPlainPassword(newPassword);
    return this.sessions.changePassword(token, async (tx, owner) => {
      // The store holds the users row locked.
      await confirmPassword(tx, owner.id, proven);
      await tx.query(
        "UPDATE users SET password_hash=$2,credential_scheme='argon2id',updated_at=clock_timestamp() WHERE id=$1",
        [owner.id, passwordHash],
      );
      await this.revokeTokens(tx, owner.id);
    });
  }
}
