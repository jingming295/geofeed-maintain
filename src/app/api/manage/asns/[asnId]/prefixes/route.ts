import { prefixHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// New catalog path; the legacy /api/asn/* handlers stay on SQLite untouched.
const handlers = prefixHandlers(catalogDependencies);

export async function GET(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.list(request, asnId);
}
