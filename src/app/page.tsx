import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { identityCookieName } from "@/server/identity/http";
import { getIdentityStore } from "@/server/identity/runtime";

export const dynamic = "force-dynamic";

// The application's front door: it never renders. A visitor without a session is
// sent to sign in, a signed-in visitor who has not completed two-step
// verification is sent to finish it, and only then does the application open.
export default async function Home() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  const current = token
    ? await getIdentityStore().currentSession(token)
    : null;
  if (!current) redirect("/identity/login");
  if (current.session.purpose !== "full") redirect("/identity/mfa");
  redirect("/app");
}
