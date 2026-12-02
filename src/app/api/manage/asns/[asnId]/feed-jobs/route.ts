import { feedJobHandlers } from "@/server/catalog/feed-http";
import { feedJobDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One generate click. `POST` because it creates a job; a repeated click with the
// same idempotency key answers the same job with its original deadline.
const handlers = feedJobHandlers(feedJobDependencies);

// The record's job still in flight, or `null`: how a reloaded page resumes.
export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.active(request, asnId);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.create(request, asnId);
}
