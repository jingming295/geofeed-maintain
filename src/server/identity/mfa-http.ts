import type {
  MfaService,
  MfaPurpose,
} from "../../modules/identity/application/mfa";
import { IdentityFailure } from "../../modules/identity/domain/policy";
import { RateLimitFailure } from "../../infra/db/identity-credentials";
import {
  boundedJson,
  BodyTooLarge,
  rateLimitedResponse,
  requestClient,
  type SourceConfig,
} from "./password-http";
import {
  cookieToken,
  failureResponse,
  identityCookieName,
  noStoreHeaders,
  sessionCookie,
} from "./http";

export function mfaHandlers(
  dependencies: () => {
    mfa: MfaService;
    origin: string;
    secure: boolean;
    source: SourceConfig;
    logRateLimit?: (line: string) => void;
  },
  // Only the passkey routes take a passkey replace — the `replace` begin purpose
  // and its two stages. The TOTP routes keep exactly their own purposes.
  options: { replace?: boolean } = {},
) {
  const purposes = [
    "authenticate",
    "recovery",
    "regenerate",
    "reset",
    ...(options.replace ? ["replace"] : []),
  ];
  return (action: "actions" | "begin" | MfaPurpose) =>
    async (request: Request): Promise<Response> => {
      let client: { value: string; perClient: boolean } | undefined;
      let logRateLimit: ((line: string) => void) | undefined;
      try {
        const deps = dependencies();
        logRateLimit = deps.logRateLimit;
        const { mfa, origin, secure, source } = deps;
        if (request.headers.get("origin") !== origin)
          throw new IdentityFailure("forbidden");
        const body = await boundedJson(request);
        // Stage one of a replace takes the password and, unless the session
        // holds recovery evidence, the current passkey's assertion; stage two
        // takes only the new passkey's registration.
        const fields =
          action === "begin"
            ? ["purpose"]
            : action === "replace"
              ? ["challenge", "password", "response"]
              : action === "replace_finish"
                ? ["challenge", "response"]
                : ["challenge", "code", "recoveryCode", "password", "response"];
        if (
          Object.keys(body).some((key) => !fields.includes(key)) ||
          ((action === "replace" || action === "replace_finish") &&
            !options.replace)
        )
          throw new IdentityFailure("invalid_request");
        const token = cookieToken(request);
        client = requestClient(request, source);
        const from = client.value;
        if (action === "actions")
          return Response.json(
            { code: 0, data: await mfa.actions(token, from) },
            { headers: noStoreHeaders },
          );
        if (action === "begin") {
          if (
            typeof body.purpose !== "string" ||
            !purposes.includes(body.purpose)
          )
            throw new IdentityFailure("invalid_request");
          const data = await mfa.begin(
            token,
            body.purpose as
              "authenticate" | "recovery" | "regenerate" | "reset" | "replace",
            from,
          );
          return Response.json(
            { code: 0, message: "Complete two-step verification.", data },
            { headers: noStoreHeaders },
          );
        }
        const result = await mfa.complete(
          token,
          body.challenge,
          action,
          {
            code: body.code,
            recoveryCode: body.recoveryCode,
            password: body.password,
            response: body.response,
          },
          from,
        );
        // A replace proof answers with its registration stage, shaped like a
        // begin; a finished replace says so. Other purposes answer as before.
        const response = Response.json(
          {
            code: 0,
            message: result.reset
              ? "Two-step verification reset. Sign in and bind a new authenticator."
              : result.stage
                ? "Create your new passkey."
                : result.replaced
                  ? "Passkey replaced."
                  : "Verification complete.",
            data: result.stage
              ? { ...result.stage, recoveryEvidence: false }
              : {
                  ...(result.recoveryCodes
                    ? { recoveryCodes: result.recoveryCodes }
                    : {}),
                  purpose: result.issued?.session.purpose,
                  recoveryEvidence: result.recoveryEvidence ?? false,
                  ...(result.reset ? { reset: true } : {}),
                  ...(result.replaced ? { replaced: true } : {}),
                },
          },
          { headers: noStoreHeaders },
        );
        if (result.issued)
          response.headers.set(
            "Set-Cookie",
            sessionCookie(
              result.issued.token,
              result.issued.session.expiresAt,
              secure,
            ),
          );
        if (result.reset)
          response.headers.set(
            "Set-Cookie",
            `${identityCookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
          );
        return response;
      } catch (error) {
        if (error instanceof RateLimitFailure)
          return rateLimitedResponse(error, {
            action: `${options.replace ? "passkey" : "mfa"}:${action}`,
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
