import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The owner's hard delete of one of their zipcodes. Same shape and same 404 rule
// as the city delete beside it.
const handlers = locationHandlers(locationDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  return handlers.removeZipcode(request, id);
}
