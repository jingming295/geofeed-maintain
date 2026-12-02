import { mfaHandlers } from "@/server/identity/mfa-http";
import { mfaDependencies } from "@/server/identity/runtime";
export const runtime = "nodejs";
export const POST = mfaHandlers(mfaDependencies)("regenerate");
