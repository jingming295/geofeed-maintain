import { isIP } from "node:net";
import {
  perClientKey,
  RateLimitFailure,
  type PostgresCredentials,
  type PasswordAction,
} from "../../infra/db/identity-credentials";
import { hashBucketPart } from "../../infra/db/rate-limit";
import { logLine } from "../../infra/logging/redact";
import { deviceLabel } from "../../modules/identity/domain/device";
import { IdentityFailure } from "../../modules/identity/domain/policy";
import {
  BodyTooLarge,
  boundedJson,
  cookieToken,
  failureResponse,
  noStoreHeaders,
  sessionCookie,
} from "./http";

// The bounded JSON reader moved to `./http` with the session sign-out routes
// (story 9.3); the routes that read it from here keep working.
export { BodyTooLarge, boundedJson };

export type SourceConfig =
  { mode: "shared" } | { mode: "trusted-ingress"; header: string };
export function readSourceConfig(
  env: Record<string, string | undefined> = process.env,
): SourceConfig {
  if (!env.IDENTITY_SOURCE_MODE || env.IDENTITY_SOURCE_MODE === "shared")
    return { mode: "shared" };
  const header = env.IDENTITY_TRUSTED_IP_HEADER?.toLowerCase();
  if (
    env.IDENTITY_SOURCE_MODE !== "trusted-ingress" ||
    !header ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(header) ||
    [
      "forwarded",
      "x-forwarded-for",
      "cookie",
      "host",
      "origin",
      "authorization",
    ].includes(header)
  )
    throw new IdentityFailure("unavailable");
  return { mode: "trusted-ingress", header };
}
export function requestSource(request: Request, config: SourceConfig): string {
  if (config.mode === "shared") return "shared-ingress";
  const value = request.headers.get(config.header);
  if (!value || value !== value.trim() || !isIP(value))
    throw new IdentityFailure("forbidden");
  // URL serialization canonicalizes equivalent IPv6 spellings.
  return isIP(value) === 6
    ? new URL(`http://[${value}]/`).hostname.toLowerCase()
    : value;
}
/**
 * The request's source as the credential limiter takes it: per client only in
 * `trusted-ingress`, where the value is the client's own IP and the per-IP
 * signup, sign-in and mail buckets apply. In `shared` every client has the
 * same value, so those buckets stay off.
 */
export function requestClient(
  request: Request,
  config: SourceConfig,
): { value: string; perClient: boolean } {
  return {
    value: requestSource(request, config),
    perClient: config.mode === "trusted-ingress",
  };
}

export type RateLimitLogContext = {
  action: string;
  source?: string;
  perClient?: boolean;
  log?: (line: string) => void;
};

/**
 * The 429 every identity route answers: `Retry-After` is the seconds left in
 * the window of the bucket that refused (at least 1), so the page can say how
 * many minutes. The body keeps its code and its generic message; pages build
 * their words from the status and the header, never from this text.
 */
export function rateLimitedResponse(
  error: RateLimitFailure,
  context?: RateLimitLogContext,
): Response {
  const seconds = Math.max(1, Math.ceil(error.retryAfterSeconds));
  if (context) {
    const sourceHash = context.source
      ? hashBucketPart(
          context.perClient ? perClientKey(context.source) : context.source,
        ).slice(0, 8)
      : undefined;
    (context.log ?? console.warn)(
      logLine("identity", "rate_limited", {
        action: context.action,
        buckets: [...error.buckets],
        ...(sourceHash ? { sourceHash } : {}),
        retryAfterSeconds: seconds,
      }),
    );
  }
  return Response.json(
    { code: "rate_limited", message: "Too many attempts. Try again later." },
    {
      status: 429,
      headers: { ...noStoreHeaders, "Retry-After": String(seconds) },
    },
  );
}

export function passwordHandlers(
  dependencies: () => {
    credentials: PostgresCredentials;
    origin: string;
    secure: boolean;
    source: SourceConfig;
    logRateLimit?: (line: string) => void;
  },
) {
  return (action: PasswordAction) =>
    async (request: Request): Promise<Response> => {
      let client: { value: string; perClient: boolean } | undefined;
      let logRateLimit: ((line: string) => void) | undefined;
      try {
        const deps = dependencies();
        logRateLimit = deps.logRateLimit;
        const {
          credentials,
          origin,
          secure,
          source: sourceConfig,
        } = deps;
        if (request.headers.get("origin") !== origin)
          throw new IdentityFailure("forbidden");
        client = requestClient(request, sourceConfig);
        const source = client.value;
        const body = await boundedJson(request);
        const fields =
          action === "verify-email"
            ? ["token"]
            : action === "reset-password"
              ? ["token", "password"]
              : action === "change-password"
                ? ["currentPassword", "newPassword"]
                : ["register", "login"].includes(action)
                  ? ["email", "password"]
                  : ["email"];
        if (Object.keys(body).some((key) => !fields.includes(key)))
          throw new IdentityFailure("invalid_request");
        let message =
          "If the account is eligible, an email will arrive. Check your inbox and spam folder.";
        let cookie: string | undefined;
        let data: { purpose: string } | { revoked: number } | undefined;
        switch (action) {
          case "register":
            await credentials.register(body.email, body.password, client);
            break;
          case "resend-verification":
            await credentials.requestMail(body.email, "verify_email", client);
            break;
          case "request-reset":
            await credentials.requestMail(body.email, "reset_password", client);
            break;
          case "verify-email":
            await credentials.verifyEmail(body.token, source);
            message = "Email verified. Sign in again with your password.";
            break;
          case "reset-password":
            await credentials.resetPassword(body.token, body.password, source);
            message =
              "Password changed. Sign in again. Your second factors are unchanged.";
            break;
          case "login": {
            // The session remembers only the coarse "Browser · OS" (story 9.3);
            // the User-Agent itself goes no further than this line, and an
            // unrecognised one is a null label, never a failed sign-in.
            const issued = await credentials.login(
              body.email,
              body.password,
              client,
              deviceLabel(request.headers.get("user-agent")),
            );
            cookie = sessionCookie(
              issued.token,
              issued.session.expiresAt,
              secure,
            );
            data = { purpose: issued.session.purpose };
            message =
              issued.session.purpose === "email_pending"
                ? "Verify your email, then sign in again."
                : "Password verified. Continue to two-step verification.";
            break;
          }
          case "change-password": {
            // Story 9.4: the account page's change. The cookie's session is the
            // caller; it comes back under a fresh token with its expiry
            // unchanged, and every other session of the account has ended.
            const changed = await credentials.changePassword(
              cookieToken(request),
              body.currentPassword,
              body.newPassword,
              source,
            );
            cookie = sessionCookie(
              changed.token,
              changed.session.expiresAt,
              secure,
            );
            data = { revoked: changed.revoked };
            message =
              changed.revoked > 0
                ? "Password changed. Other sessions were signed out."
                : "Password changed.";
          }
        }
        const response = Response.json(
          { code: 0, message, ...(data ? { data } : {}) },
          { headers: noStoreHeaders },
        );
        if (cookie) response.headers.set("Set-Cookie", cookie);
        return response;
      } catch (error) {
        if (error instanceof RateLimitFailure)
          return rateLimitedResponse(error, {
            action,
            source: client?.value,
            perClient: client?.perClient,
            log: logRateLimit,
          });
        if (error instanceof BodyTooLarge)
          return Response.json(
            { code: "body_too_large", message: "Request body is too large." },
            { status: 413, headers: noStoreHeaders },
          );
        return failureResponse(error);
      }
    };
}
