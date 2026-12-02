import { parseAsnId } from "@/modules/catalog/domain/prefix";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import {
  PublicationFailure,
  parseFeedRestoreRequest,
  type PublicationFailureCode,
} from "@/modules/publication/domain/feed";
import type { FeedHistoryStore } from "@/modules/publication/ports/history";
import {
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";
import { BodyTooLarge, boundedJson } from "@/server/identity/password-http";
import { originMessage } from "./feed-http";

const statuses: Record<PublicationFailureCode, number> = {
  invalid_request: 400,
  not_found: 404,
};

const messages: Record<PublicationFailureCode, string> = {
  invalid_request: "The version request is not valid.",
  // Unknown ASN, another account's ASN, an evicted version, another record's
  // version and a random id share this one body: a distinguishable answer would
  // let one account probe another's published history.
  not_found: "This ASN or version is not available for your account.",
};

function errorCode(error: unknown): PublicationFailureCode | null {
  if (error instanceof PublicationFailure) return error.code;
  // The path parsers are shared with the catalog and answer its failure type;
  // on a path parameter that can only mean "not a well-formed id".
  if (error instanceof CatalogFailure && error.code === "invalid_request")
    return "invalid_request";
  return null;
}

// Every response, including failures, stays uncacheable: a version list and a
// restore outcome are both per-request facts.
function failureResponse(error: unknown): Response {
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
  const logged =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[feed-history] request failed (${logged})`);
  return Response.json(
    {
      code: "unavailable",
      message: "Feed history is temporarily unavailable.",
    },
    { status: 503, headers: noStoreHeaders },
  );
}

// Dependency injection is server-side composition, never request input.
export function feedHistoryHandlers(
  dependencies: () => { history: FeedHistoryStore; origin: string },
) {
  return {
    // The owner's retained versions, newest first with the published one flagged.
    // A read carries no origin requirement; the cookie is the only identity
    // source, and its presence precedes path parsing so an anonymous caller
    // learns nothing.
    async list(request: Request, asnIdParam: string): Promise<Response> {
      try {
        const { history } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const asnId = parseAsnId(asnIdParam);
        const versions = await history.list(token, asnId);
        return Response.json(
          {
            code: 0,
            message: "Feed versions",
            data: {
              versions: versions.map((version) => ({
                id: version.id,
                version: version.version,
                createdAt: version.createdAt.toISOString(),
                lineCount: version.lineCount,
                current: version.current,
              })),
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
    async restore(
      request: Request,
      asnIdParam: string,
      versionIdParam: string,
    ): Promise<Response> {
      try {
        const { history, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        parseFeedRestoreRequest(body);
        const restored = await history.restore(
          token,
          parseAsnId(asnIdParam),
          parseAsnId(versionIdParam),
        );
        return Response.json(
          {
            code: 0,
            message: "Version restored.",
            data: { version: restored },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
  };
}
