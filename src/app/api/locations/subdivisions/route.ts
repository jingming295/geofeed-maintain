import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Public dictionary. `?country=XX` is required; no write method is exported.
const handlers = locationHandlers(locationDependencies);

export const GET = handlers.subdivisions;
