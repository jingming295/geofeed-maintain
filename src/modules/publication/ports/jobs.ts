import type { IdentityTransaction } from "../../identity/ports/store";
import type { FeedJobFailureCode, FeedJobState } from "../domain/job";

/**
 * The durable half of a generate click. There are two authorities on purpose:
 * the owner-facing store derives the account from the session token, the worker
 * queue derives it from nothing at all — the job row already names the record,
 * and only the fence in it decides who may finish.
 */

export type FeedJobRecord = {
  id: string;
  userAsnId: string;
  state: FeedJobState;
  receivedAt: Date;
  deadlineAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  attempts: number;
  failureCode: FeedJobFailureCode | null;
  versionId: string | null;
};

/** A claimed job: `attempts` is the fence the finish must still match, and
 * `leaseUntil` is the window this claim took — the run renews at a fraction of
 * it, so the heartbeat follows the queue's own configuration. */
export type FeedJobClaim = FeedJobRecord & {
  state: "running";
  leaseUntil: Date;
};

/**
 * A job as one transaction saw it: the row plus that transaction's own instant.
 * The effective state is `deadlineAt` compared with "now", and the deadline is
 * always the database's, so the comparison must use the database's clock too —
 * a web process a few seconds ahead would report a job as failed while the
 * worker still publishes it.
 */
export type FeedJobObservation = { job: FeedJobRecord; now: Date };

/** What the pipeline hands to `complete`: an immutable artefact on disk. */
export type FeedVersionRecord = {
  id: string;
  contentSha256: string;
  byteSize: number;
  lineCount: number;
};

/**
 * The result of a finish attempt:
 * - `ok`: the version row, its `successful` state, the record's pointer and the
 *   job's success were committed together — the new version is public.
 * - `lost`: this attempt may no longer write — the deadline passed, the lease
 *   expired or another attempt claimed the job; the pointer is untouched.
 * - `stale`: this attempt still owns the job, but the authority or the record it
 *   was accepted against changed, so its output must not become a version (and
 *   must not be published).
 */
export type FeedJobCompletion = "ok" | "lost" | "stale";

/**
 * The result of a finish that produced no new version because the generated
 * content is byte-for-byte the content the record's current `successful`
 * version already serves:
 * - `unchanged`: the job was marked `succeeded` against the current version
 *   under the same locks and re-checks as a publish, without writing a version
 *   row or moving the pointer.
 * - `lost` / `stale`: same semantics as `FeedJobCompletion` — this attempt may
 *   not write, or the authority changed; the caller fails the job as usual.
 */
export type FeedJobUnchangedCompletion = "unchanged" | "lost" | "stale";

export interface FeedJobStore {
  /**
   * Resolves one ASN record the token's account owns. A foreign or unknown id
   * throws `not_found`, so the anchor route answers exactly like the others.
   */
  assertOwned(token: string, asnId: string): Promise<void>;
  /**
   * Creates the job for this `(asn, key)`, or returns the one that already
   * exists — same row, same `deadlineAt`, never a second row and never an
   * extension. The deadline is computed from the database's receipt time, and the
   * answer carries that transaction's instant so the caller can decide the
   * effective state on the database's clock. A record that no longer passes the
   * shared authority check, or one whose only non-terminal job is past its
   * deadline, is refused rather than answered with work that cannot run.
   *
   * `beforeInsert` runs inside the same transaction, only when a new row is
   * about to be inserted — never for a replayed key, a click that joins the
   * record's job in flight or a refusal — and at most once per call. It is how
   * a publish is charged to its budget: what it throws rolls the enqueue back,
   * and a later rollback returns what it wrote.
   */
  enqueue(
    token: string,
    asnId: string,
    idempotencyKey: string,
    options?: {
      beforeInsert?: (tx: IdentityTransaction, userId: string) => Promise<void>;
    },
  ): Promise<FeedJobObservation>;
  /**
   * One job of this record, or `null` for a foreign, unknown or mismatched id.
   * Jobs past their deadline are failed as they are read, so a poller learns the
   * outcome without a worker running; the answer carries the reading
   * transaction's instant for the same reason as `enqueue`.
   */
  read(
    token: string,
    asnId: string,
    jobId: string,
  ): Promise<FeedJobObservation | null>;
  /**
   * The record's job that can still run (queued or running, deadline not yet
   * passed), or `null` with the reading instant. A reloaded page asks this to
   * pick up a publish its previous load started. A foreign or unknown record
   * throws `not_found`.
   */
  active(
    token: string,
    asnId: string,
  ): Promise<{ job: FeedJobRecord | null; now: Date }>;
}

export interface FeedJobQueue {
  /**
   * Fails past-deadline jobs, then claims at most one runnable job in one short
   * transaction (`FOR UPDATE SKIP LOCKED`) and returns it with its new fence.
   */
  claim(): Promise<FeedJobClaim | null>;
  /**
   * Reads the content digest of the version the record's pointer currently
   * serves, or `null` when the record has never published. A lock-free read:
   * the deciding comparison happens under the locks inside
   * `completeUnchanged`, so a pointer that moves between the two calls makes
   * that finish answer `stale` instead of publishing stale bytes as fresh.
   */
  currentContentSha(userAsnId: string): Promise<string | null>;
  /**
   * Publishes the produced version and marks the job `succeeded` in one
   * transaction, but only while this attempt still owns an unexpired lease, the
   * deadline has not passed, and the record and both accounts are still the ones
   * the job was accepted against (AD-7). `ok` commits the version row as
   * `successful`, the record's pointer naming it, every successful version
   * beyond the five-version retention limit marked `deleting` (a mark only — no
   * row or file is removed), one `publish_feed` audit row (actor the requester,
   * target the owner), and the job's success, all at once; if the audit row
   * cannot be written, nothing commits. A refused finish leaves no version row,
   * no retention mark, no audit row and the pointer exactly as it was.
   */
  complete(
    claim: FeedJobClaim,
    version: FeedVersionRecord,
  ): Promise<FeedJobCompletion>;
  /**
   * Finishes the job against the version the record already serves, for a
   * generation whose bytes are identical to that version's: marks the job
   * `succeeded` under the same locks and the same re-checks as `complete`
   * (lease, fence, deadline, both accounts' versions, record revision), and
   * additionally re-reads the pointer's digest under those locks and only
   * answers `unchanged` when it still matches the digest the pipeline
   * produced. A pointer that moved in between answers `stale`, so stale
   * bytes are never counted as a fresh publish. No version row, pointer move,
   * retention mark or `publish_feed` audit happens: nothing about the record
   * changes, only the job's own success.
   */
  completeUnchanged(
    claim: FeedJobClaim,
    contentSha256: string,
  ): Promise<FeedJobUnchangedCompletion>;
  /**
   * Marks the job `failed` with the given reason, or with `deadline_exceeded`
   * when the deadline has passed. Fenced like `complete`: an attempt that lost
   * the job changes nothing and answers `false`.
   */
  fail(claim: FeedJobClaim, failureCode: FeedJobFailureCode): Promise<boolean>;
  /**
   * Extends this attempt's lease, never past the job's deadline, and answers the
   * new expiry — or `null` when the attempt no longer holds the job (another
   * claim took it over, it finished, or its lease had already lapsed). Only the
   * attempt named by the fence may renew, which is what keeps a reclaimed job
   * from being extended by the worker that lost it.
   */
  renew(claim: FeedJobClaim): Promise<Date | null>;
  /** Fails every job whose deadline has passed. Returns how many it changed. */
  sweep(): Promise<number>;
  /**
   * The version the job records as succeeded, or `null`. Used after a finish that
   * errored on the way back, to tell "the commit happened" from "it did not"
   * before any bytes are deleted.
   */
  committedVersion(jobId: string): Promise<string | null>;
}
