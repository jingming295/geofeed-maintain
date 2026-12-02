import { stripPrefixHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The inspector card's single-prefix read (story 8.5); indexes address the
// same run-shaped prefix order the /app strips draw from.
const handlers = stripPrefixHandlers(catalogDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.get(request, asnId);
}
