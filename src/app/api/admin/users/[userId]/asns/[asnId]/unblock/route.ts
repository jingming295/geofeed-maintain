import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator lifting of the independent takedown of one ASN record (FR20).
// The mirror of `.../block`: same audited state flag, same revision bump, and
// nothing published of its own. The pointer never moved, so the version it
// already held is served again on both address shapes; a record that never
// published keeps answering 404, and no version is created either way.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string; asnId: string }> },
) {
  const { userId, asnId } = await context.params;
  return handlers.unblockAsn(request, userId, asnId);
}
