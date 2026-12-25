import { IdentityFailure } from "@/modules/identity/domain/policy";
import {
  BodyTooLarge,
  boundedJson,
  cookieToken,
  failureResponse as identityFailureResponse,
  noStoreHeaders,
} from "@/server/identity/http";

/*
 * What every section of `/admin/settings` shares on the server: how its
 * requests are taken, and what it answers when one fails.
 */

// The exact Origin, then the cookie, then the body: a cross-site or anonymous
// caller learns nothing about the rest. Only the named keys are taken.
export async function readRequest(
  request: Request,
  origin: string,
  fields: readonly string[],
): Promise<{ token: string; body: Record<string, unknown> }> {
  if (request.headers.get("origin") !== origin)
    throw new IdentityFailure("forbidden");
  const token = cookieToken(request);
  if (!token) throw new IdentityFailure("unauthenticated");
  const body = await boundedJson(request);
  if (Object.keys(body).some((key) => !fields.includes(key)))
    throw new IdentityFailure("invalid_request");
  return { token, body };
}

// Every failure, sanitized and uncacheable. A fault on the site's side is
// logged under the section's name by its class alone, because a value here
// could be the SMTP password.
export function failureResponse(error: unknown, section: string): Response {
  if (error instanceof BodyTooLarge)
    return Response.json(
      { code: "body_too_large", message: "Request body is too large." },
      { status: 413, headers: noStoreHeaders },
    );
  if (!(error instanceof IdentityFailure)) {
    const logged =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : error instanceof Error
          ? error.name
          : "unknown";
    console.error(`[${section}] request failed (${logged})`);
  }
  return identityFailureResponse(error);
}
