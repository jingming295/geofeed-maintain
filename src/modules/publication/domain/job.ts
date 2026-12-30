// Publication domain rules for one "generate" click. Pure functions only: no
// HTTP, ORM, filesystem or clock access — every caller passes the instant it
// trusts, and the deadline itself is always computed by the database from its
// own receipt time. Ownership is decided by the store's SQL, never here.

/** The whole budget, queue wait included (FR25). */
export const feedJobBudgetMs = 60_000;

/**
 * How long a claim holds a job before another worker may take it over: a fifth
 * of the budget, so a worker killed mid-run is reclaimed with most of its minute
 * still unused. The lease is renewed while the attempt runs and never past the
 * deadline, so "the lease expired" means "that attempt stopped renewing", not
 * "the job is over" — the deadline still decides when a job ends.
 */
export const feedJobLeaseMs = feedJobBudgetMs / 5;

/**
 * How long an issued anchor stays usable. Short on purpose: a tab that sat idle
 * longer than this must ask for a new anchor instead of starting a job that is
 * already late.
 */
export const feedAnchorTtlMs = 15_000;

/**
 * How far into the future an anchor's issue time may lie when it comes back,
 * for the server's own clock settling between issuing and checking. Browsers
 * never compare clocks against it: they read deadlines on the server's clock.
 */
export const feedClockSkewMs = 2_000;

export type FeedJobState = "queued" | "running" | "succeeded" | "failed";

/**
 * Terminal reasons a job can carry besides success. `stale` is a finish refused
 * because the record or an account changed while the job ran: nothing was wrong
 * with the feed, and publishing again includes the change.
 */
export type FeedJobFailureCode =
  "upstream_unavailable" | "deadline_exceeded" | "generation_failed" | "stale";

/**
 * The upstream registry could not be read at all: unreachable, refused, or its
 * own per-request timeout elapsed. It is its own failure code because the
 * operator's next action differs — wait and retry instead of looking at the
 * record — and because a generation fault that happens to mention RIPE is still
 * a generation fault.
 */
export class UpstreamUnavailable extends Error {
  readonly code = "upstream_unavailable" as const;
  constructor(message = "The upstream registry could not be read.") {
    super(message);
    this.name = "UpstreamUnavailable";
  }
}

/**
 * Refusals of a request; no job row comes of them. All but `storage_low` are
 * about the request itself; that one is about the site, whose disk has too
 * little space left to start another publish.
 */
export type FeedJobErrorCode =
  "invalid_request" | "not_found" | "stale_anchor" | "storage_low";

export class FeedJobFailure extends Error {
  constructor(readonly code: FeedJobErrorCode) {
    super(`Feed job ${code}.`);
    this.name = "FeedJobFailure";
  }
}

// The idempotency key is client-generated and never interpreted, so the shape is
// only a guard: bounded length, no whitespace, and identical to the database
// CHECK so a request can never reach a row the schema would refuse to keep.
export const idempotencyKeyPattern = /^[0-9A-Za-z_-]{16,64}$/;

// A signed anchor is `<issued-at in ms>.<base64url hmac>`. The parser accepts the
// exact alphabet the signer produces; the signature itself is verified by the
// security adapter, which is the only place that holds the key.
const anchorPattern = /^[0-9]{1,15}\.[0-9A-Za-z_-]{16,86}$/;

export type FeedJobRequest = {
  idempotencyKey: string;
  anchor: string;
};

const requestFields: readonly string[] = ["idempotencyKey", "anchor"];

/**
 * Parses the create body. Strict on purpose: unknown keys, non-strings, a short
 * or over-long key and a malformed anchor are all `invalid_request` (400), so no
 * caller can smuggle a deadline, a clock or a version id through this surface.
 */
export function parseFeedJobRequest(
  body: Record<string, unknown>,
): FeedJobRequest {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new FeedJobFailure("invalid_request");
  if (Object.keys(body).some((key) => !requestFields.includes(key)))
    throw new FeedJobFailure("invalid_request");
  const key = body.idempotencyKey;
  const anchor = body.anchor;
  if (typeof key !== "string" || !idempotencyKeyPattern.test(key))
    throw new FeedJobFailure("invalid_request");
  if (typeof anchor !== "string" || !anchorPattern.test(anchor))
    throw new FeedJobFailure("invalid_request");
  return { idempotencyKey: key, anchor };
}

/**
 * The one deadline rule: receipt plus the budget. The database applies the same
 * arithmetic from `clock_timestamp()`; this function exists so the rule is
 * stated once and can be asserted without a database.
 */
export function deadlineFrom(receivedAt: Date): Date {
  const start = receivedAt.getTime();
  if (!Number.isFinite(start)) throw new FeedJobFailure("invalid_request");
  return new Date(start + feedJobBudgetMs);
}

/** When an anchor issued at `issuedAt` stops being accepted. */
export function anchorExpiry(issuedAt: Date): Date {
  return new Date(issuedAt.getTime() + feedAnchorTtlMs);
}

/**
 * An anchor is usable only while it is at most its TTL old and not from the
 * future (beyond the tolerated skew). Both violations answer the same
 * `stale_anchor`, so a caller cannot tell a clock skew from an old tab.
 */
export function anchorFresh(issuedAt: Date, now: Date): boolean {
  const age = now.getTime() - issuedAt.getTime();
  return age >= -feedClockSkewMs && age <= feedAnchorTtlMs;
}

/**
 * The state a poller must be told, which is not always the stored one: once the
 * deadline has passed, a `queued` or `running` job has failed and will never
 * produce a version, whether or not the sweeper has run yet. Reporting the
 * effective state is what keeps the UI from showing "running" forever (AD-10).
 */
export function jobStateFor(
  job: {
    state: FeedJobState;
    deadlineAt: Date;
    failureCode: FeedJobFailureCode | null;
  },
  now: Date,
): { state: FeedJobState; failureCode: FeedJobFailureCode | null } {
  if (
    (job.state === "queued" || job.state === "running") &&
    job.deadlineAt.getTime() <= now.getTime()
  )
    return { state: "failed", failureCode: "deadline_exceeded" };
  return { state: job.state, failureCode: job.failureCode };
}
