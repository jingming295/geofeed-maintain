import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Owner-scoped private dictionary; the legacy /api/location/* handlers stay on
// SQLite untouched.
const handlers = locationHandlers(locationDependencies);

export const GET = handlers.cities;
export const POST = handlers.addCity;
