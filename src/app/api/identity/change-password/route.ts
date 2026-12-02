import { passwordHandlers } from "@/server/identity/password-http";
import { passwordDependencies } from "@/server/identity/runtime";

// Story 9.4: the account page's password change, `{ currentPassword, newPassword }`.
export const runtime = "nodejs";
export const POST = passwordHandlers(passwordDependencies)("change-password");
