import { prefixSyncHandlers } from "@/server/catalog/prefix-sync-http";
import { prefixSyncDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The record's pending zero-active candidate, loaded with the page. A read, so no
// origin gate: the cookie decides whose record is asked for.
const handlers = prefixSyncHandlers(prefixSyncDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.candidate(request, asnId);
}
