import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getIdentityStore } from "./runtime";
import { identityCookieName } from "./http";
import { IdentityFailure } from "@/modules/identity/domain/policy";

/**
 * The gate every page inside the application shell goes through. It is a page
 * gate only: each read and write re-checks the session inside its own
 * authorized transaction, exactly like `requirePageIdentity`.
 *
 * The redirect is what makes the sign-in flow honest: no session means sign in,
 * a session that has not completed two-step verification means finish it, and
 * only a `full` session reaches the application.
 */
export async function requireAppPage() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  const store = getIdentityStore();
  const current = token ? await store.currentSession(token) : null;
  if (!current) redirect("/identity/login");
  if (current.session.purpose !== "full") redirect("/identity/mfa");
  try {
    return await store.requireCapability(token, "private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
}
