import "server-only";

import { cache } from "react";

import { cookies } from "next/headers";
import { PostgresAccount, type AccountSummary } from "@/infra/db/account";
import { getIdentityStore } from "@/server/identity/runtime";
import { identityCookieName } from "@/server/identity/http";

/*
 * Story 9.1: the account page's read, taken the way `loadOverview` takes the
 * aggregate. The token comes from the cookie the page gate already checked, and
 * the read re-checks the session in its own authorized transaction, so this
 * helper grants nothing by itself. `cache()` keeps it to one read per request
 * however many components ask for it.
 */
export const loadAccount = cache(async (): Promise<AccountSummary> => {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  return new PostgresAccount(getIdentityStore()).summary(token);
});
