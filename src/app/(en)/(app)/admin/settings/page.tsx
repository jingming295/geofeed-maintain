import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { EmailSettingsPage } from "@/components/app/email-settings";
import { siteSettings } from "@/components/app/email-settings-view";
import { PageHeader } from "@/components/app/page-header";
import { PublicPagesSettings } from "@/components/app/public-pages-settings";
import { publicPagesName } from "@/components/app/public-pages-settings-view";
import { SettingsUnreadable } from "@/components/app/settings-unreadable";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";
import {
  loadEmailSettings,
  loadPublicPagesSetting,
} from "@/server/settings/page-data";

export const metadata: Metadata = {
  title: "Settings · Administration · Geofeed Maintain",
  robots: { index: false, follow: false },
};

/*
 * The site's settings (DESIGN.md "Components · Settings page"): the gateway its
 * email goes through (ticket 9) and, below it, the switch behind the public
 * pages (epic 11). The page arrives with what is saved, without the password,
 * and writes nothing itself: a test, a save and the switch are client calls to
 * `/api/admin/settings/*`, which re-check the admin capability and every value.
 * The sections are read apart and fail apart. A later setting gets a section of
 * its own below these.
 */
export default async function Page() {
  // Page gate only. The reads re-check the admin capability inside their own
  // authorized transactions; this check never becomes durable authority.
  let email: string;
  let settings: Awaited<ReturnType<typeof loadEmailSettings>>;
  let publicPagesSwitch: Awaited<ReturnType<typeof loadPublicPagesSetting>>;
  try {
    email = (await requirePageIdentity("admin")).user.email;
    settings = await loadEmailSettings();
    publicPagesSwitch = await loadPublicPagesSetting();
  } catch (error) {
    if (error instanceof IdentityFailure) {
      // A signed-in non-administrator must not learn that this page exists.
      if (error.code === "forbidden") notFound();
      redirect("/identity/login");
    }
    throw error;
  }
  const publicPages =
    publicPagesSwitch === null ? (
      <SettingsUnreadable name={publicPagesName} />
    ) : (
      <PublicPagesSettings loaded={publicPagesSwitch} />
    );
  // A failed read is never "not set up": it says so and offers no form, which
  // could only overwrite what is there.
  if (settings === null)
    return (
      <section>
        <PageHeader title={siteSettings.title} note={siteSettings.note} />
        <div className="mt-8 max-w-[760px]">
          <SettingsUnreadable name="Email" />
          {publicPages}
        </div>
      </section>
    );
  return (
    <EmailSettingsPage saved={settings.saved} email={email}>
      {publicPages}
    </EmailSettingsPage>
  );
}
