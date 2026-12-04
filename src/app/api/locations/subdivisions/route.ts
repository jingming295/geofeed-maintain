import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";
import { publicReadGate } from "@/server/identity/public-throttle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Public dictionary. `?country=XX` is required; no write method is exported.
const handlers = locationHandlers(locationDependencies);

// Red-team E1-F5: the shared anonymous read budget, before the query.
export async function GET(request: Request) {
  const gate = await publicReadGate(request);
  if (gate) return gate;
  return handlers.subdivisions(request);
}
