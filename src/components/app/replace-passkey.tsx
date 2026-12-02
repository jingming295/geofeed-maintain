"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import {
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from "@simplewebauthn/browser";
import { noteText } from "@/components/app/page-header";
import { RowForm, useRowForm } from "@/components/app/row-form";
import {
  answered,
  post,
  promptClosedMessage,
  promptEnded,
  prove,
  rateLimitedMessage,
  type ProofStop,
} from "@/components/app/two-step-proof";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ApiCall } from "@/lib/client/api";

/*
 * Epic 9 story 2: Replace on the account page's Passkey row (DESIGN.md
 * "Components · Account page"). The row opens an inline form; one submit runs
 * the whole two-stage replace in place:
 *
 *   1. proof — the current password plus the stored passkey's assertion (the
 *      first device prompt), or, within ten minutes of a recovery-code sign-in,
 *      the password alone: the server says which when the replace begins;
 *   2. registration — only after the server accepted the proof, the second
 *      device prompt creates the new passkey, and the server swaps it in.
 *
 * The registration stage lives at most five minutes for this session. If its
 * prompt is closed or refused (some browsers only open a prompt straight from a
 * click), or the final save fails or is rate limited, the form keeps that
 * stage and offers "Create new passkey" instead of asking for the proof again —
 * after a recovery-code sign-in the evidence is already spent. Only the
 * server's success says "Passkey replaced."; failures say nothing changed, and
 * never which check refused.
 *
 * Since story 6 the proof stage runs through `prove` in `two-step-proof.ts`,
 * the flow Regenerate and Reset take, and the toggle, panel, status line and
 * focus are the row-form shell's (`row-form.tsx`). The registration stage and
 * every word here stay Replace's own.
 */

export const replacedMessage = "Passkey replaced.";
export const replaceFailedMessage =
  "Couldn't replace your passkey. Nothing changed.";
// The save may or may not have landed when its answer is lost; the next
// sign-in shows which passkey the account now takes.
export const replaceUnknownMessage =
  "Couldn't tell whether your passkey was replaced. Sign in again to check.";

// A stage lives at most five minutes. This side counts them from the stage's
// arrival on its own clock and never compares that clock with the server's; a
// stage the server has already ended is refused there, and the proof starts over.
const stageLimitMs = 300_000;

type Stage = {
  challenge: string;
  options: PublicKeyCredentialCreationOptionsJSON;
  /** This browser's clock: when to stop offering the stage. */
  deadline: number;
};

// The status line while the device works: the current passkey's prompt, then
// the new one's.
const confirmingMessage = "Confirm with your current passkey…";
const creatingMessage = "Create the new passkey on your device…";

function failureFor(reply: ApiCall | null): string {
  return reply?.status === 429
    ? rateLimitedMessage(reply.retryAfter)
    : replaceFailedMessage;
}

/**
 * Whether a refused save leaves the registration stage live: a failed save
 * rolled back, and a 429 never reached it. Anything else means the stage is
 * gone (expired, used, another session) and the proof starts again.
 */
export const stageKept = (status: number): boolean =>
  status === 503 || status === 429;

/** How the proof stage stopped before its proof call, in Replace's words. */
function stopMessage(stop: ProofStop): string {
  if (stop.kind === "prompt-closed") return promptClosedMessage;
  if (stop.kind === "refused" && stop.status === 429)
    return rateLimitedMessage(stop.retryAfter);
  return replaceFailedMessage;
}

/** The proof call's answer as the registration stage, or null if it is not. */
function readStage(reply: ApiCall | null): Stage | null {
  const next = answered(reply);
  const options = next?.options as
    PublicKeyCredentialCreationOptionsJSON | undefined;
  if (
    !next ||
    next.action !== "replace_finish" ||
    typeof next.challenge !== "string" ||
    typeof next.expiresAt !== "string" ||
    !options ||
    typeof options.challenge !== "string"
  )
    return null;
  return {
    challenge: next.challenge,
    options,
    deadline: Date.now() + stageLimitMs,
  };
}

export function ReplacePasskey() {
  const router = useRouter();
  const passwordId = useId();
  const noteId = useId();
  const [stage, setStage] = useState<Stage | null>(null);
  const form = useRowForm({ onClose: () => setStage(null) });
  const { field, busy } = form;

  // A stage nobody finished stops being offered when it lapses: the form goes
  // back to asking for the proof.
  useEffect(() => {
    if (!stage) return;
    const timer = setTimeout(
      () => setStage(null),
      Math.max(0, stage.deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [stage]);

  /** Stage two: the new passkey, then the swap. */
  async function create(live: Stage) {
    form.setMessage(creatingMessage);
    let registration: unknown;
    try {
      registration = await startRegistration({ optionsJSON: live.options });
    } catch (error) {
      // The stage is still good: "Create new passkey" asks the device again.
      form.setMessage(stopMessage(promptEnded(error)));
      return;
    }
    let finished: ApiCall;
    try {
      finished = await post("passkey", "replace-finish", {
        challenge: live.challenge,
        response: registration,
      });
    } catch {
      setStage(null);
      form.setMessage(replaceUnknownMessage);
      return;
    }
    if (answered(finished)?.replaced === true) {
      setStage(null);
      form.setOpen(false);
      form.setMessage(replacedMessage);
      router.refresh();
      return;
    }
    if (
      finished.status === 200 ||
      (finished.result === null && finished.status !== 429)
    ) {
      // A success this page cannot read, or an answer that is not the identity
      // service's at all (a gateway's error page): the swap may have happened.
      // A 429 never ran, whoever answered it.
      setStage(null);
      form.setMessage(replaceUnknownMessage);
      return;
    }
    if (!stageKept(finished.status)) setStage(null);
    form.setMessage(failureFor(finished));
  }

  async function submit(fields: FormData) {
    form.start();
    try {
      const live = stage && stage.deadline > Date.now() ? stage : null;
      if (live) {
        await create(live);
        return;
      }
      setStage(null);
      // Stage one: the current password and passkey, or within ten minutes of
      // a recovery-code sign-in the password alone (begin says which).
      const password = fields.get("password");
      const proof = await prove({
        kind: "passkey",
        purpose: "replace",
        password: typeof password === "string" ? password : "",
        onPrompt: () => form.setMessage(confirmingMessage),
      });
      if (proof.kind !== "sent") {
        form.setMessage(stopMessage(proof));
        return;
      }
      const next = readStage(proof.reply);
      if (!next) {
        form.setMessage(failureFor(proof.reply));
        return;
      }
      setStage(next);
      await create(next);
    } finally {
      // Focus goes where the next step is: the form again (its password, or
      // Create new passkey while the stage lives), or the row's Replace once
      // the form has closed.
      form.finish();
    }
  }

  const creating = stage !== null;

  return (
    <RowForm
      form={form}
      label="Replace passkey"
      toggleText="Replace"
      submitText={creating ? "Create new passkey" : "Continue"}
      busyText="Replacing…"
      onSubmit={submit}
    >
      {creating ? (
        <p id={noteId} className={noteText}>
          Confirmed. Your device can now create the new passkey.
        </p>
      ) : (
        <>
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
          <p id={noteId} className={noteText}>
            Your device confirms your current passkey, then creates the new one.
            Without the current one, sign in with a recovery code and replace
            within 10 minutes.
          </p>
        </>
      )}
    </RowForm>
  );
}
