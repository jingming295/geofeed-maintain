import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator soft delete of one ASN record of the target account (FR33). POST
// for the same reason as the account delete: the row is marked, not removed. The
// record is resolved by `(user_id = target, id)` and the update is guarded on
// `deleted_at IS NULL`, so a foreign, unknown or already deleted record is one
// indistinguishable 404 with nothing written. Only that row's `deleted_at` moves:
// the same number under another account keeps serving, and the record's
// `public_id`, `revision`, prefixes, versions, files and annotations are kept.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string; asnId: string }> },
) {
  const { userId, asnId } = await context.params;
  return handlers.deleteAsn(request, userId, asnId);
}
