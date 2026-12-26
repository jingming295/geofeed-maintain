"use client";

import { useId, useRef, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { noteText } from "@/components/app/page-header";
import { RowForm, useRowForm } from "@/components/app/row-form";
import {
  proofMessage,
  promptingMessage,
  recoveryHint,
  resetNote,
  runProof,
  type ProofKind,
} from "@/components/app/two-step-proof";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Words } from "@/components/ui/words";

/*
 * Epic 9 story 5: Reset on the account page's Two-step row (DESIGN.md
 * "Components · Account page"), the card's one destructive action. The row
 * opens an inline form with the same proof as Regenerate (`two-step-proof.ts`)
 * against the existing reset endpoint, which removes the factor and the
 * recovery codes and ends every session of the account, this one too, and
 * clears this browser's cookie. Only the server's `reset: true` counts: the
 * browser then goes to sign-in, where signing in leads to setting up a new
 * factor. The toggle, panel, status line and focus are the row-form shell's
 * (`row-form.tsx`, story 6).
 */

export function ResetTwoStep({ kind }: { kind: ProofKind }) {
  const router = useRouter();
  const form = useRowForm();
  const { field, busy } = form;
  const passwordId = useId();
  const codeId = useId();
  const noteId = useId();
  const codeInput = useRef<HTMLInputElement>(null);

  async function submit(fields: FormData) {
    form.start();
    let leaving = false;
    // Focus then goes to the field to fix.
    let target: RefObject<HTMLElement | null> = field;
    try {
      const outcome = await runProof({
        kind,
        action: "reset",
        password: String(fields.get("password") ?? ""),
        code: String(fields.get("code") ?? "").trim(),
        onPrompt: () => form.setMessage(promptingMessage),
      });
      if (outcome.kind === "reset") {
        // This session has ended with every other one. The form stays busy
        // until the sign-in page replaces this one.
        leaving = true;
        router.replace("/identity/login");
        router.refresh();
        return;
      }
      form.setMessage(proofMessage("reset", outcome));
      if (outcome.kind === "code-missing") target = codeInput;
      // A 401 is also what an ended session gets: the refreshed page sends it
      // to sign-in, as any page load would.
      if (outcome.kind === "refused" && outcome.status === 401)
        router.refresh();
    } finally {
      if (!leaving) form.finish(target);
    }
  }

  // Destructive like every other destructive action: the quiet toggle in the
  // destructive ink, and a destructive submit.
  return (
    <RowForm
      form={form}
      label="Reset two-step verification"
      toggleText="Reset"
      destructive
      submitText="Reset two-step verification"
      busyText="Resetting…"
      onSubmit={submit}
    >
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
          aria-describedby={noteId}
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
            aria-describedby={noteId}
            className="font-mono tabular-nums sm:max-w-40"
          />
        </div>
      ) : null}
      <Words as="p" id={noteId} className={noteText}>
        {resetNote(kind)} {recoveryHint(kind)}
      </Words>
    </RowForm>
  );
}
