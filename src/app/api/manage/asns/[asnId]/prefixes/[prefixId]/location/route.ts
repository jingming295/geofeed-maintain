import { prefixHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Whole-location replacement on one owned prefix. PUT because the body is the
// complete desired location — `{}` clears it — rather than a patch of fields.
const handlers = prefixHandlers(catalogDependencies);

export async function PUT(
  request: Request,
  context: { params: Promise<{ asnId: string; prefixId: string }> },
) {
  const { asnId, prefixId } = await context.params;
  return handlers.setLocation(request, asnId, prefixId);
}
