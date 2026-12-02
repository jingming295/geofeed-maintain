import { dictionaryHandlers } from "@/server/catalog/dictionary-http";
import { dictionaryDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Check for updates (epic 10, stories 1 and 2): downloads the newest official
// iso-codes release, validates it and previews what a sync would add, rename,
// retire and restore, with how many prefixes, cities and zipcodes use each code
// to retire. `POST` because it reaches the network on the server's behalf; the
// body is `{}` and nothing is written.
const handlers = dictionaryHandlers(dictionaryDependencies);

export const POST = handlers.check;
