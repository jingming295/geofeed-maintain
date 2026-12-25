import { publicPagesSettingsHandlers } from "@/server/settings/public-pages-http";
import { publicPagesSettingsDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Open the public pages to everyone, or close them (epic 11). The next request
// for a public page already sees it.
const handlers = publicPagesSettingsHandlers(publicPagesSettingsDependencies);

export const POST = handlers.save;
