"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import { IntentLink } from "@/components/app/intent-link";
import { useRouter } from "next/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { asNumberMax, asNumberMin } from "@/modules/catalog/domain/user-asn";
import { publicFeedPath } from "@/modules/publication/domain/feed";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Words } from "@/components/ui/words";
import { FeedUrlCopy } from "@/components/app/feed-url-copy";
import {
  PageHeader,
  floatLine,
  ledgerFocus,
  liveLine,
  loadingLine,
  noteText,
} from "@/components/app/page-header";
import { cn } from "@/lib/utils";
import { serverNow, serverOffsetMs } from "@/lib/client/server-clock";

export type UserAsnView = {
  id: string;
  asNumber: number;
  publicId: string;
  revision: number;
  status: "active" | "inactive";
};

import {
  accountLimited,
  asnRangeMessage,
  genericMessage,
  publishRateLimitedMessage,
  statusMessage,
} from "@/modules/catalog/messages";
// Client-side feedback only; the API validates the same range independently.
function parseAsNumber(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) &&
    parsed >= asNumberMin &&
    parsed <= asNumberMax
    ? parsed
    : null;
}

type ApiResult = { code: number | string; message: string; data?: unknown };

// The public link is anonymous, so its state is checked exactly the way a third
// party would: by requesting it. `published` means the address serves bytes now;
// `missing` is the one 404 every takedown and every unpublished record share.
export type FeedState = "checking" | "published" | "missing" | "unknown";

// One generate job as the API reports it. `deadlineAt` is the server's instant,
// so the polling loop stops on the server's promise rather than on a local guess.
type JobView = {
  id: string;
  state: "queued" | "running" | "succeeded" | "failed";
  deadlineAt: string;
  receivedAt: string;
  failureCode:
    | "upstream_unavailable"
    | "deadline_exceeded"
    | "generation_failed"
    | "stale"
    | null;
  versionId: string | null;
};

type AnchorView = {
  anchor: string;
  serverTime: string;
  expiresAt: string;
  ttlMs: number;
  remainingBudgetMs: number;
};

// The anchor is fetched while the page is idle, not on the click, so the button
// can be enabled only while the browser holds one the server will still accept.
// A record with no entry here is either still being fetched or failed to fetch,
// and in both cases the button stays disabled. `offsetMs` is how far the
// server's clock runs from this browser's, measured once per anchor from the
// round trip the fetch itself took: everything timed below reads the server's
// clock, so a device clock that is a few seconds off never matters.
type AnchorState =
  | { status: "unavailable"; at: number }
  | { status: "ready"; view: AnchorView; offsetMs: number };

const anchorRetryMs = 10_000;

const pollIntervalMs = 1_500;

// 16 random bytes as hex. 32 characters fit the server's key shape and, unlike
// `crypto.randomUUID`, this works on a plain-HTTP origin as well.
function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The copy for one finished job: a timeout and a fault are different problems. */
export function jobMessage(job: JobView): string {
  if (job.state === "succeeded")
    return "Feed published. Your public link now serves the new version.";
  if (job.failureCode === "deadline_exceeded")
    return "Publishing did not finish within its 60-second limit. Nothing was published.";
  if (job.failureCode === "upstream_unavailable")
    return "The registry could not be reached, so nothing was published, and the current feed is unchanged; try again in a moment.";
  if (job.failureCode === "generation_failed")
    return "Publishing failed, and the current feed is unchanged.";
  if (job.failureCode === "stale")
    return "This record changed while publishing, so nothing was published, and the current feed is unchanged. Publish again to include the change.";
  return "Publishing stopped. Nothing was published.";
}

/**
 * The copy for a publish the server did not accept. Chosen by status (and, on
 * a 429, by its `Retry-After` and code), never by the server's text, so a 429
 * from a proxy in front of the app reads as busy.
 */
export function asnPublishSubmitMessage(
  status: number,
  retryAfter?: string | null,
  code?: unknown,
): string {
  if (status === 409)
    return "The server time check expired before the click. Try again.";
  if (status === 429)
    return publishRateLimitedMessage(retryAfter, accountLimited(code));
  return "The publish request was not accepted. Try again.";
}

function feedStateLabel(state: FeedState | undefined): string {
  switch (state) {
    case "published":
      return "Published";
    case "missing":
      return "Not published yet";
    case "unknown":
      return "Could not check";
    default:
      return "Checking…";
  }
}

async function call(
  path: string,
  init?: RequestInit,
): Promise<{
  status: number;
  result: ApiResult | null;
  retryAfter: string | null;
}> {
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  const result = (await response.json().catch(() => null)) as ApiResult | null;
  return {
    status: response.status,
    result,
    retryAfter: response.headers.get("Retry-After"),
  };
}

const noAsns = "You have not added an ASN yet. Add the first one above.";

export function AsnManager({
  title,
  initial,
  feedOrigin,
  feedHints,
}: {
  title: React.ReactNode;
  /** The server's read of the list; `null` leaves it to fetch here. */
  initial: UserAsnView[] | null;
  /** The public origin, from the server: the client never reassembles it. */
  feedOrigin: string;
  /** What each public link should answer, shown until the link itself has. */
  feedHints: Record<string, FeedState>;
}) {
  const router = useRouter();
  const submitting = useRef(false);
  // Set once an add has succeeded; the initial list fetch predates it and must
  // not overwrite the row (or the message) when it lands late or fails.
  const mutated = useRef(false);
  const [asns, setAsns] = useState<UserAsnView[] | null>(initial);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(
    initial === null
      ? "Loading your ASNs…"
      : initial.length === 0
        ? noAsns
        : "",
  );
  const [feedStates, setFeedStates] = useState<Record<string, FeedState>>({});
  const [busyAsn, setBusyAsn] = useState<string | null>(null);
  const [jobMessages, setJobMessages] = useState<Record<string, string>>({});
  const [anchors, setAnchors] = useState<Record<string, AnchorState>>({});
  // One generation at a time per tab: two clicks would share the 60-second
  // budget story and confuse the message shown for each row.
  const generating = useRef(false);
  const mounted = useRef(true);
  // The record the confirmation dialog is about. Kept as the whole row so the
  // dialog can name the number, and cleared only when the request settles.
  const [deleteTarget, setDeleteTarget] = useState<UserAsnView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState("");
  const deleting = useRef(false);

  useEffect(() => {
    // Re-armed on every mount: React's development double-invoke would
    // otherwise leave the flag false after the first cleanup.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loaded = initial !== null;
  useEffect(() => {
    if (loaded) return;
    let active = true;
    void call("/api/manage/asns")
      .then(({ status, result }) => {
        if (!active || mutated.current) return;
        const list =
          status === 200 && result?.code === 0
            ? (result.data as { asns?: unknown } | undefined)?.asns
            : undefined;
        if (!Array.isArray(list)) {
          setAsns([]);
          setMessage(
            statusMessage(
              status,
              (result?.code as string | undefined) ?? undefined,
              "list",
              asnRangeMessage,
            ),
          );
          return;
        }
        setAsns(list as UserAsnView[]);
        setMessage(list.length === 0 ? noAsns : "");
      })
      .catch(() => {
        if (!active || mutated.current) return;
        setAsns([]);
        setMessage(genericMessage);
      });
    return () => {
      active = false;
    };
  }, [loaded]);

  // Publication state is not part of the catalog model, so each link is checked
  // through the same anonymous request a third party makes. Rows already checked
  // are kept, so an add only probes the new record.
  useEffect(() => {
    const pending = (asns ?? [])
      .map((asn) => asn.publicId)
      .filter((publicId) => !(publicId in feedStates));
    if (pending.length === 0) return;
    let active = true;
    void Promise.all(
      pending.map(async (publicId) => {
        try {
          const response = await fetch(publicFeedPath(publicId), {
            cache: "no-store",
          });
          // Only the status matters; the body is discarded instead of buffered.
          void response.body?.cancel().catch(() => {});
          const state: FeedState = response.ok
            ? "published"
            : response.status === 404
              ? "missing"
              : "unknown";
          return [publicId, state] as const;
        } catch {
          return [publicId, "unknown"] as const;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      setFeedStates((current) => ({
        ...current,
        ...Object.fromEntries(entries),
      }));
    });
    return () => {
      active = false;
    };
  }, [asns, feedStates]);

  // The anchor is a page-load resource: fetch it for every row as soon as the
  // list exists, so a click rarely has to wait for one. `requested` is a ref, not
  // state, so marking a fetch as started cannot re-enter this effect or trigger
  // a render; a record with no entry yet simply has no anchor to click with.
  const requested = useRef(new Set<string>());

  // Whether the page is visible. A hidden tab must not keep asking for anchors:
  // one expires every 15 seconds per row, so an idle background page would spend
  // four signature checks a minute per row on a button nobody is looking at. The
  // two effects below stay off while hidden; a click still fetches its own anchor
  // (`generate`), so nothing is refused because of it.
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  // One anchor request, shared by the background refresh and the click. It never
  // throws: a failure is an `unavailable` entry, which the retry tick and the
  // click both understand.
  const requestAnchor = useCallback(
    async (asnId: string): Promise<AnchorState> => {
      const sentAt = Date.now();
      let state: AnchorState;
      try {
        const { status, result } = await call(
          `/api/manage/asns/${asnId}/feed-jobs/anchor`,
        );
        const receivedAt = Date.now();
        const view = (result?.data ?? null) as AnchorView | null;
        const serverTime = view ? Date.parse(view.serverTime) : Number.NaN;
        state =
          status === 200 &&
          result?.code === 0 &&
          view &&
          Number.isFinite(serverTime)
            ? {
                status: "ready",
                view,
                offsetMs: serverOffsetMs(sentAt, receivedAt, serverTime),
              }
            : { status: "unavailable", at: Date.now() };
      } catch {
        state = { status: "unavailable", at: Date.now() };
      }
      if (mounted.current)
        setAnchors((current) => ({ ...current, [asnId]: state }));
      return state;
    },
    [],
  );

  useEffect(() => {
    if (!visible) return;
    const pending = (asns ?? [])
      .map((asn) => asn.id)
      .filter((asnId) => !requested.current.has(asnId) && !(asnId in anchors));
    if (pending.length === 0) return;
    for (const asnId of pending) {
      requested.current.add(asnId);
      void requestAnchor(asnId).finally(() => {
        requested.current.delete(asnId);
      });
    }
  }, [asns, anchors, visible, requestAnchor]);

  // Expired anchors are dropped, which makes the effect above fetch a new one;
  // a failed fetch is retried on the same tick. Nothing here calls the server by
  // itself, and nothing runs while the tab is hidden: an idle background page
  // would otherwise renew every row's anchor four times a minute.
  useEffect(() => {
    if (!asns?.length || !visible) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setAnchors((current) => {
        let changed = false;
        const next = { ...current };
        for (const [asnId, state] of Object.entries(current)) {
          if (
            (state.status === "ready" &&
              Date.parse(state.view.expiresAt) <= now) ||
            (state.status === "unavailable" && now - state.at >= anchorRetryMs)
          ) {
            delete next[asnId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [asns, visible]);

  // Forcing a fetch is the same as forgetting the anchor: the effect above owns
  // every request, so expiry and an explicit refresh cannot diverge.
  function refreshAnchor(asnId: string) {
    setAnchors((current) => {
      if (!(asnId in current)) return current;
      const next = { ...current };
      delete next[asnId];
      return next;
    });
  }

  // A success means the pointer now names the new version, so the row's third-
  // party probe is forgotten and the effect above re-reads the link.
  function refreshFeedState(asnId: string) {
    const publicId = (asns ?? []).find((asn) => asn.id === asnId)?.publicId;
    if (!publicId) return;
    setFeedStates((current) => {
      if (!(publicId in current)) return current;
      const next = { ...current };
      delete next[publicId];
      return next;
    });
  }

  function setJobMessage(asnId: string, text: string) {
    if (!mounted.current) return;
    setJobMessages((current) => ({ ...current, [asnId]: text }));
  }

  // The anchor is normally already there, so a click only has to re-check it:
  // same freshness rule, then submit. A page that was hidden, or a
  // stored anchor that has just expired, gets one on the spot instead of telling
  // the user to click again. The server still computes the deadline from its own
  // receipt time, so nothing here can extend it.
  async function generate(asn: UserAsnView) {
    if (generating.current) return;
    generating.current = true;
    setBusyAsn(asn.id);
    const base = `/api/manage/asns/${asn.id}/feed-jobs`;
    try {
      let anchor = anchors[asn.id];
      const expired =
        anchor?.status === "ready" &&
        serverNow(anchor.offsetMs) - Date.parse(anchor.view.serverTime) >
          anchor.view.ttlMs;
      if (!anchor || anchor.status !== "ready" || expired) {
        setJobMessage(asn.id, "Checking the server clock…");
        anchor = await requestAnchor(asn.id);
      }
      if (!mounted.current) return;
      if (anchor.status !== "ready") {
        setJobMessage(
          asn.id,
          "The server clock is not available yet. Try again in a moment.",
        );
        return;
      }
      const serverTime = Date.parse(anchor.view.serverTime);
      if (!Number.isFinite(serverTime)) {
        setJobMessage(
          asn.id,
          "The server clock is not available yet. Try again in a moment.",
        );
        return;
      }
      setJobMessage(asn.id, "Submitting…");
      const submitted = await call(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: newIdempotencyKey(),
          anchor: anchor.view.anchor,
        }),
      });
      // The anchor has done its job either way: fetch a fresh one for the next
      // click while this job is being polled.
      refreshAnchor(asn.id);
      if (submitted.status !== 202 || submitted.result?.code !== 0) {
        setJobMessage(
          asn.id,
          asnPublishSubmitMessage(
            submitted.status,
            submitted.retryAfter,
            submitted.result?.code,
          ),
        );
        return;
      }
      const job = (submitted.result.data as { job?: JobView } | undefined)?.job;
      if (!job) {
        setJobMessage(
          asn.id,
          "The request was accepted, but no job was returned. Reload to check.",
        );
        return;
      }
      await poll(asn.id, `${base}/${job.id}`, job, anchor.offsetMs);
    } catch {
      refreshAnchor(asn.id);
      setJobMessage(asn.id, genericMessage);
    } finally {
      generating.current = false;
      if (mounted.current) setBusyAsn(null);
    }
  }

  async function poll(
    asnId: string,
    path: string,
    first: JobView,
    offsetMs: number,
  ) {
    const deadline = Date.parse(first.deadlineAt);
    let job = first;
    for (;;) {
      if (!mounted.current) return;
      if (job.state === "succeeded" || job.state === "failed") {
        setJobMessage(asnId, jobMessage(job));
        if (job.state === "succeeded") {
          refreshFeedState(asnId);
          // The sentence and the sidebar read the server: let them catch up.
          router.refresh();
        }
        return;
      }
      // Hard stop at the server's own deadline: the browser never promises more
      // than the 60 seconds the click was given.
      if (!Number.isFinite(deadline) || serverNow(offsetMs) >= deadline) {
        setJobMessage(
          asnId,
          "Publishing reached its 60-second limit. The server records the final result; reload to check.",
        );
        return;
      }
      setJobMessage(asnId, job.state === "queued" ? "Queued…" : "Publishing…");
      await sleep(Math.min(pollIntervalMs, deadline - serverNow(offsetMs)));
      if (!mounted.current) return;
      const { status, result } = await call(path);
      const next = (result?.data as { job?: JobView } | undefined)?.job;
      if (status !== 200 || !next) {
        setJobMessage(
          asnId,
          status === 401 || status === 403
            ? "Your session ended while the job was running. Sign in again."
            : "Lost contact with the server. Reload to check the job.",
        );
        return;
      }
      job = next;
    }
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const asNumber = parseAsNumber(value);
    if (asNumber === null) {
      setMessage(asnRangeMessage);
      document.getElementById("asn")?.focus();
      return;
    }
    submitting.current = true;
    setBusy(true);
    setMessage("Adding the ASN…");
    try {
      const { status, result } = await call("/api/manage/asns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asNumber }),
      });
      if (status === 201 && result?.code === 0) {
        const added = (result.data as { asn?: UserAsnView } | undefined)?.asn;
        if (added && typeof added.asNumber === "number") {
          mutated.current = true;
          setAsns((current) =>
            [...(current ?? []), added].sort(
              (left, right) =>
                left.asNumber - right.asNumber ||
                left.id.localeCompare(right.id),
            ),
          );
          setValue("");
          setMessage(`ASN ${added.asNumber} added.`);
          router.refresh();
        } else {
          setMessage(
            "The ASN may have been saved, but the response was incomplete. Reload to check.",
          );
        }
        return;
      }
      if (status === 409) {
        setValue("");
        // The row may be soft-deleted and therefore absent from the list, so the
        // copy must not claim it is visible. The server's own sentence is preferred
        // when it carries one: only it can say whether the stored record was
        // deleted and is recoverable, and the two conflicts share one code.
        const conflict =
          typeof result?.message === "string" && result.message.trim()
            ? result.message
            : `ASN ${asNumber} is already recorded for your account and cannot be added again.`;
        setMessage(conflict);
        return;
      }
      setMessage(
        statusMessage(
          status,
          (result?.code as string | undefined) ?? undefined,
          "add",
          asnRangeMessage,
        ),
      );
    } catch {
      setMessage(genericMessage);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  // The hard delete. The row is removed locally on success so the list is right
  // without waiting for a reload, and `router.refresh()` lets the sentence and the
  // sidebar catch up with the server. A failure keeps the row exactly where it is
  // and shows the server's own sentence: only the server can say whether the
  // record is blocked or already gone.
  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const asn = deleteTarget;
    if (!asn || deleting.current) return;
    deleting.current = true;
    setDeleteBusy(true);
    setDeleteMessage("Deleting…");
    try {
      const { status, result } = await call(
        `/api/manage/asns/${asn.id}/delete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (status === 200 && result?.code === 0) {
        mutated.current = true;
        setAsns((current) =>
          (current ?? []).filter((row) => row.id !== asn.id),
        );
        setFeedStates((current) => {
          if (!(asn.publicId in current)) return current;
          const next = { ...current };
          delete next[asn.publicId];
          return next;
        });
        setJobMessages((current) => {
          if (!(asn.id in current)) return current;
          const next = { ...current };
          delete next[asn.id];
          return next;
        });
        setAnchors((current) => {
          if (!(asn.id in current)) return current;
          const next = { ...current };
          delete next[asn.id];
          return next;
        });
        setMessage(`ASN ${asn.asNumber} deleted.`);
        setDeleteTarget(null);
        setDeleteMessage("");
        router.refresh();
        return;
      }
      const copy =
        status === 401 || status === 403
          ? statusMessage(
              status,
              typeof result?.code === "string" ? result.code : undefined,
              "list",
              "",
            )
          : typeof result?.message === "string" && result.message.trim()
            ? result.message
            : genericMessage;
      setDeleteMessage(copy);
    } catch {
      setDeleteMessage(genericMessage);
    } finally {
      deleting.current = false;
      if (mounted.current) setDeleteBusy(false);
    }
  }

  return (
    <section>
      <PageHeader
        title={title}
        note="Each ASN is its own record: another account may manage the same number without seeing yours."
      >
        <form onSubmit={add} className="flex items-center gap-2">
          <Label htmlFor="asn" className="sr-only">
            AS number
          </Label>
          <Input
            id="asn"
            name="asn"
            inputMode="numeric"
            autoComplete="off"
            placeholder="AS number"
            className="w-[132px] font-mono text-[12.5px]"
            value={value}
            maxLength={10}
            disabled={busy}
            onChange={(event) => {
              setValue(event.target.value);
              if (message === asnRangeMessage) setMessage("");
            }}
          />
          <Button disabled={busy} type="submit">
            {busy ? <Spinner /> : null}
            {busy ? "Adding…" : "Add ASN"}
          </Button>
        </form>
      </PageHeader>

      <p role="status" aria-live="polite" className={cn(floatLine, "mt-1.5")}>
        <Words>{message}</Words>
      </p>

      {asns === null ? (
        <p className={cn(loadingLine, "mt-8")}>
          <Spinner /> Loading…
        </p>
      ) : asns.length === 0 ? null : (
        <div className="ledger-settle mt-8 border-b border-border">
          {asns.map((asn) => {
            const state = feedStates[asn.publicId] ?? feedHints[asn.publicId];
            const path = publicFeedPath(asn.publicId);
            return (
              <div
                key={asn.id}
                className="grid grid-cols-1 gap-x-8 gap-y-3 border-t border-border py-5 lg:grid-cols-[180px_minmax(0,1fr)_auto] lg:items-start"
              >
                <div className="min-w-0">
                  <IntentLink
                    href={`/manage/asns/${asn.id}`}
                    className={cn(
                      "rounded-sm text-[14px] font-semibold tracking-[-0.01em] underline-offset-[3px] hover:underline",
                      ledgerFocus,
                    )}
                  >
                    <Words>AS{asn.asNumber}</Words>
                  </IntentLink>
                  <Words
                    as="p"
                    className="mt-0.5 font-mono text-[11.5px] text-muted-foreground"
                  >
                    as{asn.asNumber}.csv · rev {asn.revision}
                    {asn.status === "active" ? null : ` · ${asn.status}`}
                  </Words>
                </div>
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-[12.5px]">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        state === "published"
                          ? "bg-success"
                          : "bg-ink-tertiary/50",
                      )}
                    />
                    <Words>{feedStateLabel(state)}</Words>
                  </p>
                  <div className="mt-0.5 flex min-w-0 items-center gap-1">
                    <Link
                      className={cn(
                        "min-w-0 truncate rounded-sm font-mono text-[11.5px] text-muted-foreground underline-offset-[3px] hover:text-foreground hover:underline",
                        ledgerFocus,
                      )}
                      href={path}
                      title={path}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {path}
                    </Link>
                    <FeedUrlCopy url={`${feedOrigin}${path}`} />
                  </div>
                  <p
                    role="status"
                    aria-live="polite"
                    className={cn(liveLine, "mt-1")}
                  >
                    <Words>{jobMessages[asn.id]}</Words>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1 lg:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    // Only a generation in progress disables the button: a click
                    // fetches its own anchor when the page has none (a hidden
                    // tab stops refreshing them) or when the stored one has
                    // expired, so the button never waits for the background.
                    disabled={busyAsn !== null}
                    onClick={() => void generate(asn)}
                  >
                    {busyAsn === asn.id ? <Spinner /> : null}
                    {busyAsn === asn.id ? "Publishing…" : "Publish"}
                  </Button>
                  <IntentLink
                    href={`/manage/asns/${asn.id}`}
                    className={buttonVariants({ variant: "ghost", size: "sm" })}
                  >
                    Prefixes
                  </IntentLink>
                  <IntentLink
                    href={`/manage/asns/${asn.id}/versions`}
                    className={buttonVariants({ variant: "ghost", size: "sm" })}
                  >
                    Versions
                  </IntentLink>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deleteBusy && deleteTarget?.id === asn.id}
                    onClick={() => {
                      setDeleteMessage("");
                      setDeleteTarget(asn);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog
        open={deleteTarget !== null}
        dismissible={!deleteBusy}
        onOpenChange={(open, details) => {
          if (deleteBusy && !open) {
            details.cancel();
            return;
          }
          if (!open) {
            setDeleteTarget(null);
            setDeleteMessage("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete AS{deleteTarget?.asNumber ?? ""}</DialogTitle>
            <DialogDescription>
              This record and everything under it are removed: its prefixes, its
              annotations, every retained version and the bytes the{" "}
              <code>f_</code> link serves. The public link answers 404 on the
              very next request; the AS number address goes dark once no other
              account still manages that number. Adding the number again later
              creates a new record with a new public link, and nothing here can
              be undone.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-3" onSubmit={(event) => void remove(event)}>
            <p className={noteText}>
              The action is stored with your account, this account, the record
              and the time in the audit record.
            </p>
            <DialogFooter>
              <Button type="submit" variant="destructive" disabled={deleteBusy}>
                {deleteBusy ? <Spinner /> : null}
                {deleteBusy ? "Deleting…" : "Delete record"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={deleteBusy}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteMessage("");
                }}
              >
                Cancel
              </Button>
            </DialogFooter>
          </form>
          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{deleteMessage}</Words>
          </p>
        </DialogContent>
      </Dialog>
    </section>
  );
}
