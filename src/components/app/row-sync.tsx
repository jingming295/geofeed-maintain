"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Words } from "@/components/ui/words";
import { call, type ApiResult } from "@/lib/client/api";
import { recordAction } from "@/lib/client/record-actions";
import {
  accountLimited,
  candidateGoneMessage,
  genericMessage,
  originBlockedMessage,
  signInMessage,
  stepUpMessage,
  syncRateLimitedMessage,
} from "@/modules/catalog/messages";
import { cn } from "@/lib/utils";

/*
 * The per-ASN sync entry (story 8.7; EXPERIENCE · Component Patterns ·
 * Per-ASN sync, DESIGN.md "Components · Row action"). One icon button under
 * the row's name column; the entries are row-level and independent — only
 * this row's button stands down while this row syncs — except while any
 * record action is in flight in this tab, when every row stands down: a
 * sync between a publish's enqueue and commit that finds a located prefix
 * gone or back turns the publish `stale`, and a publish or restore landing
 * mid-sync would answer a record the sync just changed. The sync (and its
 * confirm/cancel) therefore claims the shared record-action slot for its
 * whole flight, the same slot the card's Publish and Restore claim. The
 * status line is the polite announcement: the start ("Syncing AS####…"),
 * the counted result, and the zero-active candidate's arrival, expiry flip
 * and outcome. Sync never publishes anything.
 */

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

type SyncCandidate = {
  id: string;
  affected: number;
  recordRevision: number;
  inputDigest: string;
  expiresAt: string;
};

type SyncCounts = {
  added: number;
  refreshed: number;
  deactivated: number;
  unchanged: number;
};

const expiredMessage = "Candidates expired — sync again to refresh";

const utcTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
});

/** Numbers first, one sentence (EXPERIENCE Voice). */
function countsMessage(asNumber: number, counts?: SyncCounts): string {
  if (!counts) return `Synced AS${asNumber}.`;
  const parts: string[] = [];
  if (counts.added > 0) parts.push(`${counts.added} added`);
  if (counts.refreshed > 0) parts.push(`${counts.refreshed} refreshed`);
  if (counts.deactivated > 0) parts.push(`${counts.deactivated} deactivated`);
  return parts.length > 0
    ? `Synced AS${asNumber} — ${parts.join(", ")}.`
    : `Synced AS${asNumber} — no prefix changes.`;
}

// The server's own copy is authoritative when it carries one (every failure
// body is sanitized and complete); only auth-shaped failures need a local
// mapping to say what the operator should do next.
export function syncErrorMessage(
  status: number,
  result: ApiResult | null,
  retryAfter?: string | null,
): string {
  const code = typeof result?.code === "string" ? result.code : undefined;
  if (status === 401 || status === 403) {
    if (code === "origin_not_allowed") return originBlockedMessage;
    if (code === "forbidden") return stepUpMessage;
    return signInMessage;
  }
  // The page's own copy, not the server's: the wait comes from `Retry-After`
  // and the words from the code, so a 429 from a proxy in front of the app (no
  // body, no usable header) reads as busy, in 15 minutes.
  if (status === 429)
    return syncRateLimitedMessage(retryAfter, accountLimited(code));
  if (typeof result?.message === "string" && result.message.trim())
    return result.message;
  return genericMessage;
}

// DESIGN.md "Components · Button" — small sizes of the same two visuals the
// action area uses.
const confirmButton =
  "inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-colors duration-[120ms] hover:bg-primary-hover active:bg-primary-pressed disabled:cursor-default";
const cancelButton =
  "inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-[12px] font-medium text-foreground transition-colors duration-[120ms] hover:bg-hover-wash disabled:cursor-default disabled:opacity-60";

type Busy = "idle" | "syncing" | "confirming" | "cancelling";

export function RowSync({
  asnId,
  asNumber,
  blocked = false,
  hasCandidate = false,
}: {
  asnId: string;
  asNumber: number;
  /** A takedown disables the entry; the API would refuse it anyway. */
  blocked?: boolean;
  /**
   * The aggregate already saw a pending candidate for this record: only then
   * is the mount read worth its request — a record without one skips the
   * candidates fetch entirely.
   */
  hasCandidate?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<Busy>("idle");
  const [message, setMessage] = useState("");
  const [candidate, setCandidate] = useState<SyncCandidate | null>(null);
  const [expired, setExpired] = useState(false);
  // Any record action in this tab — a publish, a restore or another row's
  // sync — stands this row down (see the module comment).
  const actionBusy =
    useSyncExternalStore(
      recordAction.subscribe,
      recordAction.get,
      () => null,
    ) !== null;
  const busyRef = useRef<Busy>("idle");
  const syncButton = useRef<HTMLButtonElement>(null);
  // Mount-read vs sync race: every mutating flow (sync, confirm, cancel)
  // bumps this sequence at its start, and the mount read commits only if the
  // sequence it captured still stands — a candidate the record has already
  // moved past can never land on top of the flow's fresher state.
  const syncSeq = useRef(0);
  // An unparseable deadline reads as already expired: the confirm would rest
  // on a time this side cannot read, so the banner names the remedy instead
  // of showing a time that cannot be trusted.
  const candidateExpired =
    expired ||
    (candidate !== null && !Number.isFinite(Date.parse(candidate.expiresAt)));

  // A candidate left pending by an earlier page (Design Notes): read it once
  // on mount so it can be seen and answered — but only when the aggregate
  // already said one waits. A failed read stays silent — the sync click
  // itself will surface whatever is wrong.
  useEffect(() => {
    if (blocked || !hasCandidate) return;
    const seq = syncSeq.current;
    let active = true;
    void call(`/api/manage/asns/${asnId}/prefix-sync/candidates`)
      .then(({ status, result }) => {
        if (!active || seq !== syncSeq.current) return;
        if (status !== 200 || result?.code !== 0) return;
        const found = (
          result.data as { candidate?: SyncCandidate | null } | undefined
        )?.candidate;
        if (found) setCandidate(found);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [asnId, blocked, hasCandidate]);

  // The candidate's deadline is the database's; this side only mirrors it so
  // the panel stops offering a confirm the server would refuse. The flip —
  // including one that has already passed while the page was elsewhere — is
  // scheduled and announced once, politely (UX-DR-L8). An unparseable
  // deadline never schedules anything: the derived expired view above
  // already treats it as gone.
  useEffect(() => {
    if (!candidate || candidateExpired) return;
    const ms = Date.parse(candidate.expiresAt) - Date.now();
    if (!Number.isFinite(ms)) return;
    const timer = setTimeout(
      () => {
        setExpired(true);
        setMessage(expiredMessage);
      },
      Math.max(0, ms),
    );
    return () => clearTimeout(timer);
  }, [candidate, candidateExpired]);

  const sync = useCallback(async () => {
    // The shared slot is the mutual-exclusion guard, exactly like the card's
    // Publish/Restore: any action already in flight refuses this click.
    if (recordAction.get() || busyRef.current !== "idle" || blocked) return;
    // The mount read captured the old sequence: from here its answer is
    // stale and must not commit over whatever this sync produces.
    syncSeq.current += 1;
    recordAction.set({ asnId, kind: "sync" });
    busyRef.current = "syncing";
    setBusy("syncing");
    setMessage(`Syncing AS${asNumber}…`);
    try {
      const { status, result, retryAfter } = await call(
        `/api/manage/asns/${asnId}/prefix-sync`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The record comes from the path; the body must be empty.
          body: "{}",
        },
      );
      if (status === 200 && result?.code === 0) {
        const data = (
          result.data as
            { sync?: SyncCounts & { candidate?: SyncCandidate } } | undefined
        )?.sync;
        const found = data?.candidate;
        if (found) {
          setCandidate(found);
          setExpired(false);
          setMessage(
            `Registry reports 0 active prefixes. Confirm to deactivate ${found.affected} prefixes.`,
          );
        } else {
          setCandidate(null);
          setExpired(false);
          setMessage(countsMessage(asNumber, data));
          // The row's draft mark follows the server's truth, not a guess.
          router.refresh();
        }
      } else {
        setMessage(syncErrorMessage(status, result, retryAfter));
      }
    } catch {
      setMessage(genericMessage);
    } finally {
      recordAction.set(null);
      busyRef.current = "idle";
      setBusy("idle");
    }
  }, [asnId, asNumber, blocked, router]);

  // A refused confirmation/cancellation: an expired candidate stays as the
  // expired banner; anything else leaves nothing actionable, so the panel
  // steps aside and the message names the remedy. A 404 `not_found` here is
  // not about the ASN — the row is right there — but the candidate being
  // gone (confirmed, cancelled or replaced elsewhere), so the shared copy
  // names that remedy instead of the generic one.
  function applyCandidateFailure(status: number, result: ApiResult | null) {
    const code = typeof result?.code === "string" ? result.code : undefined;
    if (code === "candidate_expired") {
      setExpired(true);
      setMessage(expiredMessage);
      return;
    }
    setCandidate(null);
    setExpired(false);
    setMessage(
      status === 404 && code === "not_found"
        ? candidateGoneMessage
        : syncErrorMessage(status, result),
    );
  }

  const confirm = useCallback(async () => {
    if (
      !candidate ||
      recordAction.get() ||
      busyRef.current !== "idle" ||
      candidateExpired
    )
      return;
    syncSeq.current += 1;
    recordAction.set({ asnId, kind: "sync" });
    busyRef.current = "confirming";
    setBusy("confirming");
    try {
      const { status, result } = await call(
        `/api/manage/asns/${asnId}/prefix-sync/candidates/${candidate.id}/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The proof the sync returned, echoed back: the record revision and
          // the digest of the answer this candidate was built from.
          body: JSON.stringify({
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          }),
        },
      );
      if (status === 200 && result?.code === 0) {
        const deactivated = (
          result.data as { confirmed?: { deactivated?: number } } | undefined
        )?.confirmed?.deactivated;
        setCandidate(null);
        setExpired(false);
        setMessage(
          `${deactivated ?? candidate.affected} prefixes deactivated.`,
        );
        router.refresh();
      } else {
        applyCandidateFailure(status, result);
      }
    } catch {
      setMessage(genericMessage);
    } finally {
      recordAction.set(null);
      busyRef.current = "idle";
      setBusy("idle");
    }
  }, [asnId, candidate, candidateExpired, router]);

  const cancel = useCallback(async () => {
    if (!candidate || recordAction.get() || busyRef.current !== "idle") return;
    syncSeq.current += 1;
    recordAction.set({ asnId, kind: "sync" });
    busyRef.current = "cancelling";
    setBusy("cancelling");
    try {
      const { status, result } = await call(
        `/api/manage/asns/${asnId}/prefix-sync/candidates/${candidate.id}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      if (status === 200 && result?.code === 0) {
        setCandidate(null);
        setExpired(false);
        setMessage(`Cancelled — ${candidate.affected} prefixes stay active.`);
        router.refresh();
      } else {
        applyCandidateFailure(status, result);
      }
    } catch {
      setMessage(genericMessage);
    } finally {
      recordAction.set(null);
      busyRef.current = "idle";
      setBusy("idle");
    }
  }, [asnId, candidate, router]);

  const syncing = busy === "syncing";
  const disabled = busy !== "idle" || actionBusy || blocked;

  return (
    <div className="mt-1.5">
      <div className="flex items-start gap-1.5">
        <IconButton
          ref={syncButton}
          onClick={() => void sync()}
          disabled={disabled}
          aria-busy={syncing}
          name={`Sync AS${asNumber} from the registry`}
          hint={
            blocked
              ? "Unavailable while blocked"
              : actionBusy
                ? "A record action is in progress"
                : "Sync from the registry"
          }
          className={cn(
            // The negative margin lines the 14px glyph up with the name above
            // it while the 28px hit area stays whole.
            "-ml-[7px] flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground data-disabled:cursor-default disabled:text-ink-tertiary data-disabled:hover:bg-transparent",
            focusRing,
          )}
        >
          <RefreshCw className={cn("size-3.5", syncing && "animate-spin")} />
        </IconButton>
        <p
          role="status"
          aria-live="polite"
          className="min-w-0 flex-1 pt-1 text-[11px] leading-[1.5] text-muted-foreground"
        >
          <Words>{message}</Words>
        </p>
      </div>
      {candidate ? (
        <div className="mt-1.5 rounded-[8px] border border-border/70 bg-muted px-2.5 py-2">
          <p className="text-[11px] leading-[1.5] text-muted-foreground">
            {candidateExpired
              ? expiredMessage
              : `Registry reports 0 active prefixes. Confirm to deactivate ${candidate.affected} prefixes.`}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <Button
              variant="bare"
              onClick={() => void confirm()}
              disabled={candidateExpired || busy !== "idle" || actionBusy}
              heir={() => [syncButton.current]}
              task={candidateExpired}
              className={cn(confirmButton, focusRing)}
            >
              Confirm
            </Button>
            <Button
              variant="bare"
              onClick={() => void cancel()}
              disabled={busy !== "idle" || actionBusy}
              heir={() => [syncButton.current]}
              className={cn(cancelButton, focusRing)}
            >
              Cancel
            </Button>
            {candidateExpired ? null : (
              <Words className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                expires {utcTime.format(Date.parse(candidate.expiresAt))} UTC
              </Words>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
