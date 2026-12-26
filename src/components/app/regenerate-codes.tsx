"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { noteText } from "@/components/app/page-header";
import { RowForm, useRowForm } from "@/components/app/row-form";
import {
  proofMessage,
  promptingMessage,
  recoveryHint,
  runProof,
  type ProofKind,
} from "@/components/app/two-step-proof";
import { Unfold } from "@/components/app/unfold";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Name, Words } from "@/components/ui/words";

/*
 * Epic 9 story 5: Regenerate on the account page's Recovery codes row (DESIGN.md
 * "Components · Account page"). The row opens an inline form: the current
 * password and, for an authenticator account, the authenticator's code; a
 * passkey account's device is asked after the submit. One submit runs the
 * proof in `two-step-proof.ts` against the existing regenerate endpoint.
 *
 * Only exactly 10 well-formed, unique codes from the server are shown, once,
 * in a panel under the row with Copy codes and Done. The codes live only in
 * this component's state, so a reload never shows them again. The panel
 * unfolds as the form folds away, and folds away itself when it is dismissed
 * (Done, or the row's Regenerate), like the form (`unfold.tsx`); the codes
 * stay readable until it has gone. Only then are they dropped and the page
 * refreshed, so the row counts the new set: a refresh while the codes are on
 * screen could replace the page (a failed account read shows only its failure
 * line) and take the one copy of them with it, the old codes being void
 * already. The toggle, form panel, status line and focus are the row-form
 * shell's (`row-form.tsx`, story 6).
 */

export function RegenerateCodes({ kind }: { kind: ProofKind }) {
  const router = useRouter();
  const passwordId = useId();
  const codeId = useId();
  const noteId = useId();
  const codesNameId = useId();
  const [codes, setCodes] = useState<string[] | null>(null);
  // Whether the codes panel is open; the codes outlive it while it folds.
  const [codesOpen, setCodesOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const codesPanel = useRef<HTMLDivElement>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Done, or the row's Regenerate, folds the codes away (see `dismissed`).
  const form = useRowForm({ onClose: () => setCodesOpen(false) });
  const { field, busy } = form;

  // The codes panel has folded and left the DOM: the codes go with it, and
  // now the row may count the new set.
  function dismissed() {
    setCodes(null);
    setCopied(false);
    router.refresh();
  }

  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );

  // Only a resolved clipboard write says "Copied" (1.2s); a refused one, or a
  // browser without the clipboard API, keeps the label.
  function copy() {
    if (!codes || typeof navigator.clipboard?.writeText !== "function") return;
    void navigator.clipboard
      .writeText(codes.join("\n"))
      .then(() => {
        setCopied(true);
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {
        // No fake confirmation.
      });
  }

  async function submit(fields: FormData) {
    form.start();
    // Focus then goes to the field to fix, or to the new codes, so the next
    // Tab reaches Copy codes.
    let target: RefObject<HTMLElement | null> = field;
    try {
      const outcome = await runProof({
        kind,
        action: "regenerate",
        password: String(fields.get("password") ?? ""),
        code: String(fields.get("code") ?? "").trim(),
        onPrompt: () => form.setMessage(promptingMessage),
      });
      form.setMessage(proofMessage("regenerate", outcome));
      if (outcome.kind === "regenerated") {
        form.setOpen(false);
        setCopied(false);
        setCodes(outcome.codes);
        setCodesOpen(true);
        target = codesPanel;
        return;
      }
      if (outcome.kind === "code-missing") target = codeInput;
      // A 401 is also what an ended session gets: the refreshed page sends it
      // to sign-in, as any page load would.
      if (outcome.kind === "refused" && outcome.status === 401)
        router.refresh();
    } finally {
      form.finish(target);
    }
  }

  return (
    <RowForm
      form={form}
      label="Regenerate recovery codes"
      toggleText="Regenerate"
      submitText="Regenerate codes"
      busyText="Regenerating…"
      expanded={form.open || codesOpen}
      onSubmit={submit}
      // Under the status line, so the codes' instruction reads first.
      after={
        <Unfold open={codesOpen} onFolded={dismissed}>
          {codes ? (
            <div
              ref={codesPanel}
              tabIndex={-1}
              role="group"
              aria-labelledby={codesNameId}
              className="mt-2 pb-1 outline-none"
            >
              <Name id={codesNameId}>New recovery codes</Name>
              {/* Two columns where a code fits twice (a full-width card), one
                  on a phone. A code never wraps: a list too narrow for one
                  scrolls inside itself instead of pushing the page. */}
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] gap-x-5 gap-y-1 overflow-x-auto whitespace-nowrap rounded-lg bg-muted px-3 py-2.5 font-mono text-[12px] leading-5 tabular-nums">
                {codes.map((code) => (
                  <li key={code}>{code}</li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button type="button" onClick={copy}>
                  {copied ? "Copied" : "Copy codes"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => form.close()}
                >
                  Done
                </Button>
              </div>
            </div>
          ) : null}
        </Unfold>
      }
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
        Your current codes stop working, and 10 new ones are shown once.{" "}
        {recoveryHint(kind)}
      </Words>
    </RowForm>
  );
}
