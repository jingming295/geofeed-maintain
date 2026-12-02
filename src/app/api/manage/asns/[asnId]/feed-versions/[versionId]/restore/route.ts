import { feedHistoryHandlers } from "@/server/catalog/feed-history-http";
import { feedHistoryDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One restore: `POST` because it moves the public pointer. The version is named
// by the path, so the body is an empty object and nothing else.
const handlers = feedHistoryHandlers(feedHistoryDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string; versionId: string }> },
) {
  const { asnId, versionId } = await context.params;
  return handlers.restore(request, asnId, versionId);
}
