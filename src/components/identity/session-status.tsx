"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { ledgerFocus } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";
import { Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

const plainLink = cn("rounded-sm underline", ledgerFocus);

export function SessionStatus() {
  const [message, setMessage] = useState("Checking your session…");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    fetch("/api/identity/session", { cache: "no-store" })
      .then(async (response) => {
        const result = await response.json();
        if (!active) return;
        setMessage(
          !response.ok
            ? "No current session. Sign in to continue."
            : result.data.purpose === "email_pending"
              ? "Your email needs verification. Follow the email link, then sign in again."
              : result.data.purpose === "full"
                ? "Your password and second factor are verified."
                : "Your password is verified. Complete two-step verification to continue.",
        );
      })
      .catch(() => {
        if (active)
          setMessage("Unable to check your session. Please try again.");
      });
    return () => {
      active = false;
    };
  }, []);
  async function logout() {
    setBusy(true);
    try {
      const response = await fetch("/api/identity/logout", {
        method: "POST",
        cache: "no-store",
      });
      setMessage(
        response.ok
          ? "You have signed out."
          : "Unable to sign out. Please try again.",
      );
    } catch {
      setMessage("Connection interrupted. Please try signing out again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-6">
      <h1 className="text-[27px] font-medium leading-[1.3] tracking-[-0.022em] md:text-[38px]">
        Account verification
      </h1>
      <p
        role="status"
        className="text-[13px] leading-[1.5] text-muted-foreground"
      >
        <Words>{message}</Words>
      </p>
      <Button disabled={busy} onClick={logout}>
        {busy ? "Signing out…" : "Sign out"}
      </Button>
      <nav className="flex gap-4 text-[12.5px]">
        <Link className={plainLink} href="/identity/mfa">
          Two-step verification
        </Link>
        <Link className={plainLink} href="/identity/login">
          Sign in
        </Link>
      </nav>
    </section>
  );
}
