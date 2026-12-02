import "server-only";
import { identityHandlers } from "@/server/identity/http";
import { identityDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = identityHandlers(identityDependencies).session;
