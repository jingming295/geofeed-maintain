import "server-only";
import { cookies } from "next/headers";
import type { SavedEmailSettings } from "@/modules/settings/domain/email";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { identityCookieName } from "@/server/identity/http";
import { emailSettingsDependencies } from "@/server/identity/runtime";

/**
 * The saved email settings for `/admin/settings`, so that the page arrives
 * whole. `saved: null` is "nobody has set it up yet"; a read that failed is
 * `null` as a whole, and the page must never mistake one for the other. An
 * identity refusal is the page's to answer, so only that one propagates.
 */
export async function loadEmailSettings(): Promise<{
  saved: SavedEmailSettings | null;
} | null> {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    return { saved: await emailSettingsDependencies().settings.read(token) };
  } catch (error) {
    if (error instanceof IdentityFailure) throw error;
    return null;
  }
}
