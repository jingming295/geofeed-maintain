import { feedJobHandlers } from "@/server/catalog/feed-http";
import { feedJobDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The one poll a click needs. `GET` only: a job is finished by the worker, never
// by the browser.
const handlers = feedJobHandlers(feedJobDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string; jobId: string }> },
) {
  const { asnId, jobId } = await context.params;
  return handlers.read(request, asnId, jobId);
}
