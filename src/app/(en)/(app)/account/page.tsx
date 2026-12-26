import type { Metadata } from "next";
import { redirect } from "next/navigation";
import {
  accountReadFailed,
  settleAccount,
  type AccountView,
} from "@/components/app/account-view";
import { ChangePassword } from "@/components/app/change-password";
import { DeleteAccount } from "@/components/app/delete-account";
import {
  PageHeader,
  floatLine,
  ledgerCard,
  noteText,
  sectionLabel,
} from "@/components/app/page-header";
import { RegenerateCodes } from "@/components/app/regenerate-codes";
import { ReplacePasskey } from "@/components/app/replace-passkey";
import { ResetTwoStep } from "@/components/app/reset-two-step";
import { SessionActions } from "@/components/app/session-actions";
import { Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { loadAccount } from "@/server/account";
import { requirePageIdentity } from "@/server/identity/page";

export const metadata: Metadata = {
  title: "Your account · Geofeed Maintain",
  robots: { index: false, follow: false },
};

/*
 * Story 9.1: the account page behind the sidebar footer row (draft B, chosen
 * 2026-11-13): a Profile card, a Security card and a Sessions card, every value
 * from one owner-scoped read. The page itself writes nothing: the Password
 * row's Change (story 9.4), the Passkey row's Replace (story 9.2), the
 * Recovery codes row's Regenerate and the Two-step row's Reset (story 9.5) and
 * the Sessions card's sign-outs (story 9.3) are client actions that call the
 * identity routes, which re-check everything in their own transactions, then
 * refresh the page (Reset, which ends this session too, goes to sign-in).
 * Regenerate and Reset keep the evidence rules of the endpoints they call.
 * Ticket 10 adds a last card, Delete account, for everybody but a platform
 * administrator: it erases the account and goes to sign-in as well.
 */

// One Security row: label | value | action. The label column narrows on a phone,
// so a 390px screen keeps every row without scrolling sideways.
const row =
  "grid min-h-12 grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2.5 sm:grid-cols-[9rem_minmax(0,1fr)_auto]";
const rowLabel = "text-[13px] text-muted-foreground";

export default async function Page() {
  // Page gate only. The read below re-checks the session inside its own
  // authorized transaction; this check never becomes durable authority.
  try {
    await requirePageIdentity("private_read");
  } catch (error) {
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }
  let account: AccountView | null;
  try {
    account = await settleAccount(loadAccount());
  } catch (error) {
    // Only an identity failure gets here (a failed read settles to the failure
    // line): the session went bad after the gate, so it signs in again.
    if (error instanceof IdentityFailure) redirect("/identity/login");
    throw error;
  }

  return (
    <section>
      <PageHeader
        title="Your account."
        note="Who you are here, and how you sign in."
      />
      {account === null ? (
        <p role="status" className={cn(floatLine, "mt-1.5")}>
          {accountReadFailed}
        </p>
      ) : (
        <div className="mt-8 max-w-[760px] space-y-12">
          <section aria-labelledby="account-profile">
            <h2 id="account-profile" className={sectionLabel}>
              Profile
            </h2>
            <div
              className={cn(
                ledgerCard,
                "mt-3 flex items-center gap-3 px-4 py-3.5",
              )}
            >
              <span
                aria-hidden="true"
                className="flex size-[34px] shrink-0 items-center justify-center rounded-full bg-card font-mono text-[11px] font-semibold text-muted-foreground shadow-control"
              >
                {account.initials}
              </span>
              <div className="min-w-0">
                <p className="text-[14px] font-medium leading-5 [overflow-wrap:anywhere]">
                  {account.email}
                </p>
                <Words as="p" className={noteText}>
                  {account.role} · {account.verified} · since{" "}
                  <time dateTime={account.sinceIso}>{account.since}</time>
                </Words>
              </div>
            </div>
          </section>

          <section aria-labelledby="account-security">
            <h2 id="account-security" className={sectionLabel}>
              Security
            </h2>
            <dl
              className={cn(
                ledgerCard,
                "mt-3 divide-y divide-border/60 overflow-hidden",
              )}
            >
              <div className={row}>
                <dt className={rowLabel}>Password</dt>
                <dd className={noteText}>Set</dd>
                <ChangePassword />
              </div>
              <div className={row}>
                <dt className={rowLabel}>{account.factor.label}</dt>
                <dd className="flex items-center gap-1.5 text-[13px]">
                  {account.factor.state === "On" ? (
                    <>
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full bg-success"
                      />
                      <span>On</span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">Off</span>
                  )}
                </dd>
                {/* Only a passkey is replaced in place; an authenticator
                    account changes factor through Reset. */}
                {account.passkey ? <ReplacePasskey /> : null}
              </div>
              <div className={row}>
                <dt className={rowLabel}>Recovery codes</dt>
                <Words as="dd" className="text-[13px]">
                  <span className="font-mono tabular-nums">
                    {account.recovery.left}
                  </span>{" "}
                  <span className="text-[12.5px] text-muted-foreground">
                    of {account.recovery.total} left
                  </span>
                </Words>
                {/* Regenerate and Reset prove the factor the account signs
                    in with; with no factor on, there is nothing to prove. */}
                {account.factor.state === "On" ? (
                  <RegenerateCodes
                    kind={account.passkey ? "passkey" : "totp"}
                  />
                ) : null}
              </div>
              {/* The one destructive entry sits apart, on the sunken strip at
                  the card's foot (DESIGN.md "Components · Account page"). */}
              <div className={cn(row, "bg-muted")}>
                <dt className={rowLabel}>Two-step</dt>
                <dd className={noteText}>{account.reset}</dd>
                {account.factor.state === "On" ? (
                  <ResetTwoStep kind={account.passkey ? "passkey" : "totp"} />
                ) : null}
              </div>
            </dl>
          </section>

          <section aria-labelledby="account-sessions">
            <div className="flex items-baseline justify-between gap-3">
              <h2 id="account-sessions" className={sectionLabel}>
                Sessions
              </h2>
              <Words as="p" className={noteText}>
                <span className="font-mono tabular-nums">
                  {account.sessions.length}
                </span>{" "}
                active
              </Words>
            </div>
            <SessionActions
              sessions={account.sessions}
              waiting={account.waiting}
            />
          </section>

          {account.deletable ? (
            <section aria-labelledby="account-delete">
              <h2 id="account-delete" className={sectionLabel}>
                Delete account
              </h2>
              <dl className={cn(ledgerCard, "mt-3 overflow-hidden")}>
                <div className={row}>
                  <dt className={rowLabel}>Account</dt>
                  <dd className={noteText}>
                    Erases everything in it, and can&apos;t be undone
                  </dd>
                  <DeleteAccount
                    account={account.id}
                    kind={account.passkey ? "passkey" : "totp"}
                  />
                </div>
              </dl>
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
}
