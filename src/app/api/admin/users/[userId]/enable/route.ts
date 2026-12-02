import { adminHandlers } from "@/server/catalog/admin-http";
import { adminDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Administrator re-enable (FR20/FR32), the mirror of disable. POST because the
// request only adds an audit-able action: nothing about the account is replaced.
// The target comes from the path and the operator from the session; one
// transaction sets status back to `active` (or `pending` for an account that
// never verified its email), bumps auth_version and writes the audit row. The
// pointer, every version row, every file and every annotation are untouched, so
// the next public request serves the version the disable took down.
const handlers = adminHandlers(adminDependencies);

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  return handlers.enable(request, userId);
}
