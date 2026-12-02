import { catalogHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The owner's hard delete of one of their ASN records. POST rather than DELETE
// for the same reason as every other action on this surface: where the action
// lives is the request, and the body is an empty object the browser cannot use to
// smuggle a second target in. The record itself is resolved by
// `(session account, id)`, so a foreign, unknown or already deleted id is one
// indistinguishable 404 with nothing written.
const handlers = catalogHandlers(catalogDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ asnId: string }> },
) {
  const { asnId } = await context.params;
  return handlers.remove(request, asnId);
}
