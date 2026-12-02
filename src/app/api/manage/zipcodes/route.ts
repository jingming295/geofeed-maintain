import { locationHandlers } from "@/server/catalog/location-http";
import { locationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Owner-scoped private dictionary; `?cityId=` narrows the list to one of the
// actor's own cities.
const handlers = locationHandlers(locationDependencies);

export const GET = handlers.zipcodes;
export const POST = handlers.addZipcode;
