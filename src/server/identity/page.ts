import "server-only";
import { cookies } from "next/headers";
import { getIdentityStore } from "./runtime";
import { identityCookieName } from "./http";
import type { IdentityCapability } from "@/modules/identity/domain/policy";

// Call immediately before a private page read. Business reads/writes must also
// use authorizedRead/authorizedWrite; a layout check is not durable authority.
export async function requirePageIdentity(
  capability: IdentityCapability = "private_read",
) {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  return getIdentityStore().requireCapability(token, capability);
}
