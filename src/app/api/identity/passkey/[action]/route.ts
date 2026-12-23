import { passkeyHandlers } from "@/server/identity/passkey-http";
import { passkeyDependencies } from "@/server/identity/runtime";
import { noStoreHeaders } from "@/server/identity/http";
export const runtime = "nodejs";
export async function POST(
  request: Request,
  context: { params: Promise<{ action: string }> },
) {
  const { action } = await context.params;
  if (
    action !== "begin" &&
    action !== "setup" &&
    action !== "login" &&
    action !== "regenerate" &&
    action !== "reset" &&
    action !== "delete" &&
    action !== "replace" &&
    action !== "replace-finish"
  )
    return Response.json(
      { code: "invalid_request" },
      { status: 400, headers: noStoreHeaders },
    );
  // The URL spells the registration stage with a hyphen; the purpose is
  // `replace_finish`.
  return passkeyHandlers(passkeyDependencies)(
    action === "replace-finish" ? "replace_finish" : action,
  )(request);
}
