import { prefixSyncHandlers } from "@/server/catalog/prefix-sync-http";
import { prefixSyncDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Applies one pending candidate: `POST` because it flips route state. The
// candidate is named by the path and the body carries only the revision and the
// digest the sync returned.
const handlers = prefixSyncHandlers(prefixSyncDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string; candidateId: string }> },
) {
  const { asnId, candidateId } = await context.params;
  return handlers.confirm(request, asnId, candidateId);
}
