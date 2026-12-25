import "server-only";
import { cookies } from "next/headers";
import { faultCode, logLine } from "@/infra/logging/redact";
import type { SavedEmailSettings } from "@/modules/settings/domain/email";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { identityCookieName } from "@/server/identity/http";
import {
  emailSettingsDependencies,
  publicPagesSettingsDependencies,
} from "@/server/identity/runtime";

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

/**
 * How the public pages' switch stands, for the same page. `null` is "couldn't
 * read it", and the page must never show that as Off.
 */
export async function loadPublicPagesSetting(): Promise<{
  enabled: boolean;
} | null> {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    const { settings } = publicPagesSettingsDependencies();
    return { enabled: await settings.read(token) };
  } catch (error) {
    if (error instanceof IdentityFailure) throw error;
    console.error(
      logLine("public", "switch_unreadable", { error: faultCode(error) }),
    );
    return null;
  }
}
