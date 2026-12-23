import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator soft delete of a whole account (FR33). POST because the request
// removes nothing itself and only adds an audit-able state change: the target
// comes from the path and the operator from the session. One transaction sets
// `deleted_at`, bumps `auth_version`, revokes every session and writes the audit
// row; every public and private gate already reads that column, so both public
// address shapes answer 404 on the next request. What the account owns stays for
// 30 days; then the clean-up of stale accounts erases all of it. Nothing restores
// a deleted account.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  return handlers.deleteAccount(request, userId);
}
