import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";
import { publicReadGate } from "@/server/identity/public-throttle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Public dictionary. Read-only by construction: this module exports no write
// method and the handler set has no country mutation.
const handlers = locationHandlers(locationDependencies);

// Red-team E1-F5: the shared anonymous read budget, before the dictionary
// query — a flood from one source stops here, a normal reader never sees it.
export async function GET(request: Request) {
  const gate = await publicReadGate(request);
  if (gate) return gate;
  return handlers.countries();
}
