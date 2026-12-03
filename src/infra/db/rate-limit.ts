import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  digestToken,
  isStrictOpaqueToken,
} from "../../modules/identity/application/service";
import type { SessionPurpose } from "../../modules/identity/domain/policy";

/**
 * A try past one of its buckets' limits; the HTTP layers answer 429.
 * `retryAfterSeconds` is how long until every bucket the try touched has room
 * again (at least 1); both the task and the identity routes answer it as
 * `Retry-After`. `buckets` names the bucket kinds (without hashed keys) that
 * exceeded their limit for redacted diagnostics.
 */
export class RateLimitFailure extends Error {
  constructor(
    readonly retryAfterSeconds = 900,
    readonly buckets: readonly string[] = [],
  ) {
    super("rate_limited");
  }
}

function bucketKind(key: string): string {
  const cut = key.lastIndexOf(":");
  return cut === -1 ? key : key.slice(0, cut);
}

export type RateBucket = { key: string; limit: number };

/** A pool or a client inside a transaction: anything that runs one statement. */
export type Queryable = Pick<PoolClient, "query">;

export const hashBucketPart = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/**
 * One try against every bucket, in the shared fixed 15-minute window of
 * `identity_rate_counters`. The counters commit with the caller's statement or
 * transaction, so on a plain pool they commit even on rejection. A single
 * UPSERT locks all sorted buckets, so parallel tries cannot race past the
 * window or reset it. Throws `RateLimitFailure` when any bucket is over its
 * limit. The wait it carries is the longest any full bucket has left, a bucket
 * that just reached its limit included: a retry before that would be refused.
 * Answers that same longest wait when the try passes (0 when no bucket is
 * full), so a try counted in two calls can hand it to the second as `atLeast`.
 */
export async function countBuckets(
  pool: Queryable,
  buckets: RateBucket[],
  atLeast = 0,
): Promise<number> {
  const sorted = [...buckets].sort((a, b) => a.key.localeCompare(b.key));
  const result = await pool.query<{
    bucket: string;
    attempts: number;
    seconds_left: number;
  }>(
    `INSERT INTO identity_rate_counters(bucket,attempts,expires_at)
     SELECT bucket,1,clock_timestamp()+interval '15 minutes' FROM unnest($1::text[]) AS bucket ORDER BY bucket
     ON CONFLICT(bucket) DO UPDATE SET
     attempts=CASE WHEN identity_rate_counters.expires_at<=clock_timestamp() THEN 1 ELSE least(identity_rate_counters.attempts+1,1000000) END,
     expires_at=CASE WHEN identity_rate_counters.expires_at<=clock_timestamp() THEN clock_timestamp()+interval '15 minutes' ELSE identity_rate_counters.expires_at END
     RETURNING bucket,attempts,ceil(extract(epoch FROM expires_at-clock_timestamp()))::int AS seconds_left`,
    [sorted.map((b) => b.key)],
  );
  const limit = (r: { bucket: string }) =>
    sorted.find((b) => b.key === r.bucket)!.limit;
  const wait = Math.max(
    atLeast,
    ...result.rows
      .filter((r) => r.attempts >= limit(r))
      .map((r) => Number(r.seconds_left)),
  );
  const exceeded = result.rows.filter((r) => r.attempts > limit(r));
  if (exceeded.length > 0) {
    const kinds = [...new Set(exceeded.map((r) => bucketKind(r.bucket)))];
    throw new RateLimitFailure(Math.max(1, wait), kinds);
  }
  return wait;
}

/**
 * A live session of any purpose: not revoked, not expired, and on the
 * account's current `auth_version`.
 */
async function liveSession(
  pool: Pick<Pool, "query">,
  token: string,
): Promise<{ user_id: string; purpose: SessionPurpose } | undefined> {
  if (!isStrictOpaqueToken(token)) return undefined;
  return (
    await pool.query<{ user_id: string; purpose: SessionPurpose }>(
      `SELECT s.user_id, s.purpose FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_digest=$1 AND s.auth_version=u.auth_version
          AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
      [digestToken(token)],
    )
  ).rows[0];
}

/**
 * The owner of a live session of any purpose. Anything else — a malformed,
 * signed-out, expired or stale-version cookie — has no owner, so it never
 * spends its former owner's budget. Callers re-check everything inside their
 * own transaction; this only picks a bucket. Any purpose on purpose: the MFA
 * limiter charges a half-signed-in session here, since that is how the second
 * step itself is limited.
 */
export async function liveSessionUserId(
  pool: Pick<Pool, "query">,
  token: string,
): Promise<string | undefined> {
  return (await liveSession(pool, token))?.user_id;
}

/** The task triggers that reach a queue or an upstream registry (AD-14/CAP-7). */
export type TaskAction = "publish" | "sync";

/** New work per account, per 15 minutes; each action has its own bucket. */
export const taskLimits: Record<TaskAction, number> = {
  publish: 60,
  sync: 60,
};

/**
 * Requests per account, per 15 minutes, whatever they answer (owner decision,
 * 2026-11-25): replays, joins and refusals start no work and are never
 * charged, so this wide cap is what bounds them. One bucket per action.
 */
export const taskRequestLimits: Record<TaskAction, number> = {
  publish: 600,
  sync: 600,
};

export interface TaskLimiter {
  /**
   * Counts one authenticated request of this action, before the body is read.
   * Answers the wait it left for `charge` (0 unless the bucket is now full), or
   * `null` when the token names no live session: nothing is counted and the
   * HTTP layer answers 401. A full session counts on its account; a
   * half-signed-in one counts on itself, then reaches its store, which answers
   * 403 before any charge. Throws `RateLimitFailure` past the limit; the count
   * commits on its own either way.
   */
  admit(action: TaskAction, token: string): Promise<number | null>;
  /**
   * Charges one try of this action to the account. Called only at the moment
   * new work starts: a feed job row is about to be inserted, or a sync is
   * about to call the registry. Throws `RateLimitFailure` past the limit, with
   * at least the wait `admit` answered for the same request. The charge rides on the caller's transaction, and its rollback returns it, so
   * a refused charge counts nowhere.
   */
  charge(
    action: TaskAction,
    userId: string,
    q: Queryable,
    atLeast: number,
  ): Promise<void>;
}

/*
 * Per account, never per source and never site-wide (owner decisions,
 * 2026-11-21 and 2026-11-25): a site-wide cap let a couple of fresh accounts
 * lock everyone out, and the load on RIPEstat is not this limiter's job.
 *
 * Only a `full` session ever reaches a charge: both stores refuse a
 * half-signed-in session 403 before they call it. Its requests count on a
 * bucket of its own token digest, so someone who holds just the password can
 * spend neither of the owner's budgets.
 */
export class PostgresTaskLimiter implements TaskLimiter {
  constructor(
    private readonly pool: Pool,
    private readonly limits: {
      account: Record<TaskAction, number>;
      requests: Record<TaskAction, number>;
    } = { account: taskLimits, requests: taskRequestLimits },
  ) {}

  async admit(action: TaskAction, token: string): Promise<number | null> {
    const session = await liveSession(this.pool, token);
    if (!session) return null;
    const caller =
      session.purpose === "full"
        ? `account:${hashBucketPart(session.user_id)}`
        : `session:${digestToken(token)}`;
    return countBuckets(this.pool, [
      {
        key: `${action}:requests:${caller}`,
        limit: this.limits.requests[action],
      },
    ]);
  }

  async charge(
    action: TaskAction,
    userId: string,
    q: Queryable,
    atLeast: number,
  ): Promise<void> {
    await countBuckets(
      q,
      [
        {
          key: `${action}:account:${hashBucketPart(userId)}`,
          limit: this.limits.account[action],
        },
      ],
      atLeast,
    );
  }
}
