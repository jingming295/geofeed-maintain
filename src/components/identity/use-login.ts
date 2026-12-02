"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { tooManyAttemptsMessage } from "@/modules/shared/retry-after";

const errors: Record<number, string> = {
  400: "Check your email and password.",
  401: "Email or password is incorrect.",
  403: "This request was refused. Open this form on the configured site.",
  413: "The submitted data is too large.",
  503: "Sign-in service is unavailable. Please try again later.",
};

/**
 * The password step's words for a refused sign-in, from the status and, for a
 * 429, its `Retry-After`; never from the server's text.
 */
export function loginErrorMessage(
  status: number,
  retryAfter?: string | null,
): string {
  if (status === 429) return tooManyAttemptsMessage(retryAfter);
  return errors[status] ?? "Unable to sign in.";
}

/**
 * The password step. A caller that keeps verification on the same screen passes
 * `onVerified`; otherwise the browser moves on to the standalone MFA page.
 */
export function useLogin(options?: { onVerified?: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/identity/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: String(data.get("email") ?? ""),
          password: String(data.get("password") ?? ""),
        }),
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) {
        // Before the body is read: a proxy's 429 is no JSON.
        setMessage(
          loginErrorMessage(
            response.status,
            response.headers.get("Retry-After"),
          ),
        );
        return;
      }
      const result = await response.json();
      if (result?.data?.purpose === "email_pending") {
        setMessage(result.message ?? "Verify your email first.");
        return;
      }
      if (options?.onVerified) {
        options.onVerified();
        return;
      }
      router.replace("/identity/mfa");
    } catch {
      setMessage(
        "Connection interrupted. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return { busy, message, submit };
}
