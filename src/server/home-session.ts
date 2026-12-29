import { faultCode, logLine } from "../infra/logging/redact";
import type { IdentityStore } from "../modules/identity/ports/store";

export type HomeSessionTarget =
  "/app" | "/identity/mfa" | "/identity/login" | null;

/*
 * Where `/` sends a visitor who carries a session cookie (epic 11
 * retrospective, F1; mirrors `src/server/identity/mfa-page.ts`).
 *
 * A healthy store sends a full session to `/app`, a restricted session to
 * `/identity/mfa`, and an unknown, expired, revoked or empty cookie on to the
 * public-site check (`null`). If the store cannot be constructed or queried
 * while a cookie is present, fail closed to `/identity/login` with a single
 * redacted log line carrying only the fault code — never a 500, and never a
 * token, URL or PII.
 *
 * No `server-only` and no Next imports, so the tests call it directly; the page
 * calls `redirect` itself, outside any try, because `redirect` throws to work.
 */
export async function homeSessionTarget(
  getStore: () => Pick<IdentityStore, "currentSession">,
  token: string,
  onError: (line: string) => void = (line) => console.error(line),
): Promise<HomeSessionTarget> {
  if (!token) return null;
  try {
    const current = await getStore().currentSession(token);
    if (!current) return null;
    return current.session.purpose === "full" ? "/app" : "/identity/mfa";
  } catch (error) {
    onError(
      logLine("public", "session_unreadable", { error: faultCode(error) }),
    );
    return "/identity/login";
  }
}
