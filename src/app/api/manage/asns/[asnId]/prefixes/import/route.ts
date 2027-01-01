import { prefixHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handlers = prefixHandlers(catalogDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.importGeofeed(request, asnId);
}
