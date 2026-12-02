import {
  accountLimited,
  genericMessage,
  publishAnchorExpiredMessage,
  publishClockUnavailableMessage,
  publishDeadlineExceededMessage,
  publishDeadlineReachedMessage,
  publishGenerationFailedMessage,
  publishLostContactMessage,
  publishNoJobMessage,
  publishNotAcceptedMessage,
  publishRateLimitedMessage,
  publishSessionEndedMessage,
  publishStaleMessage,
  publishStoppedMessage,
  publishUpstreamUnavailableMessage,
} from "@/modules/catalog/messages";
import { call } from "./api";
import { serverNow, serverOffsetMs } from "./server-clock";

/*
 * The publish protocol's client half (story 8.7). docs/feed-generation.md is
 * the contract and the only authority: the anchor is taken at the click and
 * checked for freshness on the server's clock (estimated from the anchor's own
 * round trip, so a device clock a few seconds off never matters), the submission carries an idempotency key
 * bound to the record, polling runs every 1.5 s and never past the server's
 * own `deadlineAt`, and the "read-and-sweep" that turns an expired job into
 * `failed`/`deadline_exceeded` happens on the server's reads. This is a fresh
 * implementation rather than a reuse of `asn-manager`'s, which is welded to
 * that page's per-row state machine (the plan's design note records the
 * trade-off).
 */

/** One job as the API reports it; the same view `asn-manager` consumes. */
export type PublishJobView = {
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

/** The server time anchor, exactly as `GET …/feed-jobs/anchor` answers it. */
type AnchorView = {
  anchor: string;
  serverTime: string;
  expiresAt: string;
  ttlMs: number;
  remainingBudgetMs: number;
};

/** Progress before any terminal answer; the card shows one copy throughout. */
export type PublishPhase = "anchor" | "submitting" | "queued" | "running";

export type PublishOutcome =
  | { kind: "succeeded"; versionId: string | null }
  | { kind: "failed"; message: string }
  | {
      /**
       * The tab stopped hearing the job's answer (a lost poll, a dead
       * session) but the job kept running server-side: the outcome is
       * genuinely unknown, and a reload is the only honest arbiter. Never
       * worded as a failure — the public bytes may or may not have moved.
       */
      kind: "indeterminate";
      message: string;
    };

const pollIntervalMs = 1_500;

// 16 random bytes as hex: 32 characters inside the server's key shape
// `[0-9A-Za-z_-]{16,64}`, and plain hex works on a plain-HTTP origin too.
function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/*
 * The four failure codes live in the catalog messages module (one source for
 * the whole publish surface); every one ends the same way for the operator:
 * the public bytes did not move (EXPERIENCE Voice — the canonical sentence is
 * part of the pattern).
 */
export function jobFailureMessage(job: PublishJobView): string {
  if (job.failureCode === "deadline_exceeded")
    return publishDeadlineExceededMessage;
  if (job.failureCode === "upstream_unavailable")
    return publishUpstreamUnavailableMessage;
  if (job.failureCode === "generation_failed")
    return publishGenerationFailedMessage;
  if (job.failureCode === "stale") return publishStaleMessage;
  return publishStoppedMessage;
}

type Anchor = { view: AnchorView; offsetMs: number };

/**
 * One anchor, with how far the server's clock runs from this browser's,
 * measured from the trip the fetch itself took (`server-clock`, shared with
 * asn-manager).
 */
async function fetchAnchor(asnId: string): Promise<Anchor | null> {
  try {
    const sentAt = Date.now();
    const { status, result } = await call(
      `/api/manage/asns/${asnId}/feed-jobs/anchor`,
    );
    const receivedAt = Date.now();
    const view = (result?.data ?? null) as AnchorView | null;
    const serverTime = view ? Date.parse(view.serverTime) : Number.NaN;
    if (
      status !== 200 ||
      result?.code !== 0 ||
      !view ||
      !Number.isFinite(serverTime)
    )
      return null;
    return {
      view,
      offsetMs: serverOffsetMs(sentAt, receivedAt, serverTime),
    };
  } catch {
    return null;
  }
}

/** The click-time freshness check the page contract asks for (TTL ≤ 15 s). */
function anchorIsFresh(anchor: Anchor): boolean {
  const serverTime = Date.parse(anchor.view.serverTime);
  return serverNow(anchor.offsetMs) - serverTime <= anchor.view.ttlMs;
}

function submit(asnId: string, anchor: string, idempotencyKey: string) {
  return call(`/api/manage/asns/${asnId}/feed-jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idempotencyKey, anchor }),
  });
}

async function poll(
  asnId: string,
  jobId: string,
  first: PublishJobView,
  offsetMs: number,
  onPhase?: (phase: PublishPhase) => void,
  signal?: AbortSignal,
): Promise<PublishOutcome> {
  const path = `/api/manage/asns/${asnId}/feed-jobs/${jobId}`;
  const deadline = Date.parse(first.deadlineAt);
  let job = first;
  for (;;) {
    // A follower that let go (a resumed card that unmounted before it took
    // the job over) stops polling; the job runs on regardless.
    if (signal?.aborted)
      return { kind: "indeterminate", message: publishLostContactMessage };
    if (job.state === "succeeded")
      return { kind: "succeeded", versionId: job.versionId };
    if (job.state === "failed")
      return { kind: "failed", message: jobFailureMessage(job) };
    // Hard stop at the server's own deadline: the browser never promises more
    // than the 60 seconds the click was given. The server's read-and-sweep
    // will record the job as failed, so the copy carries the canonical
    // "Public content is unchanged." sentence like every failure answer.
    if (!Number.isFinite(deadline) || serverNow(offsetMs) >= deadline)
      return {
        kind: "failed",
        message: publishDeadlineReachedMessage,
      };
    onPhase?.(job.state === "queued" ? "queued" : "running");
    await sleep(Math.min(pollIntervalMs, deadline - serverNow(offsetMs)));
    let polled: Awaited<ReturnType<typeof call>>;
    try {
      polled = await call(path);
    } catch {
      // The network broke mid-poll: the job's outcome is unknown, not failed.
      return { kind: "indeterminate", message: publishLostContactMessage };
    }
    const { status, result } = polled;
    const next = (result?.data as { job?: PublishJobView } | undefined)?.job;
    if (status !== 200 || !next)
      return {
        kind: "indeterminate",
        message:
          status === 401 || status === 403
            ? publishSessionEndedMessage
            : publishLostContactMessage,
      };
    job = next;
  }
}

/**
 * One publish click, start to terminal answer. Never throws: every failure —
 * including a missing anchor and a refused submission — is
 * a `failed` outcome with the copy the card should show, while a poll the tab
 * stopped hearing is an `indeterminate` one (the job ran on; only a reload
 * can say which way it ended).
 */
export async function publishFeed(
  asnId: string,
  options: { onPhase?: (phase: PublishPhase) => void } = {},
): Promise<PublishOutcome> {
  const { onPhase } = options;
  try {
    // The anchor is a click-time read (docs): the server refuses an anchor
    // older than its TTL, so a born-stale one gets a second read, not a click
    // that is certain to be refused.
    onPhase?.("anchor");
    let anchor = await fetchAnchor(asnId);
    if (anchor && !anchorIsFresh(anchor)) anchor = await fetchAnchor(asnId);
    if (!anchor || !anchorIsFresh(anchor))
      return { kind: "failed", message: publishClockUnavailableMessage };

    // One idempotency key per click: the same key on a retry returns the
    // original job rather than a second one, so a retried submission cannot
    // double-publish.
    const idempotencyKey = newIdempotencyKey();
    onPhase?.("submitting");
    let submitted = await submit(asnId, anchor.view.anchor, idempotencyKey);
    if (submitted.status === 409) {
      // A stale anchor is refused before anything is written; one fresh
      // anchor and the same key make the click land.
      const retry = await fetchAnchor(asnId);
      if (retry && anchorIsFresh(retry)) {
        anchor = retry;
        submitted = await submit(asnId, retry.view.anchor, idempotencyKey);
      }
    }
    if (submitted.status !== 202 || submitted.result?.code !== 0)
      return {
        kind: "failed",
        message:
          submitted.status === 409
            ? publishAnchorExpiredMessage
            : submitted.status === 429
              ? publishRateLimitedMessage(
                  submitted.retryAfter,
                  accountLimited(submitted.result?.code),
                )
              : publishNotAcceptedMessage,
      };
    const job = (submitted.result.data as { job?: PublishJobView } | undefined)
      ?.job;
    if (!job) return { kind: "failed", message: publishNoJobMessage };
    return poll(asnId, job.id, job, anchor.offsetMs, onPhase);
  } catch {
    return { kind: "failed", message: genericMessage };
  }
}

/**
 * A publish this record already has in flight — started by an earlier load
 * of the page, or by another tab — followed to its terminal answer exactly
 * like a click's. `null` when nothing is in flight or the question could not
 * be answered: a reload must never invent work, and the card then simply
 * offers Publish again (a click joins the running job rather than starting a
 * second one).
 */
export async function resumePublish(
  asnId: string,
  options: {
    onPhase?: (phase: PublishPhase) => void;
    signal?: AbortSignal;
  } = {},
): Promise<PublishOutcome | null> {
  let job: PublishJobView | null;
  let offsetMs: number;
  try {
    const sentAt = Date.now();
    const { status, result } = await call(
      `/api/manage/asns/${asnId}/feed-jobs`,
      { signal: options.signal },
    );
    const receivedAt = Date.now();
    const data = result?.data as
      { job?: PublishJobView | null; serverTime?: string } | undefined;
    const serverTime = Date.parse(data?.serverTime ?? "");
    if (status !== 200 || result?.code !== 0 || !Number.isFinite(serverTime))
      return null;
    job = data?.job ?? null;
    offsetMs = serverOffsetMs(sentAt, receivedAt, serverTime);
  } catch {
    return null;
  }
  if (!job) return null;
  try {
    return await poll(
      asnId,
      job.id,
      job,
      offsetMs,
      options.onPhase,
      options.signal,
    );
  } catch {
    return { kind: "indeterminate", message: publishLostContactMessage };
  }
}
