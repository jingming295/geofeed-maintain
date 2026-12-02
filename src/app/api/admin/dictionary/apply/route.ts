import { dictionaryHandlers } from "@/server/catalog/dictionary-http";
import { dictionaryDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Apply (epic 10, stories 1 and 2): re-downloads the previewed release and
// writes exactly the previewed diff (adds, renames, and the retired and
// restored marks), a revision bump of every live record that prints a retired
// or restored code, the sync row and one audit row in one transaction, or
// nothing. The body is `{version, digest}` from the check.
const handlers = dictionaryHandlers(dictionaryDependencies);

export const POST = handlers.apply;
