import { emailSettingsHandlers } from "@/server/settings/email-http";
import { emailSettingsDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Send one test email through the values in the body, saved or not (ticket 9).
// It may take up to 30 seconds and answers 200 with what came of it, named by
// class and never in the gateway's words; nothing is saved and the mail queue
// is not touched. Ten tests that reach a gateway per admin and 15 minutes.
const handlers = emailSettingsHandlers(emailSettingsDependencies);

export const POST = handlers.test;
