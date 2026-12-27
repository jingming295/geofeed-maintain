"use client";

import { useState, type FormEvent } from "react";
import {
  RegisterNote,
  type LegalUrls,
} from "@/components/identity/register-note";
import {
  SentenceError,
  SentenceGroup,
  SentenceInput,
  SentencePassword,
  SentenceSubmit,
  SentenceWords,
  sentenceLink,
  sentenceText,
} from "@/components/identity/sentence";
import { Button } from "@/components/ui/button";
import { Words } from "@/components/ui/words";
import { tooManyAttemptsMessage } from "@/modules/shared/retry-after";

export type AuthMode =
  | "register"
  | "request-reset"
  | "resend-verification"
  | "reset-password"
  | "verify-email";

const meta: Record<
  AuthMode,
  {
    title: string;
    /** The sentence's words: before the first blank, between the two. */
    lead: string;
    join?: string;
    note: string;
    submit: string;
    email: boolean;
    password: boolean;
    token: boolean;
    sent: string;
  }
> = {
  register: {
    title: "Create account",
    lead: "Create an account for",
    join: "with",
    note: "Verify your email before signing in. Use 12–128 characters for the password.",
    submit: "Create account",
    email: true,
    password: true,
    token: false,
    sent: "Check your email to verify this account.",
  },
  "request-reset": {
    title: "Reset password",
    lead: "Send a reset link to",
    note: "The link lets you choose a new password.",
    submit: "Send reset link",
    email: true,
    password: false,
    token: false,
    sent: "If that account exists, a reset link is on its way.",
  },
  "resend-verification": {
    title: "Resend verification",
    lead: "Send a new verification link to",
    note: "Use the newest link: it replaces any you already have.",
    submit: "Resend email",
    email: true,
    password: false,
    token: false,
    sent: "If that account needs verification, a link is on its way.",
  },
  "reset-password": {
    title: "Choose a new password",
    lead: "Change my password to",
    note: "Use 12–128 characters.",
    submit: "Change password",
    email: false,
    password: true,
    token: true,
    sent: "Password changed. Sign in with it.",
  },
  "verify-email": {
    title: "Verify your email",
    lead: "Verify this email address",
    note: "Confirm this address to finish setting up your account.",
    submit: "Verify email",
    email: false,
    password: false,
    token: true,
    sent: "Email verified. Sign in to continue.",
  },
};

export function AuthPanel({
  mode,
  onBack,
  legal,
}: {
  mode: AuthMode;
  onBack: () => void;
  legal?: LegalUrls;
}) {
  const config = meta[mode];
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [done, setDone] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const body: Record<string, string> = {};
    if (config.token) {
      const hash = window.location.hash;
      body.token = hash
        ? (new URLSearchParams(hash.slice(1)).get("token") ?? "")
        : "";
      if (hash)
        window.history.replaceState(
          window.history.state,
          "",
          window.location.pathname + window.location.search,
        );
      if (!body.token) {
        setMessage("Open the link from your email to continue.");
        return;
      }
    }
    if (config.email) body.email = String(fields.get("email") ?? "");
    if (config.password) {
      const password = String(fields.get("password") ?? "");
      if ([...password].length < 12 || [...password].length > 128) {
        setMessage("Use 12–128 characters for your password.");
        return;
      }
      body.password = password;
    }
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/identity/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) {
        const errors: Record<number, string> = {
          400: config.token
            ? "This link is invalid, expired or already used. Request a new email."
            : "Check the details and try again.",
          401: "This request could not be completed.",
          403: "This request was refused. Open this form on the configured site.",
          413: "The submitted data is too large.",
          503: "The service is unavailable. Please try again later.",
        };
        // Read before the body: a proxy's 429 is no JSON, and its wait comes
        // from `Retry-After` (15 minutes without one).
        setMessage(
          response.status === 429
            ? tooManyAttemptsMessage(response.headers.get("Retry-After"))
            : (errors[response.status] ?? "Unable to complete the request."),
        );
        return;
      }
      const result = await response.json();
      setDone(result.message || config.sent);
    } catch {
      setMessage(
        "Connection interrupted. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h1 className="sr-only">{config.title}</h1>
      {done ? (
        <p role="status" className={sentenceText}>
          <Words>{done}</Words>
        </p>
      ) : (
        <form onSubmit={submit}>
          <p className={sentenceText}>
            <SentenceWords>{config.lead}</SentenceWords>{" "}
            {config.email ? (
              <SentenceInput
                id="auth-email"
                label="Email"
                name="email"
                type="email"
                size={15}
                required
                maxLength={254}
                autoComplete="email"
                placeholder="you@example.net"
                waiting={busy}
              />
            ) : null}{" "}
            <SentenceGroup>
              {config.join ? (
                <>
                  <SentenceWords>{config.join}</SentenceWords>
                  {"\u00a0"}
                </>
              ) : null}
              {config.password ? (
                <SentencePassword
                  id="auth-password"
                  label={mode === "register" ? "Password" : "New password"}
                  name="password"
                  size={9}
                  required
                  minLength={12}
                  maxLength={128}
                  autoComplete="new-password"
                  placeholder="password"
                  waiting={busy}
                />
              ) : null}
              <SentenceSubmit
                label={config.submit}
                busy={busy}
                busyLabel="Please wait…"
              />
            </SentenceGroup>
          </p>
          {message ? <SentenceError>{message}</SentenceError> : null}
        </form>
      )}
      <div className="mt-6 flex flex-wrap items-center gap-x-7 gap-y-2 md:justify-center">
        {done ? null : (
          <Words
            as="p"
            className="m-0 text-[13px] leading-[1.5] text-muted-foreground"
          >
            {config.note}
          </Words>
        )}
        <Button variant="bare" onClick={onBack} className={sentenceLink}>
          Back to sign in
        </Button>
      </div>
      {mode === "register" && legal ? <RegisterNote {...legal} /> : null}
    </div>
  );
}
