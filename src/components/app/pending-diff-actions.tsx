"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Words } from "@/components/ui/words";
import { useToast } from "@/components/app/toast";
import { call } from "@/lib/client/api";
import { recordAction } from "@/lib/client/record-actions";
import {
  publishFeed,
  resumePublish,
  type PublishOutcome,
} from "@/lib/client/publish-job";
import { genericMessage } from "@/modules/catalog/messages";
import { cn } from "@/lib/utils";

/*
 * The Pending diff card's action area (story 8.7; EXPERIENCE · Component
 * Patterns · Publish button / Restore action). Publish runs the real protocol
 * from `lib/client/publish-job`; Restore calls the real "pointer-only"
 * restore endpoint. Both terminals end in a Ledger toast and a
 * `router.refresh()`, so the sentence, the card and the sidebar mark
 * re-render from the server's data. While any record action runs — a
 * publish, a restore here, or a row sync holding the same slot — the card's
 * own actions stand down and so do the per-row sync entries: a sync between
 * enqueue and commit that finds a located prefix gone or back moves the
 * record's `revision` and turns the publish `stale`, and the mutex runs both
 * ways.
 *
 * The restorable target is read on demand from the retained-versions list: the
 * newest `successful` version that is not current. That same read supplies the
 * real version number a finished publish gave (the job's terminal answer
 * names only the version id, and the finish transaction has already committed
 * when polling sees `succeeded`).
 */

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

/** One retained version as the list endpoint reports it. */
type VersionRow = {
  id: string;
  version: number;
  current: boolean;
};

/** A row counts only when it really is one; anything else is dropped. */
function versionRow(value: unknown): value is VersionRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.version === "number" &&
    typeof row.current === "boolean"
  );
}

/** The newest retained version that is not current, whatever the list order. */
function restorableFrom(rows: VersionRow[] | null): VersionRow | null {
  if (rows === null) return null;
  return rows.reduce<VersionRow | null>(
    (newest, row) =>
      !row.current && (newest === null || row.version > newest.version)
        ? row
        : newest,
    null,
  );
}

/*
 * What a finished publish says, from the retained list read after it. A
 * generation whose bytes equal the served file opens no version
 * (`completeUnchanged`): the version that was current when the card rendered
 * is still current, so the toast says the file did not change and offers no
 * Restore — there is nothing to undo, and the version before it was never
 * this publish's predecessor. No current row means no number is claimed.
 */
export function publishedNotice(
  asNumber: number,
  before: number | null,
  rows: VersionRow[] | null,
): { title: string; note: string; restore: VersionRow | null } {
  const current = rows?.find((row) => row.current) ?? null;
  if (current && before !== null && current.version === before)
    return {
      title: `Published as${asNumber}.csv v${current.version}`,
      note: `The file didn't change, so your public link still serves v${current.version}.`,
      restore: null,
    };
  return {
    title: current
      ? `Published as${asNumber}.csv v${current.version}`
      : `Published as${asNumber}.csv`,
    note: current
      ? `Your public link now serves v${current.version}.`
      : "Your public link now serves the new version.",
    restore: restorableFrom(rows),
  };
}

async function fetchVersions(asnId: string): Promise<VersionRow[] | null> {
  try {
    const { status, result } = await call(
      `/api/manage/asns/${asnId}/feed-versions`,
    );
    if (status !== 200 || result?.code !== 0) return null;
    const rows = (result.data as { versions?: unknown } | undefined)?.versions;
    // The wire is validated row by row, never asserted wholesale: an empty
    // answer after filtering behaves like a failed read (no claimed version,
    // no Restore target), not like a list of zeros.
    if (!Array.isArray(rows)) return null;
    return rows.filter(versionRow);
  } catch {
    return null;
  }
}

// DESIGN.md "Components · Button": the primary carries the accent fill and
// turns grey while disabled, publishing included, so it plainly can't be
// pressed; the quiet button is white with a hairline and may fade.
const publishButton =
  "inline-flex h-8 min-w-[104px] items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground transition-colors duration-[120ms] not-data-disabled:hover:bg-primary-hover not-data-disabled:active:bg-primary-pressed data-disabled:cursor-not-allowed data-disabled:bg-ink-tertiary/25 data-disabled:text-muted-foreground";
const quietButton =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors duration-[120ms] hover:bg-hover-wash disabled:cursor-default disabled:opacity-60";

/*
 * Both buttons go once they have done their work, or come to do it to another
 * version or record. The focus then goes to the copy control of the public link
 * under them, where another Enter changes nothing, or to the card while the
 * record has no link yet (`pending-diff-card.tsx`).
 */
const heir = () => [
  document.getElementById("copy-public-link"),
  document.getElementById("pending"),
];

type Busy = "idle" | "publishing" | "restoring";

export function PendingDiffActions({
  asnId,
  asNumber,
  currentVersion,
  nextVersion,
  publishable,
  children,
}: {
  asnId: string;
  asNumber: number;
  /** The version the link served when the card rendered; `null` if none. */
  currentVersion: number | null;
  /**
   * The number the finish transaction would assign (display only); `null`
   * when the preview prints no different line, so no new version is expected
   * and the button says plain "Publish".
   */
  nextVersion: number | null;
  /** A waiting draft or a first publish: there is something to publish. */
  publishable: boolean;
  /** The card's status, server-rendered; shares one footer with the buttons. */
  children: React.ReactNode;
}) {
  const router = useRouter();
  const { show } = useToast();
  // Single flight per tab: an action started by this instance — or by an
  // earlier instance of it that a navigation replaced mid-flight — keeps the
  // actions down until it lands, and a remounted area can name the state it
  // missed from the store's slot.
  const action = useSyncExternalStore(
    recordAction.subscribe,
    recordAction.get,
    () => null,
  );
  const [busy, setBusy] = useState<Busy>("idle");
  const [message, setMessage] = useState("");
  const [restorable, setRestorable] = useState<VersionRow | null>(null);
  // The synchronous mirror of `busy`: the toast's action closure may be
  // invoked long after the render that created it, and double-clicks need a
  // guard that no re-render can race.
  const busyRef = useRef<Busy>("idle");
  // From a publish to the page that shows it, the card still offers to publish
  // what has just been published: Publish stands down until then.
  const [refreshing, startRefresh] = useTransition();
  // From a restore to the list that follows it, the button still names the
  // version just restored: another press on it does nothing.
  const restored = useRef<string | null>(null);
  // Until the server says whether this record already has a publish in
  // flight, neither button can be pressed: a reload mid-publish must not
  // offer a Publish that the answer then takes back. A tab that already
  // holds an action asks nothing and keeps the buttons down through it.
  const [checking, setChecking] = useState(() => recordAction.get() === null);

  // The restore target is read once per mount: the card re-mounts this area
  // with a fresh key whenever the draft switcher re-targets it, so the list
  // always answers the record the card is showing.
  useEffect(() => {
    let active = true;
    void fetchVersions(asnId).then((rows) => {
      if (!active) return;
      setRestorable(restorableFrom(rows));
    });
    return () => {
      active = false;
    };
  }, [asnId]);

  const runRestore = useCallback(
    async (versionId: string, version: number) => {
      // The store, not this closure's refs, is the guard: a toast whose
      // Restore action outlived the card that created it must not start a
      // second flight against a remounted area.
      if (recordAction.get() || busyRef.current !== "idle") return;
      recordAction.set({ asnId, kind: "restore" });
      busyRef.current = "restoring";
      setBusy("restoring");
      setMessage(`Restoring v${version}…`);
      const failure = "Restore failed. Public content is unchanged.";
      try {
        const { status, result } = await call(
          `/api/manage/asns/${asnId}/feed-versions/${versionId}/restore`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            // The version comes from the path only; the body must be `{}`.
            body: "{}",
          },
        );
        if (status === 200 && result?.code === 0) {
          restored.current = versionId;
          const title = `The public link now serves v${version}.`;
          show({ title, note: "Your annotations are unchanged." });
          setMessage(`${title} Your annotations are unchanged.`);
          // The pointer moved: the card re-renders from the server, with the
          // waiting diff intact (only the pointer changed, never annotations).
          router.refresh();
        } else {
          setMessage(failure);
          show({ title: "Restore failed.", note: failure, tone: "error" });
        }
      } catch {
        setMessage(failure);
        show({ title: "Restore failed.", note: failure, tone: "error" });
      } finally {
        recordAction.set(null);
        busyRef.current = "idle";
        setBusy("idle");
        // The retained list moved (or the target was just evicted): re-read
        // what the next restore would target. A list asked for before a later
        // restore still names what that one has restored.
        const asked = restored.current;
        void fetchVersions(asnId).then((rows) => {
          if (asked !== restored.current) return;
          restored.current = null;
          setRestorable(restorableFrom(rows));
        });
      }
    },
    [asnId, router, show],
  );

  // How a publish ends on this card, whether this load's click started it or
  // it was resumed after a reload: the same toast, status line and refresh.
  const settle = useCallback(
    async (outcome: PublishOutcome) => {
      if (outcome.kind === "succeeded") {
        // The job's terminal answer names no version number; the retained
        // list does, and the finish transaction has already committed. If
        // that read fails — or no row survives validation — no number is
        // claimed at all and no Restore is offered: the real one is assigned
        // by the finish transaction, and a display-only guess has been wrong
        // after a restore.
        const rows = await fetchVersions(asnId);
        setRestorable(restorableFrom(rows));
        const {
          title,
          note,
          restore: target,
        } = publishedNotice(asNumber, currentVersion, rows);
        show({
          title,
          note,
          action: target
            ? {
                label: `Restore v${target.version}`,
                // The same function the card's own Restore button uses; its
                // store guard makes the stale closure safe.
                onClick: () => void runRestore(target.id, target.version),
              }
            : undefined,
        });
        // The title is a toast heading with no stop of its own; the status
        // line runs both together, so it supplies the full stop between them.
        setMessage(`${title}. ${note}`);
        // The line count is not in the job's answer (Design Notes): the
        // refreshed card carries it, and the sidebar's mark goes quiet with it.
        startRefresh(() => router.refresh());
      } else {
        setMessage(outcome.message);
        show({
          // "Failed" claims the bytes did not move; a lost poll only means
          // the tab stopped hearing the answer — that is "unknown", and the
          // reload the message asks for is the honest arbiter.
          title:
            outcome.kind === "indeterminate"
              ? "Publish status unknown."
              : "Publish failed.",
          note: outcome.message,
          tone: "error",
        });
      }
    },
    [asnId, asNumber, currentVersion, router, runRestore, show],
  );

  const runPublish = useCallback(async () => {
    if (recordAction.get() || busyRef.current !== "idle") return;
    recordAction.set({ asnId, kind: "publish" });
    busyRef.current = "publishing";
    setBusy("publishing");
    setMessage("Publishing…");
    try {
      await settle(await publishFeed(asnId));
    } catch {
      setMessage(genericMessage);
      show({ title: "Publish failed.", note: genericMessage, tone: "error" });
    } finally {
      recordAction.set(null);
      busyRef.current = "idle";
      setBusy("idle");
    }
  }, [asnId, settle, show]);

  /*
   * A reload forgets the click, not the job: the server still holds this
   * record's publish in flight, so a fresh card asks for it and follows it to
   * the same ending a click gets — spinner first, then the toast and the
   * refresh. Nothing in flight, or no answer, leaves the card as it was. The
   * card takes the job over only once the job proves to be running, and only
   * if nothing else in the tab already holds the record; until then leaving
   * the page stops the follow.
   */
  const settleRef = useRef(settle);
  useEffect(() => {
    settleRef.current = settle;
  }, [settle]);
  useEffect(() => {
    if (recordAction.get()) return;
    const follow = new AbortController();
    let claimed = false;
    void resumePublish(asnId, {
      signal: follow.signal,
      onPhase: () => {
        if (claimed || follow.signal.aborted) return;
        if (recordAction.get() || busyRef.current !== "idle") {
          // A click got there first: it joins the same job and owns the card.
          follow.abort();
          return;
        }
        claimed = true;
        setChecking(false);
        recordAction.set({ asnId, kind: "publish" });
        busyRef.current = "publishing";
        setBusy("publishing");
        setMessage("Publishing…");
      },
    })
      .then(async (outcome) => {
        if (!claimed) return;
        if (outcome) await settleRef.current(outcome);
      })
      .catch(() => {
        if (!claimed) return;
        setMessage(genericMessage);
        show({ title: "Publish failed.", note: genericMessage, tone: "error" });
      })
      .finally(() => {
        if (!claimed) {
          setChecking(false);
          return;
        }
        recordAction.set(null);
        busyRef.current = "idle";
        setBusy("idle");
      });
    // Once claimed the follow outlives this card like a click's does, so a
    // remounted card still reads the store; before that, leaving stops it.
    return () => {
      if (!claimed) follow.abort();
    };
    // `show` is the toast context's stable callback; only the record matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asnId]);

  // The store's slot names this record, so a remounted area shows the same
  // in-progress state the originator set — spinner, label and status line —
  // even though its own `busy` never left "idle". Any action in the tab (a
  // different record's included) still keeps the buttons down.
  const publishing = action?.asnId === asnId && action.kind === "publish";
  const restoring = action?.asnId === asnId && action.kind === "restore";
  const disabled = checking || busy !== "idle" || action !== null;
  const statusLine = message
    ? message
    : publishing
      ? "Publishing…"
      : restoring
        ? "Restoring…"
        : "";

  return (
    <div
      aria-busy={busy !== "idle" || action !== null}
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-border/60 bg-muted px-4 py-3"
    >
      <div className="min-w-0 flex-1 basis-[200px] text-[12px] leading-[1.5] text-muted-foreground">
        <p className="flex items-center gap-1.5">{children}</p>
        {/* Stays mounted while empty, so the live region announces its first
            message; an empty paragraph takes no height. */}
        <p
          role="status"
          aria-live="polite"
          // In flight the button already says it: this line stays for screen
          // readers only, instead of repeating the button's words beside it.
          className={
            publishing || restoring ? "heard-only" : "[&:not(:empty)]:mt-0.5"
          }
        >
          <Words>{statusLine}</Words>
        </p>
      </div>
      {restorable || publishable ? (
        <div className="ledger-pop ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
          {restorable ? (
            <Button
              variant="bare"
              onClick={() => {
                if (restored.current === restorable.id) return;
                void runRestore(restorable.id, restorable.version);
              }}
              disabled={disabled}
              heir={heir}
              task={restorable.id}
              className={cn(quietButton, focusRing)}
            >
              {restoring ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : null}
              {restoring ? "Restoring…" : `Restore v${restorable.version}`}
            </Button>
          ) : null}
          {publishable ? (
            <Button
              variant="bare"
              onClick={() => void runPublish()}
              disabled={disabled || refreshing}
              heir={heir}
              task={nextVersion}
              className={cn(publishButton, focusRing)}
            >
              {publishing ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : null}
              {publishing
                ? "Publishing…"
                : nextVersion === null
                  ? "Publish"
                  : `Publish v${nextVersion}`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
