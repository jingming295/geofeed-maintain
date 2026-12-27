"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import {
  focusRing,
  SentenceError,
  SentenceGroup,
  SentenceInput,
  SentenceSubmit,
  SentenceWords,
  sentenceLink,
  sentenceText,
} from "@/components/identity/sentence";
import { useLoginMfa } from "@/components/identity/use-login-mfa";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Name, Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

function Message({ children }: { children: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-[12px] leading-relaxed text-destructive"
    >
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
      <Words>{children}</Words>
    </div>
  );
}

// The quiet Copy beside a list of recovery codes.
const copyCodes = cn(
  "rounded-sm text-[11px] text-primary hover:underline",
  focusRing,
);

/*
 * The way the sentence offers first: the one an account most likely uses
 * (a passkey, then an authenticator, then a recovery code), or setting one up
 * when the account has none yet. The others are the links under it.
 */
type Primary = "setup" | "passkey" | "totp" | "recovery";

const primaryWords: Record<
  Primary,
  { lead: string; value: string; note: string }
> = {
  setup: {
    lead: "Finish signing in by setting up",
    value: "a passkey",
    note: "Your device asks next.",
  },
  passkey: {
    lead: "Confirm it’s you with",
    value: "passkey",
    note: "Your device asks next.",
  },
  totp: {
    lead: "Confirm it’s you with",
    value: "authenticator code",
    note: "The six-digit code comes next.",
  },
  recovery: {
    lead: "Confirm it’s you with",
    value: "recovery code",
    note: "One of your saved codes comes next.",
  },
};

/**
 * Two-step verification inside the sign-in panel, in the sign-in screen's own
 * language (DESIGN.md "账号页框架"): the next sentence after "Sign in as ___
 * with ___ →", with the way already filled in and one arrow to go on. Other
 * ways are quiet links under it, exactly where the password step keeps its.
 */
export function MfaStep({
  onComplete,
  onBack,
}: {
  onComplete: () => void;
  onBack: () => void;
}) {
  const mfa = useLoginMfa({ onComplete });
  const waysId = useId();
  const [copied, setCopied] = useState<"link" | "codes" | null>(null);
  const actions = mfa.actions;
  const primary: Primary | null = !actions
    ? null
    : actions.enrollment
      ? "setup"
      : actions.passkey
        ? "passkey"
        : actions.totp
          ? "totp"
          : actions.recovery
            ? "recovery"
            : null;

  const go = (way: Primary) => {
    if (way === "totp") void mfa.beginTotp();
    else if (way === "recovery") void mfa.beginRecovery();
    else void mfa.passkey();
  };

  // Arriving here already means "go on": the first way starts by itself —
  // the passkey prompt opens, an authenticator goes straight to its blank —
  // once, so coming back to the sentence never starts it again. Setting up a
  // new passkey waits for the arrow: creating a credential is the user's call.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (mfa.phase !== "choose" || autoStarted.current) return;
    if (primary !== "totp" && primary !== "passkey") return;
    autoStarted.current = true;
    if (primary === "totp") void mfa.beginTotp();
    else void mfa.passkey({ quiet: true });
  }, [mfa, primary]);

  const subtitle =
    mfa.phase === "loading"
      ? "Checking your verification options…"
      : mfa.phase === "codes"
        ? "Store these somewhere safe. Each code works once."
        : mfa.phase === "choose"
          ? mfa.actions?.enrollment
            ? "Set up a second factor to finish signing in."
            : "Confirm with your second factor."
          : mfa.pending?.action === "recovery"
            ? "Enter one of your recovery codes."
            : mfa.pending?.action === "setup"
              ? "Scan the code, save your recovery codes, then enter the six-digit code."
              : "Enter the six-digit code from your authenticator.";

  function copy(value: string, kind: "link" | "codes") {
    void navigator.clipboard?.writeText(value);
    setCopied(kind);
  }

  return (
    <div>
      {/* While a code is asked for, the form's sentence is the page's title. */}
      <h1
        className={
          mfa.phase !== "codes"
            ? "sr-only"
            : "m-0 text-[27px] font-medium leading-[1.3] tracking-[-0.022em] md:text-[38px] 2xl:text-[46px]"
        }
      >
        Two-step verification
      </h1>
      {mfa.phase !== "codes" ? null : (
        <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
          {subtitle}
        </p>
      )}

      {mfa.phase === "loading" || mfa.phase === "choose" ? (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (primary) go(primary);
            }}
          >
            <p className={sentenceText}>
              <SentenceWords>
                {primary ? primaryWords[primary].lead : "Confirm it’s you with"}
              </SentenceWords>{" "}
              <SentenceGroup>
                {primary ? (
                  // The way is already filled in, like a blank with an answer.
                  <Words className="border-b-2 border-input px-0.5">
                    {primaryWords[primary].value}
                  </Words>
                ) : null}
                {mfa.phase === "loading" || primary ? (
                  <SentenceSubmit
                    label="Continue"
                    busy={mfa.phase === "loading" || mfa.busy}
                    busyLabel={
                      mfa.phase === "loading"
                        ? "Checking your verification options…"
                        : "Verifying…"
                    }
                  />
                ) : null}
              </SentenceGroup>
            </p>
            {mfa.message ? <SentenceError>{mfa.message}</SentenceError> : null}
          </form>
          <div className="mt-6 flex flex-wrap items-center gap-x-7 gap-y-2 md:justify-center">
            <Words
              as="p"
              className="m-0 text-[13px] leading-[1.5] text-muted-foreground"
            >
              {mfa.phase === "loading"
                ? "Checking your verification options…"
                : primary
                  ? primaryWords[primary].note
                  : actions
                    ? "No verification methods are available for this account."
                    : "Verification options did not load."}
            </Words>
            <nav
              aria-labelledby={waysId}
              className="flex flex-wrap items-center gap-x-5 gap-y-2"
            >
              <Name id={waysId}>Other ways to verify</Name>
              {actions?.enrollment ? (
                <Button
                  variant="bare"
                  onClick={() => go("totp")}
                  disabled={mfa.busy}
                  className={cn(sentenceLink, "disabled:opacity-50")}
                >
                  Set up an authenticator app instead
                </Button>
              ) : null}
              {actions &&
              !actions.enrollment &&
              actions.totp &&
              primary !== "totp" ? (
                <Button
                  variant="bare"
                  onClick={() => go("totp")}
                  disabled={mfa.busy}
                  className={cn(sentenceLink, "disabled:opacity-50")}
                >
                  Use an authenticator code
                </Button>
              ) : null}
              {actions &&
              !actions.enrollment &&
              actions.recovery &&
              primary !== "recovery" ? (
                <Button
                  variant="bare"
                  onClick={() => go("recovery")}
                  disabled={mfa.busy}
                  className={cn(sentenceLink, "disabled:opacity-50")}
                >
                  Use a recovery code
                </Button>
              ) : null}
              <Button variant="bare" onClick={onBack} className={sentenceLink}>
                Back to sign in
              </Button>
            </nav>
          </div>
        </>
      ) : null}

      {mfa.phase === "code" && mfa.pending ? (
        <form onSubmit={mfa.submitCode}>
          {mfa.pending.uri ? (
            <div className="mx-auto mb-8 max-w-[420px] rounded-[12px] bg-card p-4 shadow-[0_0_0_1px_var(--border),0_1px_2px_rgba(0,0,0,0.04)]">
              <div className="flex gap-4 text-left">
                {mfa.qr ? (
                  <>
                    {/* The picture comes a moment after the words here, and a
                        browser translates its `alt` only where a text comes
                        with it. */}
                    <Name id="authenticator-qr">
                      Authenticator setup QR code
                    </Name>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={mfa.qr}
                      alt="Authenticator setup QR code"
                      width={120}
                      height={120}
                      className="size-[120px] shrink-0 rounded-[8px] border border-border bg-card p-1"
                    />
                  </>
                ) : (
                  <div className="size-[120px] shrink-0 animate-pulse rounded-[8px] bg-hover-wash" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-medium">
                    Scan with your authenticator
                  </p>
                  <Button
                    variant="bare"
                    onClick={() => copy(mfa.pending?.uri ?? "", "link")}
                    className={cn(
                      "mt-2 rounded-[6px] border border-border bg-muted px-2 py-1 text-[11px] text-primary hover:bg-card",
                      focusRing,
                    )}
                  >
                    {copied === "link" ? "Copied" : "Copy setup link"}
                  </Button>
                </div>
              </div>

              {mfa.codes.length > 0 ? (
                <div className="mt-4 border-t border-border pt-3 text-left">
                  <div className="flex items-center justify-between">
                    <p className="text-[11.5px] font-medium">Recovery codes</p>
                    <Button
                      variant="bare"
                      onClick={() => copy(mfa.codes.join("\n"), "codes")}
                      className={copyCodes}
                    >
                      {copied === "codes" ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <pre className="mt-1.5 max-h-44 overflow-auto rounded-[7px] border border-border bg-muted p-2 text-[10px] leading-[1.6] text-foreground">
                    {mfa.codes.join("\n")}
                  </pre>
                  <label className="relative mt-2 flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Checkbox
                      checked={mfa.saved}
                      onCheckedChange={(state) => mfa.setSaved(state === true)}
                    />
                    <span>I saved these codes</span>
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}

          <p className={sentenceText}>
            <SentenceWords>
              {mfa.pending.action === "recovery"
                ? "Confirm with recovery code"
                : "Confirm with code"}
            </SentenceWords>{" "}
            <SentenceInput
              id="login-mfa-code"
              label={
                mfa.pending.action === "recovery" ? "Recovery code" : "Code"
              }
              name="code"
              size={mfa.pending.action === "recovery" ? 19 : 6}
              inputMode={mfa.pending.action === "recovery" ? "text" : "numeric"}
              pattern={
                mfa.pending.action === "recovery"
                  ? "[0-9a-f]{8}(-[0-9a-f]{8}){3}"
                  : "[0-9]{6}"
              }
              required
              autoFocus
              autoComplete={
                mfa.pending.action === "recovery" ? "off" : "one-time-code"
              }
              maxLength={mfa.pending.action === "recovery" ? 35 : 6}
              placeholder={
                mfa.pending.action === "recovery"
                  ? "xxxxxxxx-xxxxxxxx…"
                  : "000000"
              }
              className="font-mono tracking-normal"
              waiting={mfa.busy}
              onChange={(event) => {
                if (
                  mfa.pending?.action !== "recovery" &&
                  /^[0-9]{6}$/.test(event.currentTarget.value)
                )
                  event.currentTarget.form?.requestSubmit();
              }}
            />
            <SentenceSubmit
              label="Verify"
              busy={mfa.busy}
              busyLabel="Verifying…"
            />
          </p>

          {mfa.message ? <SentenceError>{mfa.message}</SentenceError> : null}

          <div className="mt-6 flex flex-wrap items-center gap-x-7 gap-y-2 md:justify-center">
            <p className="m-0 text-[13px] leading-[1.5] text-muted-foreground">
              {subtitle}
            </p>
            <Button
              variant="bare"
              onClick={mfa.cancel}
              disabled={mfa.busy}
              className={cn(sentenceLink, "disabled:opacity-50")}
            >
              Back
            </Button>
          </div>
        </form>
      ) : null}

      {mfa.phase === "codes" ? (
        <div className="mx-auto mt-7 max-w-[420px]">
          <div className="rounded-[12px] bg-card p-4 shadow-[0_0_0_1px_var(--border),0_1px_2px_rgba(0,0,0,0.04)]">
            <div className="flex items-center justify-between text-left">
              <p className="text-[11.5px] font-medium">Recovery codes</p>
              <Button
                variant="bare"
                onClick={() => copy(mfa.codes.join("\n"), "codes")}
                className={copyCodes}
              >
                {copied === "codes" ? "Copied" : "Copy"}
              </Button>
            </div>
            <pre className="mt-2 max-h-44 text-left overflow-auto rounded-[7px] border border-border bg-muted p-2.5 text-[10.5px] leading-[1.7] text-foreground">
              {mfa.codes.join("\n")}
            </pre>
            <label className="relative mt-3 flex items-center gap-2 text-left text-[11px] text-muted-foreground">
              <Checkbox
                checked={mfa.saved}
                onCheckedChange={(state) => mfa.setSaved(state === true)}
              />
              <span>I saved these codes</span>
            </label>
          </div>

          <Button
            variant="bare"
            onClick={mfa.finishToApp}
            disabled={!mfa.saved}
            className={cn(
              "mt-4 flex h-9 w-full items-center justify-center rounded-lg bg-primary text-[13px] font-medium text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-60",
              focusRing,
            )}
          >
            Continue
          </Button>
        </div>
      ) : null}

      {mfa.phase === "codes" ? (
        <Button
          variant="bare"
          onClick={onBack}
          className={cn(sentenceLink, "mt-6")}
        >
          Back to sign in
        </Button>
      ) : null}

      {mfa.message && mfa.phase === "codes" ? (
        <Message>{mfa.message}</Message>
      ) : null}
    </div>
  );
}
