import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator disable (FR20/FR32). POST because the request only adds an
// audit-able action: nothing about the account is replaced. The target comes
// from the path and the operator from the session; one transaction bumps the
// target's auth_version, revokes every session, sets status='disabled' and
// writes the audit row. The public pointer, every version row, every file and
// every annotation survive, so 5.2 can restore the exact published version.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  return handlers.disable(request, userId);
}
