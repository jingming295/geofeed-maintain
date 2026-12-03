import {
  DictionaryFailure,
  parseApplyRequest,
  parseCheckRequest,
  type DictionaryFailureCode,
} from "@/modules/catalog/domain/dictionary";
import type {
  DictionaryCheck,
  DictionaryStore,
  DictionarySync,
} from "@/modules/catalog/ports/dictionary";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import {
  dictionaryApplyFailedMessage,
  dictionaryCheckFailedMessage,
  dictionaryCurrentMessage,
  dictionaryInvalidReleaseMessage,
  dictionaryInvalidRequestMessage,
  dictionaryNotSeededMessage,
  dictionaryStaleMessage,
  dictionaryUpdatedMessage,
  dictionaryUpstreamMessage,
  dictionaryUpToDateMessage,
} from "@/modules/catalog/messages";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import {
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";
import { BodyTooLarge, boundedJson } from "@/server/identity/password-http";
import { originMessage } from "./http";

type DictionaryErrorCode = DictionaryFailureCode | "invalid_request";

const statuses: Record<DictionaryErrorCode, number> = {
  invalid_request: 400,
  // None of these refusals write anything; only the remedy differs.
  not_seeded: 409,
  up_to_date: 409,
  stale_preview: 409,
  // The release was read but is not one to trust: a bad gateway, not a client
  // error and not an outage.
  invalid_release: 502,
  upstream_unavailable: 503,
};

const messages: Record<DictionaryErrorCode, string> = {
  invalid_request: dictionaryInvalidRequestMessage,
  not_seeded: dictionaryNotSeededMessage,
  up_to_date: dictionaryUpToDateMessage,
  stale_preview: dictionaryStaleMessage,
  invalid_release: dictionaryInvalidReleaseMessage,
  upstream_unavailable: dictionaryUpstreamMessage,
};

function errorCode(error: unknown): DictionaryErrorCode | null {
  if (error instanceof DictionaryFailure) return error.code;
  // The body parsers answer the catalog's failure type, and the bounded reader
  // answers the identity layer's for a body that is not JSON: on this surface
  // both can only mean a malformed request.
  if (error instanceof CatalogFailure && error.code === "invalid_request")
    return "invalid_request";
  if (error instanceof IdentityFailure && error.code === "invalid_request")
    return "invalid_request";
  return null;
}

// Every response, failures included, stays uncacheable: a check or an apply is
// a per-request fact.
function failureResponse(error: unknown, unavailable: string): Response {
  if (error instanceof BodyTooLarge)
    return Response.json(
      { code: "body_too_large", message: "Request body is too large." },
      { status: 413, headers: noStoreHeaders },
    );
  const code = errorCode(error);
  if (code)
    return Response.json(
      { code, message: messages[code] },
      { status: statuses[code], headers: noStoreHeaders },
    );
  if (error instanceof IdentityFailure) return identityFailureResponse(error);
  // Unknown faults are sanitized: no SQL, configuration or upstream detail. Only
  // the error class or code is logged, never a value.
  const logged =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[dictionary] request failed (${logged})`);
  return Response.json(
    { code: "unavailable", message: unavailable },
    { status: 503, headers: noStoreHeaders },
  );
}

// Every list of the diff, each code to retire with how many prefixes (and how
// many of them routed), cities and zipcodes use it, and a restored subdivision
// with ISO's name when it differs; the records and owners the apply would give
// a pending change, and whether it needs the operator's confirmation.
const checkJson = (check: DictionaryCheck) => ({
  version: check.version,
  upToDate: check.upToDate,
  digest: check.digest,
  needsConfirmation: check.needsConfirmation,
  affected: check.affected,
  countries: check.countries,
  subdivisions: check.subdivisions,
});

const syncJson = (sync: DictionarySync) => ({
  version: sync.version,
  syncedAt: sync.syncedAt.toISOString(),
  countriesAdded: sync.countriesAdded,
  countriesRenamed: sync.countriesRenamed,
  subdivisionsAdded: sync.subdivisionsAdded,
  countriesRetired: sync.countriesRetired,
  countriesRestored: sync.countriesRestored,
  subdivisionsRetired: sync.subdivisionsRetired,
  subdivisionsRestored: sync.subdivisionsRestored,
  recordsBumped: sync.recordsBumped,
});

/*
 * `POST /api/admin/dictionary/check` and `/apply` (epic 10, stories 1 and 2).
 * Both are administrative writes in the request sense — a check reaches the
 * network on the server's behalf — so both keep the admin writes' order: the
 * exact Origin, then the cookie, then the body, so a cross-site or anonymous
 * caller learns nothing about the body and causes no download. The store
 * re-checks the admin capability in its own transactions before anything is
 * downloaded. Dependency injection is server-side composition, never request
 * input.
 */
export function dictionaryHandlers(
  dependencies: () => { dictionary: DictionaryStore; origin: string },
) {
  return {
    // The body must be `{}`: the release is always the newest official one.
    async check(request: Request): Promise<Response> {
      try {
        const { dictionary, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        parseCheckRequest(await boundedJson(request));
        const check = await dictionary.check(token);
        return Response.json(
          {
            code: 0,
            message: check.upToDate
              ? dictionaryCurrentMessage
              : `iso-codes ${check.version} has changes to apply.`,
            data: { check: checkJson(check) },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, dictionaryCheckFailedMessage);
      }
    },
    // The body is exactly the version, the digest and the seven counts a check
    // returned, and the confirmation when the check asked for one.
    async apply(request: Request): Promise<Response> {
      try {
        const { dictionary, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const applied = parseApplyRequest(await boundedJson(request));
        const sync = await dictionary.apply(token, applied);
        return Response.json(
          {
            code: 0,
            message: dictionaryUpdatedMessage(sync.version, sync.recordsBumped),
            data: { sync: syncJson(sync) },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, dictionaryApplyFailedMessage);
      }
    },
  };
}
