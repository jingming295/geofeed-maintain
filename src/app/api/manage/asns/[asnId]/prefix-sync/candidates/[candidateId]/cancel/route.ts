import { prefixSyncHandlers } from "@/server/catalog/prefix-sync-http";
import { prefixSyncDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Discards one pending candidate. It writes nothing but the candidate's state, so
// the body is an empty object and the path is the only input.
const handlers = prefixSyncHandlers(prefixSyncDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string; candidateId: string }> },
) {
  const { asnId, candidateId } = await context.params;
  return handlers.cancel(request, asnId, candidateId);
}
