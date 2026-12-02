import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One target's ASNs, prefixes with their locations, and its own private
// dictionaries. An unknown or soft-deleted target is a 404.
const handlers = adminHandlers(adminDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  return handlers.resources(request, userId);
}
