import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { MfaScreen } from "@/components/identity/mfa-screen";
import { identityCookieName } from "@/server/identity/http";
import { mfaPageTarget } from "@/server/identity/mfa-page";
import { getIdentityStore } from "@/server/identity/runtime";

/*
 * `/identity/mfa` is where a signed-in password finishes two-step
 * verification or sets up its first factor. A full session has nothing left to
 * do here: managing the factor (Regenerate and Reset) moved to the account
 * page (epic 9 story 5), so it goes there. Every other visitor gets the
 * two-step screen, exactly as before. The decision is `mfaPageTarget`.
 *
 * A page gate only, like `requireAppPage`: the MFA endpoints re-check the
 * session themselves.
 */
export default async function Page() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  let target: "/account" | null = null;
  try {
    target = await mfaPageTarget(getIdentityStore(), token);
  } catch {
    // The store itself could not be built: the screen as before.
  }
  // Outside the try: `redirect` throws to do its work.
  if (target) redirect(target);
  return <MfaScreen />;
}
