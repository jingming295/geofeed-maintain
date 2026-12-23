import { LoginScreen } from "@/components/identity/login-screen";
import type { AuthMode } from "@/components/identity/auth-panel";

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
  return <LoginScreen initialMode={initialMode} deleted={deleted === "1"} />;
}
