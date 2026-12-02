"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import QRCode from "qrcode";
import type { MfaBegin } from "@/modules/identity/application/mfa";
import { TooManyAttemptsError } from "@/modules/shared/retry-after";

type MfaActions = {
  enrollment: boolean;
  totp: boolean;
  passkey: boolean;
  management: boolean;
  recovery: boolean;
};

type Phase = "loading" | "choose" | "code" | "codes";

const recoveryPattern = /^[0-9a-f]{8}(-[0-9a-f]{8}){3}$/;

function isActions(value: unknown): value is MfaActions {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return ["enrollment", "totp", "passkey", "management", "recovery"].every(
    (key) => typeof data[key] === "boolean",
  );
}

/** Why the options did not load. A 429 already says when to try again. */
export function optionsFailedMessage(error: unknown): string {
  if (error instanceof TooManyAttemptsError) return error.message;
  return error instanceof Error
    ? `${error.message} Reload to try again.`
    : "Unable to load verification options. Reload to try again.";
}

/**
 * The second half of signing in, kept on the sign-in screen: passkey, TOTP,
 * recovery code and first-time enrolment all render inside the same panel.
 */
export function useLoginMfa({ onComplete }: { onComplete: () => void }) {
  const [actions, setActions] = useState<MfaActions | null>(null);
  const [pending, setPending] = useState<MfaBegin | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const completeRef = useRef(onComplete);
  const submitting = useRef(false);
  // The last `run` was refused 429: its words stay, even on the quiet path.
  const limited = useRef(false);

  useEffect(() => {
    completeRef.current = onComplete;
  }, [onComplete]);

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

  async function post(path: string, body: unknown) {
    const response = await fetch(`/api/identity/${path}`, {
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
          ? "Verification service is unavailable. Try again later."
          : "Verification failed. Start a new challenge and try again.",
      );
    }
    return result as { message?: string; data: Record<string, unknown> };
  }

  function finish(result: { message?: string; data: Record<string, unknown> }) {
    if (result.data.purpose !== "full")
      throw new Error("Verification did not complete. Start again.");
    const issuedCodes = Array.isArray(result.data.recoveryCodes)
      ? (result.data.recoveryCodes as string[])
      : [];
    if (issuedCodes.length > 0) {
      setCodes(issuedCodes);
      setSaved(false);
      setPending(null);
      setPhase("codes");
      return;
    }
    completeRef.current();
  }

  async function run<T>(work: () => Promise<T>): Promise<boolean> {
    if (submitting.current) return false;
    submitting.current = true;
    setBusy(true);
    setMessage("");
    limited.current = false;
    try {
      await work();
      return true;
    } catch (error) {
      if (error instanceof TooManyAttemptsError) {
        limited.current = true;
        setMessage(error.message);
        return false;
      }
      const name =
        error instanceof Error && error.name !== "NotAllowedError"
          ? ` (${error.name})`
          : "";
      setMessage(
        error instanceof Error && error.message
          ? `${error.message}${name}`
          : `Verification did not complete${name}. Try again.`,
      );
      return false;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function beginTotp() {
    const ok = await run(async () => {
      const result = await post("mfa/begin", { purpose: "authenticate" });
      const data = result.data as unknown as MfaBegin;
      if (!data.challenge || !data.action)
        throw new Error("The server returned an incomplete challenge.");
      if (data.action === "setup" && !Array.isArray(data.recoveryCodes))
        throw new Error("The server returned incomplete recovery codes.");
      setPending(data);
      setCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setSaved(false);
      setPhase("code");
    });
    if (!ok) setPhase("choose");
  }

  async function beginRecovery() {
    await run(async () => {
      const result = await post("mfa/begin", { purpose: "recovery" });
      const data = result.data as unknown as MfaBegin;
      if (!data.challenge || data.action !== "recovery")
        throw new Error("The server returned an incomplete challenge.");
      setPending(data);
      setCodes([]);
      setSaved(false);
      setPhase("code");
    });
  }

  // `quiet` is for the prompt the page opens by itself on arrival: if the
  // browser refuses it (some only open one from a click) or it is dismissed,
  // nothing is reported, and the arrow is still there to ask again.
  async function passkey(options: { quiet?: boolean } = {}) {
    // Another run is submitting: this one never runs, and the message is that
    // run's to set.
    if (submitting.current) return;
    const ok = await run(async () => {
      const started = await post("passkey/begin", {
        purpose: "authenticate",
      });
      const action = started.data.action;
      if (action !== "login" && action !== "setup")
        throw new Error("The server returned an incomplete challenge.");
      const response =
        action === "setup"
          ? await startRegistration({
              optionsJSON: started.data
                .options as PublicKeyCredentialCreationOptionsJSON,
            })
          : await startAuthentication({
              optionsJSON: started.data
                .options as PublicKeyCredentialRequestOptionsJSON,
            });
      const result = await post(`passkey/${action}`, {
        challenge: started.data.challenge,
        response,
      });
      finish(result);
    });
    if (!ok && options.quiet && !limited.current) setMessage("");
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pending || busy) return;
    const fields = new FormData(event.currentTarget);
    const code = String(fields.get("code") ?? "").trim();
    if (pending.action === "recovery") {
      if (!recoveryPattern.test(code)) {
        setMessage("Enter one of your recovery codes.");
        return;
      }
    } else if (!/^[0-9]{6}$/.test(code)) {
      setMessage("Enter the six-digit code from your authenticator.");
      return;
    }
    if (pending.uri && !saved) {
      setMessage("Save your recovery codes before continuing.");
      return;
    }
    await run(async () => {
      const result = await post(`mfa/${pending.action}`, {
        challenge: pending.challenge,
        ...(pending.action === "recovery" ? { recoveryCode: code } : { code }),
      });
      finish(result);
    });
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const result = await post("mfa/actions", {});
        if (!active) return;
        if (!isActions(result.data))
          throw new Error("The server returned incomplete options.");
        setActions(result.data);
        if (result.data.management) {
          completeRef.current();
          return;
        }
        setPhase("choose");
      } catch (error) {
        if (!active) return;
        setPhase("choose");
        setMessage(optionsFailedMessage(error));
      }
    })();
    return () => {
      active = false;
    };
    // Runs once on arrival, after the password has already been verified.
  }, []);

  function cancel() {
    setPending(null);
    setCodes([]);
    setSaved(false);
    setMessage("");
    setPhase("choose");
  }

  return {
    actions,
    pending,
    phase,
    codes,
    saved,
    setSaved,
    busy,
    message,
    qr,
    beginTotp,
    beginRecovery,
    passkey,
    submitCode,
    cancel,
    finishToApp: () => completeRef.current(),
  };
}
