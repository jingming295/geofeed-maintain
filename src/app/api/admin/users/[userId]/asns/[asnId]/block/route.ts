import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator independent takedown of one ASN record (FR20). POST, like the
// other state actions: nothing is removed, one audited state flag is written.
// Only `moderation_block`, the record's `revision` and its update time move, so
// the `f_` link and the AS number address both answer the shared 404 on the very
// next request while the pointer, every version, every file and every annotation
// are kept. The revision bump is what makes a generation accepted before this
// block stale: its finish compares a moved revision and publishes nothing.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string; asnId: string }> },
) {
  const { userId, asnId } = await context.params;
  return handlers.blockAsn(request, userId, asnId);
}
