import type { IdentityTransaction } from "../../identity/ports/store";
import type {
  AnnouncedPrefix,
  CandidateConfirmation,
} from "../domain/prefix-sync";

/**
 * The one network edge of the prefix sync: what an ASN announces, reduced to the
 * prefixes announced inside `syncWindowMs` of the given instant. An adapter that
 * cannot read an answer within the caller's signal, or cannot make sense of one,
 * throws `PrefixSyncFailure("upstream_unavailable")`; it never returns an empty
 * list, because an empty list means "this ASN announces nothing" to the sync.
 */
export interface AnnouncedPrefixes {
  /**
   * `asNumber` is the record's own number, never request input. `now` is the
   * instant the window ends; the adapter also uses it as the last-seen time of an
   * announcement whose timeline has no end. `signal` bounds the whole call —
   * every attempt and every pause — and an aborted call fails.
   */
  list(
    asNumber: number,
    now: Date,
    signal: AbortSignal,
  ): Promise<AnnouncedPrefix[]>;
}

/** What one refresh did to the record's prefix rows. */
export type PrefixSyncCounts = {
  added: number;
  refreshed: number;
  /** Active rows the registry no longer announces, now `route_active = false`. */
  deactivated: number;
  unchanged: number;
};

/**
 * A zero-active answer, waiting for its owner. `affected` is the size of the
 * snapshot taken at sync time — the rows a confirmation would deactivate — and is
 * not re-derived from the record, so a prefix added later can never be reached by
 * confirming this candidate.
 */
export type PrefixSyncCandidate = {
  id: string;
  /** The record version the sync saw; a confirmation must still match it. */
  recordRevision: number;
  /** SHA-256 of the announced answer the candidate was built from. */
  inputDigest: string;
  affected: number;
  expiresAt: Date;
};

/**
 * One refresh either wrote rows (the 4.2 path) or recorded a candidate: a
 * zero-active answer changes nothing until its owner confirms it (FR12).
 */
export type PrefixSyncResult =
  | { kind: "synced"; counts: PrefixSyncCounts; draft?: boolean }
  | { kind: "candidate"; candidate: PrefixSyncCandidate };

/** What a confirmation did: the rows that were still in the snapshot. */
export type CandidateOutcome = {
  id: string;
  deactivated: number;
};

export interface PrefixSyncStore {
  /**
   * Refreshes one record the token's account owns: every announced prefix the
   * record does not have yet is inserted active, every announced row it already
   * has gets `route_active = true` and the later `last_seen_at`, and every active
   * row the announced set omits is flipped to `route_active = false` — its
   * `last_seen_at`, annotation and id untouched, so a later announcement revives
   * that same row. A non-empty answer also cancels a pending candidate, because
   * the record is evidently still announcing something.
   *
   * An empty announced set writes no prefix row and bumps no revision: it replaces
   * any pending candidate of the record with a fresh one carrying the record
   * revision, the digest of that answer, the snapshot of the active row ids and a
   * ten-minute expiry. `canonical_cidr`, ownership, ids, location columns and
   * every annotation are never rewritten, nothing is deleted and nothing is
   * published. `revision` and `input_revision` move once, together, when a located
   * prefix went away or came back; for anything else both stay.
   *
   * `now` is the instant the window is measured from and the last-seen fallback
   * for an announcement without an end. A foreign, unknown, deleted or moderated
   * record throws `not_found`; a concurrent refresh of the same record throws
   * `sync_in_progress`; a failed or unparseable registry read throws
   * `upstream_unavailable`, leaves the record untouched and creates no candidate.
   *
   * `beforeUpstream` runs with the actor's user id once ownership is proven
   * and the single-flight lock is held, right before the registry call, in a
   * transaction of its own: what it writes commits before the call, and what
   * it throws rolls that back and ends the refresh with no registry call. It
   * is how a refresh is charged to its budget: a 404 or `sync_in_progress`
   * raised before the registry call spends nothing; once the call is made the
   * refresh counts, whatever its outcome (a registry failure, or a 404/409
   * from the write after it).
   * `settleDraft`, when given, runs inside the same single-flight lock right
   * after the write transaction commits, and only for a non-empty (`synced`)
   * answer — never for a zero-active candidate, which releases the lock
   * immediately so confirmation or cancel can proceed. Its return value is
   * carried on `result.draft`.
   */
  sync(
    token: string,
    asnId: string,
    now: Date,
    options?: {
      beforeUpstream?: (
        userId: string,
        tx: IdentityTransaction,
      ) => Promise<void>;
      settleDraft?: (asnId: string) => Promise<boolean>;
    },
  ): Promise<PrefixSyncResult>;

  /**
   * The record's pending candidate, or `null`. Expired candidates are still
   * reported: the page has to be able to say why confirming is no longer possible
   * (and to offer the cancel). Ownership is the same `recordAuthority` the
   * confirmation and cancel re-check, so a foreign, unknown, soft-deleted or
   * moderated record throws `not_found` instead of offering a banner that could
   * only fail.
   */
  pendingCandidate(
    token: string,
    asnId: string,
  ): Promise<PrefixSyncCandidate | null>;

  /**
   * Applies a candidate. The record is locked, then the candidate must still be
   * pending, unexpired, carry the record revision the record has now and the
   * digest the caller saw; otherwise this throws `not_found`, `candidate_expired`
   * or `stale_candidate` and writes nothing. Only the snapshotted rows that are
   * still active are flipped to `route_active = false` — annotations, ids,
   * `last_seen_at` and location columns stay — and `revision` is bumped once when
   * at least one row moved. Nothing is published.
   */
  confirmCandidate(
    token: string,
    asnId: string,
    candidateId: string,
    confirmation: CandidateConfirmation,
  ): Promise<CandidateOutcome>;

  /**
   * Cancels a pending candidate. Every prefix row is left exactly as it is; only
   * the candidate's state moves. An unknown candidate, another record's candidate
   * or one that is no longer pending throws `not_found`.
   */
  cancelCandidate(
    token: string,
    asnId: string,
    candidateId: string,
  ): Promise<{ id: string }>;
}
