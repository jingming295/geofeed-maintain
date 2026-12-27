"use client";

import { useState, useEffect, useRef, type FormEvent } from "react";
import {
  startRegistration,
  startAuthentication,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import Link from "next/link";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { focusRing } from "@/components/identity/sentence";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Name, Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";
import type { MfaBegin } from "@/modules/identity/application/mfa";
import { TooManyAttemptsError } from "@/modules/shared/retry-after";

// The way on, under the screen.
const quietLink = cn(
  "rounded-sm underline-offset-2 hover:text-foreground hover:underline",
  focusRing,
);

/** Why the options did not load. A 429 already says when to try again. */
export function optionsFailedMessage(error: unknown): string {
  if (error instanceof TooManyAttemptsError) return error.message;
  return `Unable to load verification options. ${error instanceof Error ? error.message : "Check your connection."} Reload this page to retry, or sign in again.`;
}

/*
 * The two-step screen at `/identity/mfa`, for a session that has passed the
 * password but not yet the second factor: two-step verification with an
 * enrolled factor, a recovery-code sign-in, and first-time setup of an
 * authenticator or a passkey. Its page is a server gate that sends a full
 * session to `/account`, where Regenerate and Reset now live (epic 9 story
 * 5); the management part this screen once had is gone. A session that turns
 * full here (first-time setup) is told so and offered the way to the Overview.
 */
export function MfaScreen() {
  const router = useRouter();
  const submitting = useRef(false);
  const [actions, setActions] = useState<{
    enrollment: boolean;
    totp: boolean;
    passkey: boolean;
    management: boolean;
    recovery: boolean;
  } | null>(null);
  const [factor, setFactor] = useState<"mfa" | "passkey">("mfa");
  useEffect(() => {
    void post("actions", {})
      .then((result) => setActions(result.data))
      .catch((error) => setMessage(optionsFailedMessage(error)));
  }, []);
  // The form of the factor the account actually has is opened on arrival, so a
  // code can be typed straight away. A passkey is never prompted automatically:
  // browsers require a gesture, and an unexpected modal is worse than a button.
  useEffect(() => {
    if (!actions || actions.management || autoTotp.current) return;
    if (actions.totp) {
      autoTotp.current = true;
      void begin("authenticate").catch(() => undefined);
      return;
    }
    setMessage(
      actions.enrollment
        ? "Set up two-step verification to continue."
        : "Continue with your passkey, or use a recovery code.",
    );
    // `begin` is recreated every render; the ref above already makes this a
    // one-shot for the account's primary factor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actions]);

  const [pending, setPending] = useState<MfaBegin | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // Empty until the options are known: the page must never flash a sentence or a
  // disabled button that describes the wrong state.
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState(false);
  // The setup URI as a QR image, rendered in the browser so the secret never
  // leaves it. Authenticators scan this; the link and the copy button remain.
  const [qr, setQr] = useState<string | null>(null);
  // Set once this page has produced a full session; first-time enrolment shows
  // its recovery codes first and then offers the way in.
  const [entered, setEntered] = useState(false);
  const autoTotp = useRef(false);
  const [recoveryEvidence, setRecoveryEvidence] = useState(false);
  useEffect(() => {
    if (!pending?.uri) return;
    let active = true;
    void QRCode.toDataURL(pending.uri, { margin: 1, width: 220 })
      .then((url) => {
        if (active) setQr(url);
      })
      .catch(() => {
        if (active) setQr(null);
      });
    return () => {
      active = false;
    };
  }, [pending?.uri]);
  useEffect(() => {
    if (!pending?.recoveryEvidenceExpiresAt) return;
    const timer = setTimeout(
      () => {
        setRecoveryEvidence(false);
        setMessage(
          "Recovery verification expired. Start a new challenge and provide a fresh factor.",
        );
      },
      Math.max(0, Date.parse(pending.recoveryEvidenceExpiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pending]);
  async function post(action: string, body: unknown, kind = "mfa") {
    const response = await fetch(`/api/identity/${kind}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    // A proxy's 429 or error page is no JSON; it reads by its status alone.
    const result = await response.json().catch(() => null);
    if (
      !response.ok ||
      result?.code !== 0 ||
      !result.data ||
      typeof result.data !== "object"
    ) {
      if (response.status === 429)
        throw new TooManyAttemptsError(response.headers.get("Retry-After"));
      throw new Error(
        response.status === 503
          ? "Verification service is unavailable. Try later."
          : "Verification failed. Check your session and evidence, or start a new challenge. Used authenticator codes cannot be reused; wait for the next code.",
      );
    }
    const data = result.data;
    const validCodes =
      Array.isArray(data.recoveryCodes) &&
      data.recoveryCodes.length === 10 &&
      new Set(data.recoveryCodes).size === 10 &&
      data.recoveryCodes.every(
        (code: unknown) =>
          typeof code === "string" &&
          /^[0-9a-f]{8}(-[0-9a-f]{8}){3}$/.test(code),
      );
    if (
      (action === "actions" &&
        !["enrollment", "totp", "passkey", "management", "recovery"].every(
          (key) => typeof data[key] === "boolean",
        )) ||
      (["setup", "login", "recovery"].includes(action) &&
        data.purpose !== "full") ||
      (action === "setup" && kind === "passkey" && !validCodes)
    )
      throw new Error(
        "Verification failed: incomplete server response. Start a new challenge or check your session status before retrying.",
      );
    return result;
  }
  /**
   * The whole passkey step in one go: ask for options, raise the browser/OS
   * prompt, and complete it. The click that calls this — or the arrival on a
   * passkey-only page — is the gesture WebAuthn needs; no second "Verify".
   */
  async function passkeySignIn() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setMessage("Waiting for your passkey…");
    try {
      const started = await post(
        "begin",
        { purpose: "authenticate" },
        "passkey",
      );
      const assertion = await startAuthentication({
        optionsJSON: started.data
          .options as PublicKeyCredentialRequestOptionsJSON,
      });
      // `begin` answers with the purpose the challenge actually has — "login"
      // for an enrolled passkey, "setup" for the first registration.
      const result = await post(
        started.data.action,
        { challenge: started.data.challenge, response: assertion },
        "passkey",
      );
      if (result.data?.purpose === "full") {
        router.replace("/app");
        router.refresh();
        return;
      }
      setMessage(result.message);
    } catch (error) {
      // Kept for the browser console only: the error name tells a cancelled
      // prompt (NotAllowedError) from a configuration mismatch (SecurityError).
      console.warn("[mfa] passkey sign-in failed", error);
      if (error instanceof TooManyAttemptsError) {
        setMessage(error.message);
        return;
      }
      const name =
        error instanceof Error && error.name !== "NotAllowedError"
          ? ` (${error.name})`
          : "";
      setMessage(
        `Passkey verification did not complete${name}. Choose Continue with passkey to try again, or use a recovery code.`,
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  async function begin(purpose: string, kind: "mfa" | "passkey" = "mfa") {
    if (submitting.current) return;
    submitting.current = true;
    setFactor(kind);
    setBusy(true);
    setMessage("");
    setPending(null);
    setCodes([]);
    setSaved(false);
    setRecoveryEvidence(false);
    try {
      const result = await post("begin", { purpose }, kind);
      setPending(result.data);
      setRecoveryEvidence(result.data.recoveryEvidence === true);
      setCodes(result.data.recoveryCodes ?? []);
      setMessage(
        kind === "passkey"
          ? "Select Verify to continue with your Passkey. Recovery codes appear after successful first registration."
          : result.data.action === "setup"
            ? "Add this account to your authenticator, save the recovery codes, then enter the current six-digit code."
            : "Enter fresh verification evidence to continue.",
      );
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to start verification.",
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  async function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pending || submitting.current) return;
    submitting.current = true;
    const form = event.currentTarget,
      fields = new FormData(form);
    setBusy(true);
    try {
      const response =
        factor === "passkey" && !recoveryEvidence
          ? pending.action === "setup"
            ? await startRegistration({
                optionsJSON:
                  pending.options as PublicKeyCredentialCreationOptionsJSON,
              })
            : await startAuthentication({
                optionsJSON:
                  pending.options as PublicKeyCredentialRequestOptionsJSON,
              })
          : undefined;
      const result = await post(
        pending.action,
        {
          challenge: pending.challenge,
          ...(response
            ? { response }
            : !recoveryEvidence && pending.action === "recovery"
              ? { recoveryCode: fields.get("evidence") }
              : !recoveryEvidence
                ? { code: fields.get("evidence") }
                : {}),
        },
        factor,
      );
      const available = await post("actions", {}).catch(() => null);
      setActions(available?.data ?? null);
      form.reset();
      setPending(null);
      const recoveryCodes = result.data?.recoveryCodes ?? [];
      setCodes(recoveryCodes);
      setMessage(result.message);
      // A full session is the application's door. First-time enrolment must show
      // its recovery codes before leaving, so that case waits for Continue.
      if (result.data?.purpose === "full") {
        setEntered(true);
        if (recoveryCodes.length === 0) {
          router.replace("/app");
          router.refresh();
        }
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to verify.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-[27px] font-medium leading-[1.3] tracking-[-0.022em] md:text-[38px]">
          Two-step verification
        </h1>
        <Words
          as="p"
          className="text-[13px] leading-[1.5] text-muted-foreground"
        >
          {actions?.management
            ? "Two-step verification is set up."
            : "One more step and you are in."}
        </Words>
      </header>
      {/* Until the options are known, the status line says so, unless there
          is a message: the options failing to load is one, and it says what
          to do next. */}
      {actions === null && !message ? (
        <p
          className="text-[13px] leading-[1.5] text-muted-foreground"
          role="status"
        >
          Checking your verification options…
        </p>
      ) : (
        <p role="status" aria-live="polite">
          <Words>{message}</Words>
        </p>
      )}
      {actions && !actions.management && !pending && !entered && (
        <div className="flex flex-wrap gap-2">
          {actions?.enrollment && !actions?.management && (
            <>
              <Button disabled={busy} onClick={() => begin("authenticate")}>
                Set up an authenticator app
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => begin("authenticate", "passkey")}
              >
                Set up a passkey
              </Button>
            </>
          )}
          {actions?.passkey && !actions?.management && (
            <Button
              variant={actions?.totp ? "outline" : "default"}
              disabled={busy}
              onClick={() => void passkeySignIn()}
            >
              {actions?.totp
                ? "Use your passkey instead"
                : "Continue with passkey"}
            </Button>
          )}
          <Button
            variant="outline"
            disabled={busy || !actions?.recovery || actions.management}
            onClick={() => begin("recovery")}
          >
            Use a recovery code
          </Button>
        </div>
      )}
      {pending?.uri && (
        <div className="space-y-2">
          <Label htmlFor="authenticator-uri">Authenticator setup</Label>
          {qr ? (
            <>
              {/* The picture comes a moment after the words here, and a browser
                  translates its `alt` only where a text comes with it. */}
              <Name id="authenticator-qr">
                QR code with this account&apos;s authenticator setup link
              </Name>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qr}
                alt="QR code with this account's authenticator setup link"
                width={220}
                height={220}
                className="rounded-lg border border-border bg-white p-2"
              />
            </>
          ) : null}
          <a
            className={cn(
              "block break-all rounded-lg border border-border p-2 text-[12.5px] underline",
              focusRing,
            )}
            href={pending.uri}
          >
            Open this setup link in your authenticator
          </a>
          <Textarea id="authenticator-uri" readOnly value={pending.uri} />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void navigator.clipboard?.writeText(pending.uri ?? "");
                setMessage(
                  "Setup link copied. Paste it into your authenticator.",
                );
              }}
            >
              Copy setup link
            </Button>
          </div>
          <p className="text-[12.5px] leading-[1.5]">
            Scan the code with your authenticator, or open the{" "}
            <code>otpauth://</code> link above. This screen is shown only for
            this setup — keep it private.
          </p>
        </div>
      )}
      {codes.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-[13px] font-semibold">
            Save your recovery codes
          </h2>
          <p className="text-[12.5px] leading-[1.5]">
            Each code works once. Store them somewhere safe. They will not be
            shown again. Restarting setup or regenerating codes invalidates the
            previous set.
          </p>
          <pre className="overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-xs">
            {codes.join("\n")}
          </pre>
          {pending?.action === "setup" && (
            <label className="relative flex items-center gap-2">
              <Checkbox
                checked={saved}
                onCheckedChange={(state) => setSaved(state === true)}
              />
              <span>I saved my recovery codes</span>
            </label>
          )}
        </div>
      )}
      {pending && (
        <form onSubmit={complete} className="space-y-4">
          {factor === "mfa" && (
            <>
              <Label htmlFor="evidence">
                <Words>
                  {recoveryEvidence
                    ? "No additional factor needed"
                    : pending.action === "recovery"
                      ? "Recovery code"
                      : "Six-digit authenticator code"}
                </Words>
              </Label>
              <Input
                key={`${pending.action}-${recoveryEvidence}`}
                id="evidence"
                name="evidence"
                autoComplete="one-time-code"
                inputMode={
                  recoveryEvidence || pending.action !== "recovery"
                    ? "numeric"
                    : "text"
                }
                pattern={
                  recoveryEvidence
                    ? undefined
                    : pending.action === "recovery"
                      ? "[0-9a-f]{8}(-[0-9a-f]{8}){3}"
                      : "[0-9]{6}"
                }
                required={!recoveryEvidence}
                disabled={recoveryEvidence}
                waiting={busy}
                autoFocus={!recoveryEvidence && pending.action !== "recovery"}
                onChange={(event) => {
                  // A six-digit authenticator code is complete on its own; asking
                  // for a second click is the step every other product skips.
                  if (
                    !recoveryEvidence &&
                    pending.action !== "recovery" &&
                    /^[0-9]{6}$/.test(event.currentTarget.value)
                  )
                    event.currentTarget.form?.requestSubmit();
                }}
              />
            </>
          )}
          {factor === "passkey" && (
            <p>
              Continue to your browser’s Passkey prompt. Cancellation is safe;
              you can retry.
            </p>
          )}
          <Button type="submit" disabled={busy || (!!pending.uri && !saved)}>
            {busy ? "Verifying…" : "Verify"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setCodes([]);
            }}
          >
            Cancel
          </Button>
        </form>
      )}
      {entered ? (
        <div className="space-y-2">
          <p className="text-[13px] leading-[1.5] text-muted-foreground">
            Two-step verification is complete for this session.
          </p>
          <Button
            onClick={() => {
              router.replace("/app");
              router.refresh();
            }}
          >
            Continue to the application
          </Button>
        </div>
      ) : null}
      {actions ? (
        <nav className="flex gap-4 text-[13px] text-muted-foreground">
          {actions.management ? (
            <Link className={quietLink} href="/app">
              <Words>Back to Overview</Words>
            </Link>
          ) : (
            <Link className={quietLink} href="/identity/status">
              <Words>Session status / sign out</Words>
            </Link>
          )}
        </nav>
      ) : null}
    </section>
  );
}
