import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { EmailSettingsPage } from "@/components/app/email-settings";
import {
  settingsReadFailed,
  siteSettings,
} from "@/components/app/email-settings-view";
import { floatLine, PageHeader } from "@/components/app/page-header";
import { cn } from "@/lib/utils";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { requirePageIdentity } from "@/server/identity/page";
import { loadEmailSettings } from "@/server/settings/page-data";

export const metadata: Metadata = {
  title: "Settings · Administration · Geofeed Maintain",
  robots: { index: false, follow: false },
};

/*
 * Ticket 9: the site's settings, today the gateway its email goes through
 * (DESIGN.md "Components · Settings page"). The page arrives with what is
 * saved, without the password, and writes nothing itself: a test and a save are
 * client calls to `/api/admin/settings/email*`, which re-check the admin
 * capability and every value. A later setting gets a section of its own below
 * Email.
 */
export default async function Page() {
  // Page gate only. The read re-checks the admin capability inside its own
  // authorized transaction; this check never becomes durable authority.
  let email: string;
  let settings: Awaited<ReturnType<typeof loadEmailSettings>>;
  try {
    email = (await requirePageIdentity("admin")).user.email;
    settings = await loadEmailSettings();
  } catch (error) {
    if (error instanceof IdentityFailure) {
      // A signed-in non-administrator must not learn that this page exists.
      if (error.code === "forbidden") notFound();
      redirect("/identity/login");
    }
    throw error;
  }
  // A failed read is never "not set up": it says so and offers no form, which
  // could only overwrite what is there.
  if (settings === null)
    return (
      <section>
        <PageHeader title={siteSettings.title} note={siteSettings.note} />
        <p role="status" className={cn(floatLine, "mt-1.5")}>
          {settingsReadFailed}
        </p>
      </section>
    );
  return <EmailSettingsPage saved={settings.saved} email={email} />;
}
