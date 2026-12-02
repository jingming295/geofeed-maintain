import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The owner's hard delete of one of their cities. POST with an empty body, like
// the ASN delete: where the action lives is the request. The entry is resolved by
// `(session account, id)`, so a foreign, unknown or already deleted id is one
// indistinguishable 404 with nothing written.
const handlers = locationHandlers(locationDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  return handlers.removeCity(request, id);
}
