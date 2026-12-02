import { feedJobHandlers } from "@/server/catalog/feed-http";
import { feedJobDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The pre-click read: server time, anchor TTL and the budget a click would get.
const handlers = feedJobHandlers(feedJobDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.anchor(request, asnId);
}
