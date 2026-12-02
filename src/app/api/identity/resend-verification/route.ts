import { passwordHandlers } from "@/server/identity/password-http";
import { passwordDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const POST = passwordHandlers(passwordDependencies)("resend-verification");
