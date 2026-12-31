import { parseAsnId } from "@/modules/catalog/domain/prefix";
import {
  parseCandidateConfirmation,
  parsePrefixSyncRequest,
  PrefixSyncFailure,
  type PrefixSyncFailureCode,
} from "@/modules/catalog/domain/prefix-sync";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import {
  candidateExpiredMessage,
  candidateStaleMessage,
  syncInProgressMessage,
  syncInvalidMessage,
  syncRateLimitedMessage,
  syncRegistryUnavailableMessage,
  syncUnavailableMessage,
} from "@/modules/catalog/messages";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { RateLimitFailure, type TaskLimiter } from "@/infra/db/rate-limit";
import type {
  PrefixSyncCandidate,
  PrefixSyncStore,
} from "@/modules/catalog/ports/prefix-sync";
import {
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";
import { BodyTooLarge, boundedJson } from "@/server/identity/password-http";
import { originMessage, rateLimitedResponse } from "./feed-http";

type SyncErrorCode = PrefixSyncFailureCode | "invalid_request";

const statuses: Record<SyncErrorCode, number> = {
  invalid_request: 400,
  not_found: 404,
  // The same record is being refreshed right now: a second click must not stack a
  // second upstream call behind the first.
  sync_in_progress: 409,
  upstream_unavailable: 503,
  // A candidate is only actionable while it is fresh and describes the record as
  // it is now; both refusals ask for a new refresh instead of applying a stale
  // snapshot.
  candidate_expired: 409,
  stale_candidate: 409,
};

const messages: Record<SyncErrorCode, string> = {
  invalid_request: syncInvalidMessage,
  // Unknown ASN, another account's ASN, a soft-deleted record and a moderated one
  // share this one body: a distinguishable answer would let one account probe
  // another's records. A candidate of another record, an unknown candidate id and
  // one that is no longer pending answer with the same body too.
  not_found: "This ASN is not available for your account.",
  sync_in_progress: syncInProgressMessage,
  upstream_unavailable: syncRegistryUnavailableMessage,
  candidate_expired: candidateExpiredMessage,
  stale_candidate: candidateStaleMessage,
};

function errorCode(error: unknown): SyncErrorCode | null {
  if (error instanceof PrefixSyncFailure) return error.code;
  // The path and body parsers are shared with the rest of the catalog and answer
  // its failure type; on this surface that can only mean a malformed request.
  if (error instanceof CatalogFailure && error.code === "invalid_request")
    return "invalid_request";
  return null;
}

// Every response, including failures, stays uncacheable: a refresh outcome is a
// per-request fact.
export function failureResponse(error: unknown): Response {
  if (error instanceof BodyTooLarge)
    return Response.json(
      { code: "body_too_large", message: "Request body is too large." },
      { status: 413, headers: noStoreHeaders },
    );
  // A refresh that would call the registry past the account's sync limit, or
  // any refresh past its wide request limit. Candidate reads, confirm and
  // cancel make no upstream call and are never counted.
  if (error instanceof RateLimitFailure)
    return rateLimitedResponse(error, syncRateLimitedMessage);
  const code = errorCode(error);
  if (code)
    return Response.json(
      { code, message: messages[code] },
      { status: statuses[code], headers: noStoreHeaders },
    );
  if (error instanceof IdentityFailure) return identityFailureResponse(error);
  // Unknown faults are sanitized: no SQL, configuration or upstream detail. Only
  // the error class/code is logged, never a value.
  const logged =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[prefix-sync] request failed (${logged})`);
  return Response.json(
    {
      code: "unavailable",
      message: syncUnavailableMessage,
    },
    { status: 503, headers: noStoreHeaders },
  );
}

// The candidate as the page sees it: a count and a deadline, never the row ids it
// snapshotted (they are the server's business, and a list of ids is not something
// the page could act on).
function candidateJson(candidate: PrefixSyncCandidate) {
  return {
    id: candidate.id,
    affected: candidate.affected,
    recordRevision: candidate.recordRevision,
    inputDigest: candidate.inputDigest,
    expiresAt: candidate.expiresAt.toISOString(),
  };
}

// Dependency injection is server-side composition, never request input.
export function prefixSyncHandlers(
  dependencies: () => {
    sync: PrefixSyncStore;
    origin: string;
    /**
     * Counts every authenticated refresh on its account's request budget and
     * answers a dead cookie, both before the body is read; charges a refresh
     * to its account's sync budget right before the registry call.
     */
    limiter: TaskLimiter;
    /**
     * What follows a refresh that stored its rows: asks the registry who else
     * announces part of the record's space, then compares the next file with the
     * served one and marks the record. Answers whether it is a draft now; never
     * throws.
     */
    settleDraft?: (asnId: string) => Promise<boolean>;
  },
) {
  return {
    // Origin, then cookie, then body: an anonymous or cross-site caller learns
    // nothing about the body before authentication, exactly like the catalog. The
    // record comes from the path and the body must be empty, so no second
    // client-supplied value can name a record.
    //
    // A dead cookie answers 401 and a refresh past the wide request budget
    // 429, both before the body is read; the request count commits on its own,
    // whatever the refresh answers. A refresh is charged to its account's sync
    // budget only once it holds the record's single-flight lock and is about
    // to call the registry: an invalid body, the store's 403 for a
    // half-signed-in session, and a 404 or `sync_in_progress` 409 raised
    // before the registry call spend none of it, and a refused charge rolls
    // back. Once the call is made the refresh counts, whatever its outcome (a
    // registry failure, or a 404/409 from the write after it).
    async create(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { sync, origin, settleDraft, limiter } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const wait = await limiter.admit("sync", token);
        if (wait === null) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        parsePrefixSyncRequest(body);
        const asnId = parseAsnId(asnIdParam);
        // The window is measured from the click, not from whatever instant the
        // last retry happens to end at.
        const result = await sync.sync(token, asnId, new Date(), {
          beforeUpstream: (userId, tx) =>
            limiter.charge("sync", userId, tx, wait),
        });
        // A successful sync proved the token owns the record. Waiting here means
        // the page's refresh right after this answer already reads the settled
        // mark and previews with the new registry answers.
        const draft =
          result.kind === "synced" ? await settleDraft?.(asnId) : undefined;
        // Either the 4.2 counts and whether the record is a draft now, or the
        // candidate a zero-active answer produced; the page tells "nothing
        // announced — confirm to deactivate" from an upstream failure by which one
        // it got.
        return Response.json(
          result.kind === "synced"
            ? {
                code: 0,
                message: "Prefixes refreshed.",
                data: { sync: { ...result.counts, draft } },
              }
            : {
                code: 0,
                message: "Nothing announced. Confirm to deactivate.",
                data: { sync: { candidate: candidateJson(result.candidate) } },
              },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    // The record's pending candidate, refreshed on page load. A read needs no
    // origin; the cookie is the only identity source and its presence precedes
    // path parsing, so an anonymous caller gets 401 without a validation oracle.
    async candidate(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { sync } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        const pending = await sync.pendingCandidate(token, asnId);
        return Response.json(
          {
            code: 0,
            message: "Prefix sync candidate",
            data: {
              candidate: pending ? candidateJson(pending) : null,
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    // Confirming writes route state, so it takes the same Origin → cookie → body
    // order as a refresh. The body names the revision and the digest the sync
    // returned; the record and the candidate come from the path.
    async confirm(
      request: Request,
      asnIdParam: string,
      candidateIdParam: string,
    ): Promise<Response> {
      try {
        const { sync, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const confirmation = parseCandidateConfirmation(body);
        const confirmed = await sync.confirmCandidate(
          token,
          parseAsnId(asnIdParam),
          parseAsnId(candidateIdParam),
          confirmation,
        );
        return Response.json(
          {
            code: 0,
            message: "Candidate confirmed.",
            data: {
              confirmed: {
                id: confirmed.id,
                deactivated: confirmed.deactivated,
              },
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    // Cancelling changes only the candidate's state, so the body is empty like a
    // refresh's and nothing but the row ids names what to act on.
    async cancel(
      request: Request,
      asnIdParam: string,
      candidateIdParam: string,
    ): Promise<Response> {
      try {
        const { sync, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        parsePrefixSyncRequest(body);
        const cancelled = await sync.cancelCandidate(
          token,
          parseAsnId(asnIdParam),
          parseAsnId(candidateIdParam),
        );
        return Response.json(
          {
            code: 0,
            message: "Candidate cancelled.",
            data: { cancelled: { id: cancelled.id } },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
  };
}
