import {
  EraseOutcomeUnknown,
  type MfaBeginPurpose,
  type MfaPurpose,
  type MfaService,
} from "../../modules/identity/application/mfa";
import { IdentityFailure } from "../../modules/identity/domain/policy";
import { RateLimitFailure } from "../../infra/db/identity-credentials";
import { logLine } from "../../infra/logging/redact";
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

/*
 * An erase that failed: 503 like every fault, and one line for the operator,
 * because nobody else can tell what went wrong with somebody's delete. The line
 * carries the error's code (a SQLSTATE, or a network error's) or its class,
 * never the account. `outcome_unknown` is the one answer that does not mean
 * "nothing changed", so the page can tell the two apart.
 */
function eraseFailureResponse(
  error: unknown,
  log: (line: string) => void,
): Response {
  const unknown = error instanceof EraseOutcomeUnknown;
  const fault = unknown ? error.cause : error;
  const code =
    fault && typeof fault === "object" && "code" in fault
      ? String(fault.code)
      : fault instanceof Error
        ? fault.name
        : "unknown";
  log(
    logLine("identity", unknown ? "delete_outcome_unknown" : "delete_failed", {
      error: code,
    }),
  );
  return unknown
    ? Response.json(
        {
          code: "outcome_unknown",
          message: "Identity service: outcome_unknown.",
        },
        { status: 503, headers: noStoreHeaders },
      )
    : failureResponse(error);
}

export function mfaHandlers(
  dependencies: () => {
    mfa: MfaService;
    origin: string;
    secure: boolean;
    source: SourceConfig;
    logRateLimit?: (line: string) => void;
    logFailure?: (line: string) => void;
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
    "delete",
    ...(options.replace ? ["replace"] : []),
  ];
  return (action: "actions" | "begin" | MfaPurpose) =>
    async (request: Request): Promise<Response> => {
      let client: { value: string; perClient: boolean } | undefined;
      let logRateLimit: ((line: string) => void) | undefined;
      let logFailure: ((line: string) => void) | undefined;
      try {
        const deps = dependencies();
        logRateLimit = deps.logRateLimit;
        logFailure = deps.logFailure;
        const { mfa, origin, secure, source } = deps;
        if (request.headers.get("origin") !== origin)
          throw new IdentityFailure("forbidden");
        const body = await boundedJson(request);
        // Stage one of a replace takes the password and, unless the session
        // holds recovery evidence, the current passkey's assertion; stage two
        // takes only the new passkey's registration. A delete takes reset's
        // proof but no recovery code: one works by signing in with it first.
        // It erases the caller's own account, so no body can name another.
        const fields =
          action === "begin"
            ? ["purpose"]
            : action === "replace"
              ? ["challenge", "password", "response"]
              : action === "replace_finish"
                ? ["challenge", "response"]
                : action === "delete"
                  ? ["challenge", "code", "password", "response"]
                  : [
                      "challenge",
                      "code",
                      "recoveryCode",
                      "password",
                      "response",
                    ];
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
            body.purpose as MfaBeginPurpose,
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
        // begin; a finished replace says so, and so does a delete. Other
        // purposes answer as before.
        const response = Response.json(
          {
            code: 0,
            message: result.reset
              ? "Two-step verification reset. Sign in and bind a new authenticator."
              : result.deleted
                ? "Your account was deleted."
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
                  ...(result.deleted ? { deleted: true } : {}),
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
        if (result.reset || result.deleted)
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
        if (action === "delete" && !(error instanceof IdentityFailure))
          return eraseFailureResponse(error, logFailure ?? console.error);
        return failureResponse(error);
      }
    };
}
