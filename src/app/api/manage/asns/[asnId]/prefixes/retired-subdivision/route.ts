import { prefixHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Replace… (A13): every prefix of the record on a retired subdivision moves to a
// current one, or to none, in one write. POST, because the body names a set of
// the record's prefixes by their code rather than one resource to replace.
const handlers = prefixHandlers(catalogDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.replaceRetiredSubdivision(request, asnId);
}
