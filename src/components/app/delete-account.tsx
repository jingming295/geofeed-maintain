"use client";

import { useEffect, useId, useRef, type RefObject } from "react";
import { noteText } from "@/components/app/page-header";
import { RowForm, useRowForm } from "@/components/app/row-form";
import {
  deleteNote,
  proofMessage,
  promptingMessage,
  recoveryHint,
  runDelete,
  type ProofKind,
} from "@/components/app/two-step-proof";
import { motionMs } from "@/components/app/unfold";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/*
 * Ticket 10: Delete on the account page's last card (DESIGN.md "Components ·
 * Account page"). It opens like Reset's row, says what goes before it asks for
 * anything, and takes Reset's proof under its own purpose
 * (`two-step-proof.ts`). Only the server's `deleted: true` counts: the browser
 * then goes to sign-in, which says so once. An account that turns out to be
 * gone already goes there too, without the sentence, and so does an old tab
 * whose browser has signed in to another account since (`runDelete`). The
 * toggle, panel, status line and focus are the row-form shell's
 * (`row-form.tsx`).
 */

/**
 * To sign-in with a full page load, unlike Reset: nothing of the erased
 * account stays in this tab's memory, where Back could still show it.
 */
function leave(deleted: boolean) {
  window.location.replace(
    deleted ? "/identity/login?deleted=1" : "/identity/login",
  );
}

// Below the open form: room for its status line, two lines on a phone.
const footRoom = 64;

/**
 * This card ends the page, so its form unfolds past the window's edge. The
 * page follows it, frame by frame and as far as the card's top stays in view,
 * so what goes, the fields and the buttons are all there to see.
 */
function followUnfold(card: HTMLElement): () => void {
  // The motion starts with the next frame, so this ends a little after it.
  const end = performance.now() + motionMs(true) + 50;
  let frame = requestAnimationFrame(function follow() {
    const { top, bottom } = card.getBoundingClientRect();
    const hidden = Math.min(bottom + footRoom - window.innerHeight, top);
    if (hidden > 0) window.scrollBy({ top: hidden, behavior: "instant" });
    if (performance.now() < end) frame = requestAnimationFrame(follow);
  });
  return () => cancelAnimationFrame(frame);
}

export function DeleteAccount({
  account,
  kind,
}: {
  /** The id of the account the page shows: no other one may be erased here. */
  account: string;
  kind: ProofKind;
}) {
  const form = useRowForm();
  const { field, busy, open, toggle } = form;
  const passwordId = useId();
  const codeId = useId();
  const noteId = useId();
  const hintId = useId();
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const card = toggle.current?.closest("dl");
    if (open && card) return followUnfold(card);
  }, [open, toggle]);

  async function submit(fields: FormData) {
    form.start();
    let leaving = false;
    // Focus then goes to the field to fix.
    let target: RefObject<HTMLElement | null> = field;
    try {
      const outcome = await runDelete({
        account,
        kind,
        password: String(fields.get("password") ?? ""),
        code: String(fields.get("code") ?? "").trim(),
        onPrompt: () => form.setMessage(promptingMessage),
      });
      if (outcome.kind === "deleted" || outcome.kind === "signed-out") {
        // The form stays busy until the sign-in page replaces this one.
        leaving = true;
        leave(outcome.kind === "deleted");
        return;
      }
      form.setMessage(proofMessage("delete", outcome));
      if (outcome.kind === "code-missing") target = codeInput;
    } finally {
      if (!leaving) form.finish(target);
    }
  }

  return (
    <RowForm
      form={form}
      label="Delete account"
      toggleText="Delete"
      destructive
      submitText="Delete account"
      busyText="Deleting…"
      onSubmit={submit}
    >
      <p id={noteId} className={noteText}>
        {deleteNote}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor={passwordId}>Current password</Label>
        <Input
          ref={field}
          id={passwordId}
          name="password"
          type="password"
          autoComplete="current-password"
          required
          disabled={busy}
          aria-describedby={`${noteId} ${hintId}`}
          className="sm:max-w-80"
        />
      </div>
      {/* Not required: within 10 minutes of a recovery-code sign-in the
          password alone is enough, and only the server knows that. */}
      {kind === "totp" ? (
        <div className="space-y-1.5">
          <Label htmlFor={codeId}>Authenticator code</Label>
          <Input
            ref={codeInput}
            id={codeId}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            disabled={busy}
            aria-describedby={hintId}
            className="font-mono tabular-nums sm:max-w-40"
          />
        </div>
      ) : null}
      <p id={hintId} className={noteText}>
        {recoveryHint(kind)}
      </p>
    </RowForm>
  );
}
