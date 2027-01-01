import type { PostgresUserAsns } from "@/infra/db/user-asns";
import type { PostgresPrefixes } from "@/infra/db/prefixes";
import type { PostgresStripPrefix } from "@/infra/db/strip-prefix";
import {
  CatalogFailure,
  type LocationDuplicateCode,
} from "@/modules/catalog/domain/user-asn";
import {
  asnDeleteBlockedMessage,
  asnDeleteGoneMessage,
  asnRangeMessage,
  deletedAsnConflictMessage,
  locationInvalidMessage,
  retiredMoveInvalidMessage,
  retiredMoveRestoredMessage,
} from "@/modules/catalog/messages";
import {
  parseAsnId,
  parseListQuery,
  parsePrefixId,
  parseStripIndexQuery,
} from "@/modules/catalog/domain/prefix";
import { importMaxBytes } from "@/modules/catalog/domain/geofeed-import";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import {
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";
import { BodyTooLarge, boundedJson } from "@/server/identity/password-http";

const catalogStatuses: Record<CatalogFailure["code"], number> = {
  invalid_request: 400,
  conflict: 409,
  not_found: 404,
  duplicate_city: 409,
  duplicate_zipcode: 409,
};

// The codes every surface's copy covers; only the city and zipcode adds can
// meet a duplicate, and their copy is in `location-http.ts`.
type SurfaceCode = Exclude<CatalogFailure["code"], LocationDuplicateCode>;

// ASN endpoints take no record id, so `not_found` is excluded rather than
// carried as unreachable data.
const asnMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request: asnRangeMessage,
  conflict: "This ASN is already recorded for your account.",
};

// The hard delete: the record id is in the path and the body must be `{}`, so the
// only shape failure is one sentence. `conflict` here is the administrator's
// block, not a concurrent change, so it must not borrow the sync copy.
const asnDeleteMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the record id in the path must be a well formed id and the body must be an empty object.",
  conflict: asnDeleteBlockedMessage,
  not_found: asnDeleteGoneMessage,
};

// A record that is unknown, foreign or deleted, wherever only the record can
// miss: the prefix list and Replace… answer it with the same body.
const asnMissingMessage = "This ASN is not available for your account.";

// The list is the only route on this copy and it never writes, so there is no
// conflict to describe.
const prefixMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the record id, limit, cursor or search text is not valid.",
  // Unknown and foreign asnId are indistinguishable on purpose.
  not_found: asnMissingMessage,
};

// The location write can miss on the ASN, the prefix, the city or the zipcode;
// one statement covers all four so a foreign answer cannot be told apart by
// reading the copy. `conflict` is unreachable but keeps the map total.
const prefixLocationMessages: Record<SurfaceCode, string> = {
  invalid_request: locationInvalidMessage,
  conflict: "This network is already recorded for this ASN.",
  not_found:
    "This prefix or one of its location entries is not available for your account.",
};

// Replace… (A13): only the record can miss, so the 404 is the prefix list's,
// byte for byte. A retired target answers with its own sentence and reason,
// and a `from` restored since the page loaded with its own 409 sentence; both
// travel as the failure's detail, so the map's `conflict` is only its fallback.
const retiredMoveMessages: Record<SurfaceCode, string> = {
  invalid_request: retiredMoveInvalidMessage,
  conflict: retiredMoveRestoredMessage,
  not_found: asnMissingMessage,
};

// The inspector card's single-prefix read (story 8.5). One body for every
// miss: a foreign or unknown asnId and an index past the end of the record's
// strip are indistinguishable on purpose, like the prefix list's 404.
// `conflict` is unreachable but keeps the map total.
const stripPrefixMessages: Record<SurfaceCode, string> = {
  invalid_request: "Enter a valid address-space index, for example ?index=0.",
  conflict: "This network is already recorded for this ASN.",
  not_found: "This address-space position is not available for your account.",
};

// Every response, including failures, must stay uncacheable. Exported so the
// sibling location handlers share one mapping instead of copying it.
export function failureResponse(
  error: unknown,
  messages: Partial<Record<CatalogFailure["code"], string>>,
): Response {
  if (error instanceof BodyTooLarge)
    return Response.json(
      { code: "body_too_large", message: "Request body is too large." },
      { status: 413, headers: noStoreHeaders },
    );
  if (error instanceof CatalogFailure) {
    return Response.json(
      {
        code: error.code,
        // Only a failure that names its reason carries one (today the retired
        // refusal, `retired_code`); every other body stays `{code, message}`.
        ...(error.reason ? { reason: error.reason } : {}),
        // A duplicate city or zipcode add names the entry it hit, as stored;
        // every other body has no such field.
        ...(error.existing !== undefined ? { existing: error.existing } : {}),
        // A failure's own sentence wins over the surface's fixed copy. A
        // soft-deleted ASN only changes the sentence too: the status and the code
        // stay `409 conflict`.
        message:
          error.detail ??
          (error.code === "conflict" && error.softDeleted
            ? deletedAsnConflictMessage
            : (messages[error.code] ?? "The request could not be completed.")),
      },
      { status: catalogStatuses[error.code], headers: noStoreHeaders },
    );
  }
  if (error instanceof IdentityFailure) return identityFailureResponse(error);
  // Unknown faults are sanitized: no SQL, configuration or secret detail. Log
  // only the error class/code so operators can see failures without values.
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[catalog] request failed (${code})`);
  return Response.json(
    { code: "unavailable", message: "Catalog service is unavailable." },
    { status: 503, headers: noStoreHeaders },
  );
}

export const originMessage = {
  code: "origin_not_allowed",
  message: "This request came from an unexpected origin.",
};

// Dependency injection is server-side composition, never request input.
export function catalogHandlers(
  dependencies: () => { asns: PostgresUserAsns; origin: string },
) {
  return {
    // Reads carry no origin requirement; the cookie is the only identity source.
    async list(request: Request): Promise<Response> {
      try {
        const { asns } = dependencies();
        // Cookie presence precedes adapter entry, mirroring the prefix list, so
        // anonymous traffic never opens a transaction.
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const records = await asns.list(token);
        return Response.json(
          { code: 0, message: "Your ASNs", data: { asns: records } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnMessages);
      }
    },
    async add(request: Request): Promise<Response> {
      try {
        const { asns, origin } = dependencies();
        // A distinct code lets the client tell a misconfigured origin from an
        // unusable session, which share the 403 status.
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        // Cookie presence precedes body parsing so an anonymous caller gets 401
        // without a validation oracle. Token validity is checked inside the
        // authorized transaction, after parsing.
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const asn = await asns.add(token, body);
        return Response.json(
          { code: 0, message: "ASN added.", data: { asn } },
          { status: 201, headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnMessages);
      }
    },
    // The owner's hard delete (CAP-1..CAP-6). The order is the catalog write
    // order — Origin, cookie, body, path — so a cross-site caller gets 403 before
    // anything is read, an anonymous one 401 without a validation oracle, and an
    // invalid body 400 before the path is even parsed. Ownership never comes from
    // the request: the store resolves the record by `(session account, id)`.
    async remove(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { asns, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const asnId = parseAsnId(asnIdParam);
        const deleted = await asns.delete(token, asnId, body);
        return Response.json(
          { code: 0, message: "ASN deleted.", data: deleted },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnDeleteMessages);
      }
    },
  };
}

export function prefixHandlers(
  dependencies: () => { prefixes: PostgresPrefixes; origin: string },
) {
  return {
    // Reads carry no origin requirement; the cookie is the only identity
    // source. Its presence precedes path and query parsing, mirroring the
    // write path, so an anonymous caller gets 401 without a validation oracle.
    async list(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { prefixes } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        const query = parseListQuery(new URL(request.url));
        const page = await prefixes.list(token, asnId, query);
        return Response.json(
          {
            code: 0,
            message: "Prefixes",
            data: {
              prefixes: page.prefixes,
              nextAfter: page.nextAfter,
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, prefixMessages);
      }
    },
    // Both phases receive private data via POST. Only a confirmation with
    // an explicit, nonempty selection can enter the write transaction.
    async importGeofeed(
      request: Request,
      asnIdParam: string,
    ): Promise<Response> {
      try {
        const { prefixes, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        // Allow for JSON escaping and the selected line numbers.
        const body = await boundedJson(request, {
          maxBytes: 3 * importMaxBytes,
          strictUtf8: true,
        });
        const data = await prefixes.importGeofeed(
          token,
          parseAsnId(asnIdParam),
          body,
        );
        return Response.json(
          {
            code: 0,
            message:
              "imported" in data ? "Locations imported." : "Geofeed preview",
            data,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, {
          invalid_request: "Check the geofeed input and selected lines.",
          conflict: "The preview is out of date. Preview the geofeed again.",
          not_found: asnMissingMessage,
        });
      }
    },
    // Whole-location replacement on one owned prefix. The body is the complete
    // desired location, so an empty object clears it; the ordering is Origin,
    // cookie, body, so no caller gets a validation oracle before authentication.
    async setLocation(
      request: Request,
      asnIdParam: string,
      prefixIdParam: string,
    ): Promise<Response> {
      try {
        const { prefixes, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const asnId = parseAsnId(asnIdParam);
        const prefixId = parsePrefixId(prefixIdParam);
        const prefix = await prefixes.setLocation(token, asnId, prefixId, body);
        return Response.json(
          { code: 0, message: "Prefix location saved.", data: { prefix } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, prefixLocationMessages);
      }
    },
    // Replace… (A13): every prefix of one owned record on a retired subdivision
    // moves to a current one, or to none, in one write, with the cities and
    // zipcodes it uses. The order is the location write's — Origin, cookie,
    // body, path — and the answer is the store's counts as they are:
    // `{moved, kept, cities, zipcodes, elsewhere, elsewhereRecords, merged}`.
    async replaceRetiredSubdivision(
      request: Request,
      asnIdParam: string,
    ): Promise<Response> {
      try {
        const { prefixes, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const asnId = parseAsnId(asnIdParam);
        const result = await prefixes.replaceRetiredSubdivision(
          token,
          asnId,
          body,
        );
        return Response.json(
          { code: 0, message: "Prefixes moved.", data: result },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, retiredMoveMessages);
      }
    },
  };
}

// The inspector card's read (story 8.5): one prefix by strip index, served
// from the same run-shaped mouth and ordering the /app strips draw from, so
// sparse hover/pin and dense scrub address one coordinate system.
export function stripPrefixHandlers(
  dependencies: () => { strips: PostgresStripPrefix; origin: string },
) {
  return {
    // A read: no origin requirement, the cookie is the only identity source,
    // and its presence precedes path and query parsing like every sibling
    // read, so an anonymous caller gets 401 without a validation oracle.
    async get(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { strips } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        const index = parseStripIndexQuery(new URL(request.url));
        const prefix = await strips.get(token, asnId, index);
        return Response.json(
          { code: 0, message: "Strip prefix", data: { prefix } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, stripPrefixMessages);
      }
    },
  };
}
