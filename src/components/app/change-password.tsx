"use client";

import { useId, useRef, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { noteText } from "@/components/app/page-header";
import { RowForm, useRowForm } from "@/components/app/row-form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { call, type ApiCall } from "@/lib/client/api";
import { tooManyAttemptsMessage } from "@/modules/shared/retry-after";

/*
 * Epic 9 story 4: Change on the account page's Password row (DESIGN.md
 * "Components · Account page"). The row opens an inline form: the current
 * password, and a new one under the rule every new password follows. One
 * submit is one call to `POST /api/identity/change-password`, which re-checks
 * everything in its own transaction: the new hash is stored, every other
 * session of the account ends, and this browser's session comes back under a
 * fresh cookie with the same expiry, so this browser stays signed in. The page
 * is then refreshed, so the Sessions card lists what the server now holds.
 *
 * Only the server's success says "changed". A refusal says nothing changed. A
 * lost or unreadable answer may hide a change that landed, and with it the
 * end of this browser's old cookie, so it says which password to try next.
 * The toggle, panel, status line and focus are the row-form shell's
 * (`row-form.tsx`, story 6).
 */

export const changedMessage = "Password changed.";
export const othersSignedOutMessage =
  "Password changed. Other sessions were signed out.";
export const currentMismatchMessage =
  "Your current password didn't match. Nothing changed.";
export const newPasswordRuleMessage =
  "Use 12–128 characters for your new password.";
/** A 429's words: the minutes its `Retry-After` names, 15 without one. */
export const rateLimitedMessage = tooManyAttemptsMessage;
export const changeFailedMessage =
  "Couldn't change your password. Nothing changed.";
export const changeUnknownMessage =
  "Couldn't tell whether your password changed. If you're asked to sign in, try the new one.";

/**
 * The reset form's length check: code points, as the server counts them. A
 * lone surrogate is not text the server accepts, so it fails here too and gets
 * the same message instead of a misleading 400.
 */
function fitsRule(password: string): boolean {
  const length = [...password].length;
  return password.isWellFormed() && length >= 12 && length <= 128;
}

/** How many other sessions the change signed out; null for anything else. */
function revokedCount(reply: ApiCall): number | null {
  const data = reply.result?.data;
  if (
    reply.status !== 200 ||
    reply.result?.code !== 0 ||
    data === null ||
    typeof data !== "object"
  )
    return null;
  const revoked = (data as { revoked?: unknown }).revoked;
  return Number.isSafeInteger(revoked) && (revoked as number) >= 0
    ? (revoked as number)
    : null;
}

/** What a refusal from the identity service says; its transaction rolled back. */
export function refusalMessage(reply: ApiCall): string {
  if (reply.status === 401) return currentMismatchMessage;
  if (reply.status === 400) return newPasswordRuleMessage;
  if (reply.status === 429) return rateLimitedMessage(reply.retryAfter);
  return changeFailedMessage;
}

export function ChangePassword() {
  const router = useRouter();
  const form = useRowForm();
  const { field, busy } = form;
  const currentId = useId();
  const newId = useId();
  const noteId = useId();
  const newInput = useRef<HTMLInputElement>(null);

  async function submit(fields: FormData) {
    const currentPassword = String(fields.get("currentPassword") ?? "");
    // Read off the input itself: FormData holds USVStrings, which would turn a
    // lone surrogate into U+FFFD and let it past the check below.
    const newPassword =
      newInput.current?.value ?? String(fields.get("newPassword") ?? "");
    // The reset form's check, before anything is sent: the server applies the
    // same rule and would refuse with a 400.
    if (!fitsRule(newPassword)) {
      form.setMessage(newPasswordRuleMessage);
      newInput.current?.focus();
      newInput.current?.select();
      return;
    }
    form.start();
    let reply: ApiCall | null;
    try {
      reply = await call("/api/identity/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
    } catch {
      reply = null;
    }
    const revoked = reply ? revokedCount(reply) : null;
    // Focus then goes where the next step is: the field to fix, or the row's
    // Change once the form has closed.
    let target: RefObject<HTMLElement | null>;
    if (revoked !== null) {
      form.setOpen(false);
      form.setMessage(revoked > 0 ? othersSignedOutMessage : changedMessage);
      target = form.toggle;
      router.refresh();
    } else if (
      reply &&
      reply.status !== 200 &&
      // A 429 never ran, even one without a readable body (a proxy's).
      (reply.result !== null || reply.status === 429)
    ) {
      form.setMessage(refusalMessage(reply));
      target = reply.status === 400 ? newInput : field;
      // A 401 is also what an ended session gets: the refreshed page sends it
      // to sign-in, as any page load would.
      if (reply.status === 401) router.refresh();
    } else {
      form.setMessage(changeUnknownMessage);
      target = field;
    }
    form.finish(target);
  }

  return (
    <RowForm
      form={form}
      label="Change password"
      toggleText="Change"
      submitText="Change password"
      busyText="Changing…"
      onSubmit={submit}
    >
      <div className="space-y-1.5">
        <Label htmlFor={currentId}>Current password</Label>
        <Input
          ref={field}
          id={currentId}
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
          disabled={busy}
          className="sm:max-w-80"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={newId}>New password</Label>
        <Input
          ref={newInput}
          id={newId}
          name="newPassword"
          type="password"
          autoComplete="new-password"
          required
          disabled={busy}
          aria-describedby={noteId}
          className="sm:max-w-80"
        />
      </div>
      <p id={noteId} className={noteText}>
        Use 12–128 characters. Other sessions will be signed out; this browser
        stays signed in.
      </p>
    </RowForm>
  );
}
