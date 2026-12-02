import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Platform-administrator directory. Authority is re-checked from the users row
// inside every authorized transaction, so a removed role denies the next call.
const handlers = adminHandlers(adminDependencies);

export const GET = handlers.users;
