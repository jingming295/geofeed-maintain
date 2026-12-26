"use client";

import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { useRouter } from "next/navigation";
import {
  waitingWords,
  type AccountSessionView,
} from "@/components/app/account-view";
import { signOutOutcome } from "@/components/app/session-sign-out";
import { ledgerCard, noteText } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Name, Words } from "@/components/ui/words";
import { call, type ApiCall } from "@/lib/client/api";
import { cn } from "@/lib/utils";

/*
 * Epic 9 story 3: the account page's Sessions card (DESIGN.md "Components ·
 * Account page", draft B). Each row is one live signed-in session from the
 * page's one owner read, newest first: the coarse device its sign-in named,
 * when it signed in (UTC), and either "This browser" or Sign out. While any
 * other session is listed, or any sign-in waits at its two-step step (counted
 * on the foot, never listed), the card's sunken foot offers "Sign out all
 * other sessions".
 *
 * Both are client calls to the identity session routes, which re-check the
 * token inside their own authorized write; the page is then refreshed, so the
 * list is always the server's. This browser is never signed out here: the
 * sidebar's sign-out does that. Only the server's answer decides what the
 * status line says.
 */

// The copy lives with the pure outcome helper; re-exported where it always was.
export {
  noOthersMessage,
  othersSignedOutMessage,
  sessionEndedMessage,
  sessionSignedOutMessage,
  signOutFailedMessage,
  signOutUnknownMessage,
} from "@/components/app/session-sign-out";

/** What is being signed out: one session's id, or every other one. */
type Target = string | typeof everyOther;
const everyOther = Symbol("every other session");

// device | since | action; on a narrow card the time goes under the device.
const row =
  "grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2.5 @lg:grid-cols-[13rem_minmax(0,1fr)_auto]";

function post(path: string, body: unknown): Promise<ApiCall> {
  return call(`/api/identity/sessions/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function SessionActions({
  sessions,
  waiting,
}: {
  sessions: AccountSessionView[];
  /** Sign-ins waiting at their two-step step: counted, never listed. */
  waiting: number;
}) {
  const router = useRouter();
  const nameId = useId();
  const [busy, setBusy] = useState<Target | null>(null);
  const [message, setMessage] = useState("");
  const working = useRef(false);
  const card = useRef<HTMLDivElement>(null);
  const refocus = useRef<HTMLElement | null>(null);
  // Anything else to end: another full session, or a sign-in waiting at its
  // two-step step (Sign out all other sessions ends those too).
  const others = sessions.some((session) => !session.current) || waiting > 0;

  // The buttons stand down while the server answers, which drops keyboard
  // focus. When they stand up again, focus goes back to the button after a
  // failure, or to the card after a success (that row is about to go).
  useEffect(() => {
    if (busy !== null || !refocus.current) return;
    const target = refocus.current;
    refocus.current = null;
    (target.isConnected ? target : card.current)?.focus();
  }, [busy]);

  async function signOut(target: Target, event: MouseEvent<HTMLElement>) {
    if (working.current) return;
    working.current = true;
    const button = event.currentTarget;
    setBusy(target);
    setMessage("");
    let reply: ApiCall | null;
    try {
      reply =
        target === everyOther
          ? await post("revoke-others", {})
          : await post("revoke", { sessionId: target });
    } catch {
      reply = null;
    }
    const outcome = signOutOutcome(
      target === everyOther ? "others" : "one",
      reply,
    );
    setMessage(outcome.message);
    refocus.current = outcome.settled ? card.current : button;
    if (outcome.refresh) router.refresh();
    working.current = false;
    setBusy(null);
  }

  return (
    <>
      <div
        ref={card}
        tabIndex={-1}
        className={cn(ledgerCard, "@container mt-3 overflow-hidden outline-none")}
      >
        <Name id={nameId}>Signed-in sessions</Name>
        <ul
          aria-labelledby={nameId}
          aria-busy={busy !== null}
          className="divide-y divide-border/60"
        >
          {sessions.map((session) => (
            <li key={session.id} className={row}>
              <span className="col-start-1 row-start-1 min-w-0 text-[13px] [overflow-wrap:anywhere]">
                {session.device}
              </span>
              <Words
                className={cn(
                  noteText,
                  "col-start-1 row-start-2 font-mono tabular-nums @lg:col-start-2 @lg:row-start-1",
                )}
              >
                since <time dateTime={session.sinceIso}>{session.since}</time>
              </Words>
              <span className="col-start-2 row-span-2 row-start-1 justify-self-end @lg:col-start-3 @lg:row-span-1">
                {session.current ? (
                  <span className={noteText}>This browser</span>
                ) : (
                  <>
                    <Name id={`${nameId}-${session.id}`}>
                      {`Sign out ${session.device}, since ${session.since}`}
                    </Name>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-labelledby={`${nameId}-${session.id}`}
                      disabled={busy !== null}
                      onClick={(event) => void signOut(session.id, event)}
                    >
                      {busy === session.id ? <Spinner /> : null}
                      {busy === session.id ? "Signing out…" : "Sign out"}
                    </Button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
        {others ? (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border/60 bg-muted px-4 py-2.5">
            <div className="min-w-0">
              {waiting > 0 ? (
                <Words as="p" className={noteText}>
                  <span className="font-mono tabular-nums">{waiting}</span>{" "}
                  {waitingWords(waiting)}
                </Words>
              ) : null}
              <p className={noteText}>This browser stays signed in.</p>
            </div>
            {/* Right-aligned like every action in these cards, also when a
                narrow card wraps it under the note. */}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={busy !== null}
              onClick={(event) => void signOut(everyOther, event)}
            >
              {busy === everyOther ? <Spinner /> : null}
              {busy === everyOther
                ? "Signing out…"
                : "Sign out all other sessions"}
            </Button>
          </div>
        ) : null}
      </div>
      {/* Stays in the accessibility tree while empty, so its first message is
          announced; a refresh keeps it, because this component stays mounted. */}
      <p
        role="status"
        aria-live="polite"
        className={cn(noteText, "mt-2 empty:sr-only")}
      >
        <Words>{message}</Words>
      </p>
    </>
  );
}
