import { LoginScreen } from "@/components/identity/login-screen";
import type { AuthMode } from "@/components/identity/auth-panel";
import { pageUrl } from "@/content/public-pages";
import { loadPublicSite } from "@/server/public-site";

const modes: AuthMode[] = [
  "register",
  "request-reset",
  "resend-verification",
  "reset-password",
  "verify-email",
];

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    mode?: string | string[];
    /** `1` right after an account was deleted (`delete-account.tsx`). */
    deleted?: string | string[];
  }>;
}) {
  const { mode, deleted } = await searchParams;
  const value = Array.isArray(mode) ? mode[0] : mode;
  const initialMode = modes.includes(value as AuthMode)
    ? (value as AuthMode)
    : undefined;
  // Handed down whatever is asked for: signing up is one press away from signing
  // in, in the browser alone.
  const site = await loadPublicSite();
  const legal = site.open
    ? {
        terms: pageUrl(site.origin, "terms", "en"),
        privacy: pageUrl(site.origin, "privacy", "en"),
      }
    : undefined;
  return (
    <LoginScreen
      initialMode={initialMode}
      deleted={deleted === "1"}
      legal={legal}
    />
  );
}
