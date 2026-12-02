import type { IdentityStore } from "../../modules/identity/ports/store";

/*
 * Where `/identity/mfa` sends its visitor (epic 9 story 5, pulled out by the
 * epic 9 retrospective so the decision is pinned by the pg suite). Only a full
 * session has nothing left to do there and goes to the account page; a sign-in
 * still at its two-step step must stay, or it could never finish signing in.
 * Everything else — no cookie, a restricted, signed-out or unknown session, or
 * a store that cannot be read — gets the two-step screen as before: the
 * screen's own calls meet the same store and re-check the session themselves.
 *
 * No `server-only` and no Next imports, so the tests call it directly; the page
 * calls `redirect` itself, outside any try, because `redirect` throws to work.
 */
export async function mfaPageTarget(
  store: Pick<IdentityStore, "currentSession">,
  token: string,
): Promise<"/account" | null> {
  if (!token) return null;
  try {
    const current = await store.currentSession(token);
    return current?.session.purpose === "full" ? "/account" : null;
  } catch {
    return null;
  }
}
