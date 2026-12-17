import { emailSettingsHandlers } from "@/server/settings/email-http";
import { emailSettingsDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Save the site's email settings (ticket 9). Every field is checked again and
// the admin's sign-in password is asked for, with the limits of a password
// change; the next run of the mail worker uses what was saved. Answers the
// settings as the page reads them, never the SMTP password.
const handlers = emailSettingsHandlers(emailSettingsDependencies);

export const POST = handlers.save;
