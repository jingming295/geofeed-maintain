import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator MFA reset after identity verification (FR37). POST because the
// request only adds an audit-able action: nothing about the account is replaced.
// The target comes from the path, the operator from the session, and the reset
// clears factors, recovery codes, challenges and sessions in one transaction.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  return handlers.resetMfa(request, userId);
}
