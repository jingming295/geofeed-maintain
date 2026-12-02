import { feedHistoryHandlers } from "@/server/catalog/feed-history-http";
import { feedHistoryDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The owner's retained versions: five rows at most, never paginated because
// retention bounds them.
const handlers = feedHistoryHandlers(feedHistoryDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.list(request, asnId);
}
