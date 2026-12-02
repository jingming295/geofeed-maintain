import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Public dictionary. Read-only by construction: this module exports no write
// method and the handler set has no country mutation.
const handlers = locationHandlers(locationDependencies);

export const GET = handlers.countries;
