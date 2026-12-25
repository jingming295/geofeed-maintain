import { AuthFrame } from "@/components/identity/auth-frame";

// One frame for every account screen: registration, verification and session
// status look like the sign-in screen, so moving between them never feels like
// landing on a different site.
export default function IdentityShellLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <AuthFrame width="max-w-[560px]">{children}</AuthFrame>;
}
