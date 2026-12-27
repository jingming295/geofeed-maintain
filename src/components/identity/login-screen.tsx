"use client";

import { AlertCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AuthFrame } from "@/components/identity/auth-frame";
import { AuthPanel, type AuthMode } from "@/components/identity/auth-panel";
import { MfaStep } from "@/components/identity/mfa-step";
import type { LegalUrls } from "@/components/identity/register-note";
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
import { useLogin } from "@/components/identity/use-login";
import { Button } from "@/components/ui/button";

export function LoginScreen({
  initialMode,
  deleted = false,
  legal,
}: {
  initialMode?: AuthMode;
  /** The account page sent the browser here after erasing the account. */
  deleted?: boolean;
  /** Only while the public pages are open: closed, there is nothing to read. */
  legal?: LegalUrls;
}) {
  const router = useRouter();
  const [view, setView] = useState<"signin" | "mfa" | AuthMode>(
    initialMode ?? "signin",
  );
  const login = useLogin({ onVerified: () => show("mfa") });
  // Said once, until the person does the next thing here. The address drops its
  // mark at once, so a reload or a copied link does not say it again.
  const [farewell, setFarewell] = useState(deleted);
  useEffect(() => {
    if (!deleted) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("deleted");
    window.history.replaceState(window.history.state, "", url);
  }, [deleted]);

  function show(next: "signin" | "mfa" | AuthMode) {
    setView(next);
    setFarewell(false);
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (next === "signin" || next === "mfa") url.searchParams.delete("mode");
    else url.searchParams.set("mode", next);
    window.history.replaceState(window.history.state, "", url);
  }

  async function backToPassword() {
    try {
      await fetch("/api/identity/logout", {
        method: "POST",
        cache: "no-store",
      });
    } catch {
      // The form is still usable; a stale pending session is overwritten by the
      // next successful password step.
    }
    show("signin");
  }
  const [capsLock, setCapsLock] = useState(false);

  return (
    <AuthFrame>
      {view === "signin" ? (
        <>
          <h1 className="sr-only">Sign in</h1>
          <form
            onSubmit={(event) => {
              setFarewell(false);
              void login.submit(event);
            }}
          >
            <p className={sentenceText}>
              <SentenceWords>Sign in as</SentenceWords>{" "}
              <SentenceInput
                id="login-email"
                label="Email"
                name="email"
                type="email"
                size={15}
                required
                maxLength={254}
                autoComplete="email"
                placeholder="you@example.net"
                waiting={login.busy}
              />{" "}
              <SentenceGroup>
                <SentenceWords>with</SentenceWords>
                {"\u00a0"}
                <SentencePassword
                  id="login-password"
                  label="Password"
                  name="password"
                  size={9}
                  required
                  autoComplete="current-password"
                  placeholder="password"
                  waiting={login.busy}
                  aria-describedby={capsLock ? "login-caps-lock" : undefined}
                  onKeyDown={(event) =>
                    setCapsLock(event.getModifierState("CapsLock"))
                  }
                  onKeyUp={(event) =>
                    setCapsLock(event.getModifierState("CapsLock"))
                  }
                  onBlur={() => setCapsLock(false)}
                />
                <SentenceSubmit
                  label="Continue"
                  busy={login.busy}
                  busyLabel="Signing in…"
                />
              </SentenceGroup>
            </p>
            {capsLock ? (
              <p
                id="login-caps-lock"
                className="mt-5 flex items-center gap-1.5 text-[12.5px] text-muted-foreground md:justify-center"
              >
                <AlertCircle aria-hidden="true" className="size-3.5" />
                Caps Lock is on.
              </p>
            ) : null}
            {login.message ? (
              <SentenceError>{login.message}</SentenceError>
            ) : farewell ? (
              <p
                role="status"
                className="mt-5 text-[13px] leading-[1.5] text-foreground"
              >
                Your account was deleted.
              </p>
            ) : null}
          </form>
          <div className="mt-6 flex flex-wrap items-center gap-x-7 gap-y-2 md:justify-center">
            <p className="m-0 text-[13px] leading-[1.5] text-muted-foreground">
              Your second factor comes next.
            </p>
            <nav
              aria-label="Account help"
              className="flex flex-wrap items-center gap-x-5 gap-y-2"
            >
              <Button
                variant="bare"
                onClick={() => show("register")}
                className={sentenceLink}
              >
                Create account
              </Button>
              <Button
                variant="bare"
                onClick={() => show("request-reset")}
                className={sentenceLink}
              >
                Forgot password
              </Button>
              <Button
                variant="bare"
                onClick={() => show("resend-verification")}
                className={sentenceLink}
              >
                Resend verification
              </Button>
            </nav>
          </div>
        </>
      ) : view === "mfa" ? (
        <MfaStep
          onComplete={() => {
            router.replace("/app");
            router.refresh();
          }}
          onBack={() => void backToPassword()}
        />
      ) : (
        <AuthPanel mode={view} onBack={() => show("signin")} legal={legal} />
      )}
    </AuthFrame>
  );
}
