import { parseAsnId } from "@/modules/catalog/domain/prefix";
import { storageWatermarkBreached } from "@/infra/feed-store/watermark";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import {
  FeedJobFailure,
  anchorExpiry,
  anchorFresh,
  feedAnchorTtlMs,
  feedJobBudgetMs,
  jobStateFor,
  parseFeedJobRequest,
  type FeedJobErrorCode,
} from "@/modules/publication/domain/job";
import type {
  FeedJobRecord,
  FeedJobStore,
} from "@/modules/publication/ports/jobs";
import type { FeedAnchorSigner } from "@/infra/security/anchor";
import { RateLimitFailure, type TaskLimiter } from "@/infra/db/rate-limit";
import {
  accountLimited,
  publishRateLimitedMessage,
} from "@/modules/catalog/messages";
import {
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";
import { BodyTooLarge, boundedJson } from "@/server/identity/password-http";

const statuses: Record<FeedJobErrorCode, number> = {
  invalid_request: 400,
  not_found: 404,
  // The request is well-formed but its anchor is too old to start a job.
  stale_anchor: 409,
};

const messages: Record<FeedJobErrorCode, string> = {
  invalid_request: "The generation request is not valid.",
  // Unknown, foreign and mismatched all answer this one body: a distinguishable
  // answer would let one account probe another's records and jobs.
  not_found: "This ASN or job is not available for your account.",
  stale_anchor:
    "The server time anchor has expired. Reload the page and try again.",
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function errorCode(error: unknown): FeedJobErrorCode | null {
  if (error instanceof FeedJobFailure) return error.code;
  // The path parsers are shared with the catalog and answer its failure type;
  // on a path parameter that can only mean "not a well-formed id".
  if (error instanceof CatalogFailure && error.code === "invalid_request")
    return "invalid_request";
  return null;
}

/**
 * The 429 both task routes answer: the real seconds left until a retry can
 * pass, and the account's copy. Shared with the sync route so the two cannot
 * drift apart.
 */
export function rateLimitedResponse(
  error: RateLimitFailure,
  message: (retryAfter: number, limited: boolean) => string,
): Response {
  const seconds = Math.max(1, Math.ceil(error.retryAfterSeconds));
  const code = "rate_limited";
  return Response.json(
    { code, message: message(seconds, accountLimited(code)) },
    {
      status: 429,
      headers: { ...noStoreHeaders, "Retry-After": String(seconds) },
    },
  );
}

// Every response, including failures, stays uncacheable: a poll answer and a
// fresh anchor are both per-request facts.
export function failureResponse(error: unknown): Response {
  if (error instanceof BodyTooLarge)
    return Response.json(
      { code: "body_too_large", message: "Request body is too large." },
      { status: 413, headers: noStoreHeaders },
    );
  // A click that would start a job past the account's publish limit, or any
  // click past its wide request limit. The reads are never counted.
  if (error instanceof RateLimitFailure)
    return rateLimitedResponse(error, publishRateLimitedMessage);
  const code = errorCode(error);
  if (code)
    return Response.json(
      { code, message: messages[code] },
      { status: statuses[code], headers: noStoreHeaders },
    );
  if (error instanceof IdentityFailure) return identityFailureResponse(error);
  const logged =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[feed-jobs] request failed (${logged})`);
  return Response.json(
    {
      code: "unavailable",
      message: "Feed generation is temporarily unavailable.",
    },
    { status: 503, headers: noStoreHeaders },
  );
}

// What a click and a poll both see. `state` is the effective state: a job whose
// deadline has passed reports `failed` even before the sweeper has persisted it,
// so the browser never shows "running" past the budget it was promised. `now` is
// the store's own transaction instant, never this process's clock: the deadline
// was computed by the database, and a web process a few seconds off would
// otherwise say "failed" while the worker still publishes.
function jobView(job: FeedJobRecord, now: Date) {
  const effective = jobStateFor(job, now);
  return {
    id: job.id,
    state: effective.state,
    deadlineAt: job.deadlineAt.toISOString(),
    receivedAt: job.receivedAt.toISOString(),
    failureCode: effective.failureCode,
    versionId: job.versionId,
  };
}

export const originMessage = {
  code: "origin_not_allowed",
  message: "This request came from an unexpected origin.",
};

// Dependency injection is server-side composition, never request input.
export function feedJobHandlers(
  dependencies: () => {
    jobs: FeedJobStore;
    anchors: FeedAnchorSigner;
    origin: string;
    /**
     * Counts every authenticated click on its account's request budget and
     * answers a dead cookie, both before the body is read; charges a click to
     * its account's publish budget only when it inserts a new job.
     */
    limiter: TaskLimiter;
  },
) {
  return {
    // The anchor is the only read the browser makes before a click: server time,
    // how long it stays usable, and the budget a click would get. It requires a
    // session and a record the account owns, so it cannot be used to probe ids.
    async anchor(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { jobs, anchors } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        await jobs.assertOwned(token, asnId);
        const issuedAt = new Date();
        return Response.json(
          {
            code: 0,
            message: "Server time anchor",
            data: {
              anchor: anchors.issue(issuedAt),
              serverTime: issuedAt.toISOString(),
              expiresAt: anchorExpiry(issuedAt).toISOString(),
              ttlMs: feedAnchorTtlMs,
              // A fresh anchor has spent none of the budget; queue wait is what
              // consumes it, inside the server's own receipt time.
              remainingBudgetMs: feedJobBudgetMs,
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    // Origin, then cookie, then body: an anonymous or cross-site caller learns
    // nothing about the body before authentication, exactly like the catalog.
    // A dead cookie answers 401 and a click past the wide request budget 429,
    // both before the body is read; the request count commits on its own,
    // whatever the click answers. A click is charged to its account's publish
    // budget only when it inserts a new job, inside the enqueue transaction: a
    // replayed key, a click that joins the record's job in flight and every
    // refusal (404, stale anchor, invalid body, the store's 403 for a
    // half-signed-in session) spend none of it, and a refused charge rolls
    // back with the enqueue.
    async create(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { jobs, anchors, origin, limiter } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const wait = await limiter.admit("publish", token);
        if (wait === null) throw new IdentityFailure("unauthenticated");
        // Disk watermark (red-team E6-F5): refuse new publish work while the
        // feed filesystem is under the free-space floor, before any budget is
        // charged or body read. Recovery is automatic: space freed by the GC
        // or the operator reopens the gate; the answer is the shared 503, so
        // no state about the filesystem is leaked beyond "try later".
        if (await storageWatermarkBreached())
          throw new IdentityFailure("unavailable");
        const body = await boundedJson(request);
        const { idempotencyKey, anchor } = parseFeedJobRequest(body);
        const issuedAt = anchors.verify(anchor);
        if (!issuedAt || !anchorFresh(issuedAt, new Date()))
          throw new FeedJobFailure("stale_anchor");
        const job = await jobs.enqueue(
          token,
          parseAsnId(asnIdParam),
          idempotencyKey,
          {
            beforeInsert: (tx, userId) =>
              limiter.charge("publish", userId, tx, wait),
          },
        );
        return Response.json(
          {
            code: 0,
            message: "Feed generation accepted.",
            data: { job: jobView(job.job, job.now) },
          },
          { status: 202, headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    async read(
      request: Request,
      asnIdParam: string,
      jobIdParam: string,
    ): Promise<Response> {
      try {
        const { jobs } = dependencies();
        const token = cookieToken(request);
        // `cookieToken` answers empty for a missing or duplicated session cookie,
        // so both reach the same 401 without a validation oracle.
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        if (!uuid.test(jobIdParam)) throw new FeedJobFailure("invalid_request");
        const job = await jobs.read(token, asnId, jobIdParam);
        if (!job) throw new FeedJobFailure("not_found");
        return Response.json(
          {
            code: 0,
            message: "Feed job",
            data: { job: jobView(job.job, job.now) },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    // The record's job still in flight, if any, so a reloaded page can keep
    // following a publish its previous load started. `serverTime` is the
    // database instant the answer was read at: the browser times the deadline
    // on it, exactly as it does with an anchor.
    async active(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { jobs } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        const { job, now } = await jobs.active(token, asnId);
        return Response.json(
          {
            code: 0,
            message: "Feed job in flight",
            data: {
              job: job ? jobView(job, now) : null,
              serverTime: now.toISOString(),
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
  };
}
