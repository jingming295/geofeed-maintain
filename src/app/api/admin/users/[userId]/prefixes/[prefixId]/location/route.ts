import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Whole-location replacement on one prefix of the target user. PUT because the
// body is the complete desired location — `{}` clears it — rather than a patch
// of fields. The prefix is resolved by (user_id = target, id), never by ASN.
const handlers = adminHandlers(adminDependencies);

export async function PUT(
  request: Request,
  context: { params: Promise<{ userId: string; prefixId: string }> },
) {
  const { userId, prefixId } = await context.params;
  return handlers.setLocation(request, userId, prefixId);
}
