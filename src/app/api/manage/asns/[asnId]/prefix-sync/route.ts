import { prefixSyncHandlers } from "@/server/catalog/prefix-sync-http";
import { prefixSyncDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One explicit refresh of this record's prefixes. `POST` because it writes the
// record's route state; the body is empty and the record comes from the path.
const handlers = prefixSyncHandlers(prefixSyncDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.create(request, asnId);
}
