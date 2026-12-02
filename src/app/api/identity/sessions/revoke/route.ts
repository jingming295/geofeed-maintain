import "server-only";
import { sessionHandlers } from "@/server/identity/http";
import { sessionDependencies } from "@/server/identity/runtime";

// Story 9.3: sign out one other session of the caller, `{ sessionId }`.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = sessionHandlers(sessionDependencies).revoke;
