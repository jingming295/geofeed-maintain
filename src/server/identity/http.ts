import type { IdentityStore } from "../../modules/identity/ports/store";
import { IdentityFailure } from "../../modules/identity/domain/policy";

export const identityCookieName = "geofeed_pg_session";
export const noStoreHeaders = { "Cache-Control": "no-store" };
export function failureResponse(error: unknown): Response {
  const code = error instanceof IdentityFailure ? error.code : "unavailable";
  const statuses = {
    unauthenticated: 401,
    forbidden: 403,
    invalid_request: 400,
    unavailable: 503,
  };
  return Response.json(
    { code, message: `Identity service: ${code}.` },
    { status: statuses[code], headers: noStoreHeaders },
  );
}
export function cookieToken(request: Request): string {
  const values = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.startsWith(`${identityCookieName}=`));
  return values.length === 1
    ? values[0].slice(identityCookieName.length + 1)
    : "";
}
export function sessionCookie(
  token: string,
  expiresAt: Date,
  secure: boolean,
): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new IdentityFailure("invalid_request");
  return `${identityCookieName}=${token}; Expires=${expiresAt.toUTCString()}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}
export class BodyTooLarge extends Error {}
export async function boundedJson(
  request: Request,
  { maxBytes = 8192, strictUtf8 = false } = {},
): Promise<Record<string, unknown>> {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    throw new IdentityFailure("invalid_request");
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes))
    throw new BodyTooLarge();
  if (!request.body) throw new IdentityFailure("invalid_request");
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new BodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const bytes = Buffer.concat(chunks);
    const parsed = JSON.parse(
      strictUtf8
        ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        : bytes.toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
    return parsed;
  } catch {
    throw new IdentityFailure("invalid_request");
  }
}
// Dependency injection is server-side composition, never request body input.
export function identityHandlers(
  dependencies: () => { store: IdentityStore; origin: string; secure: boolean },
) {
  return {
    async session(request: Request): Promise<Response> {
      try {
        const { store } = dependencies();
        const actor = await store.currentSession(cookieToken(request));
        if (!actor) throw new IdentityFailure("unauthenticated");
        return Response.json(
          {
            code: 0,
            message: "Session state",
            data: {
              userId: actor.user.id,
              purpose: actor.session.purpose,
              expiresAt: actor.session.expiresAt.toISOString(),
            },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error);
      }
    },
    async logout(request: Request): Promise<Response> {
      try {
        const { store, origin, secure } = dependencies();
        if (request.headers.get("origin") !== origin)
          throw new IdentityFailure("forbidden");
        await store.revokeCurrentSession(cookieToken(request));
        const response = Response.json(
          { code: 0, message: "Signed out" },
          { headers: noStoreHeaders },
        );
        response.headers.append(
          "Set-Cookie",
          `${identityCookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
        );
        return response;
      } catch (error) {
        return failureResponse(error);
      }
    },
  };
}

/** The Sessions card's two sign-outs (story 9.3); `PostgresAccount` has them. */
export type SessionSignOut = {
  revokeSession(token: string, sessionId: unknown): Promise<{ revoked: number }>;
  revokeOtherSessions(token: string): Promise<{ revoked: number }>;
};

/*
 * Story 9.3: the account page's session sign-outs, `POST
 * /api/identity/sessions/revoke` `{sessionId}` and `.../revoke-others` `{}`.
 * They keep the identity routes' protections, in the same order as logout and
 * the MFA routes: the exact Origin, then a JSON body of at most 8 KiB carrying
 * only the named keys, `no-store` on every answer, and the sanitized failure
 * body. Who signs out whom is the token's business alone: the store re-checks
 * the session inside its authorized write. The answer depends only on how many
 * sessions ended, so a session id that is not one of the caller's live sessions
 * reads exactly like one that has already ended.
 */
export function sessionHandlers(
  dependencies: () => { account: SessionSignOut; origin: string },
) {
  const signOut =
    (
      fields: readonly string[],
      run: (
        account: SessionSignOut,
        token: string,
        body: Record<string, unknown>,
      ) => Promise<{ revoked: number }>,
      message: (revoked: number) => string,
    ) =>
    async (request: Request): Promise<Response> => {
      try {
        const { account, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          throw new IdentityFailure("forbidden");
        const body = await boundedJson(request);
        if (Object.keys(body).some((key) => !fields.includes(key)))
          throw new IdentityFailure("invalid_request");
        const { revoked } = await run(account, cookieToken(request), body);
        return Response.json(
          { code: 0, message: message(revoked), data: { revoked } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        if (error instanceof BodyTooLarge)
          return Response.json(
            { code: "body_too_large", message: "Request body is too large." },
            { status: 413, headers: noStoreHeaders },
          );
        return failureResponse(error);
      }
    };
  return {
    revoke: signOut(
      ["sessionId"],
      (account, token, body) => account.revokeSession(token, body.sessionId),
      (revoked) =>
        revoked > 0 ? "Session signed out." : "That session had already ended.",
    ),
    revokeOthers: signOut(
      [],
      (account, token) => account.revokeOtherSessions(token),
      (revoked) =>
        revoked > 0
          ? "Other sessions signed out."
          : "No other session was signed in.",
    ),
  };
}
