import type { FeedVersionSummary } from "../domain/feed";

/**
 * The owner's view of what is published and what may be returned to. Separate
 * from the job store on purpose: jobs answer "what did my click do", history
 * answers "what is published now and what can I go back to", so the job adapter
 * never grows read-model shapes the worker does not need.
 */

/** What a restore answers: the version the pointer now names, and its number. */
export type FeedRestore = {
  versionId: string;
  version: number;
};

export interface FeedHistoryStore {
  /**
   * The retained versions of one record the token's account owns, newest first,
   * with the pointed one flagged. A foreign or unknown record throws `not_found`.
   * Evicted (`deleting`), staged and other records' versions are never listed.
   */
  list(token: string, asnId: string): Promise<FeedVersionSummary[]>;
  /**
   * Points the record back at a retained version with the same compare-and-set a
   * publish uses, and bumps the record's `revision` in that same commit (AD-7),
   * so a generation enqueued before the restore finishes `stale` instead of
   * switching the pointer back. When the pointer moves, a `restore_feed` audit
   * row (actor and target the owner) commits with it or the whole restore rolls
   * back; restoring the current version writes none. No file, version row, prefix or annotation is
   * touched or re-generated. An evicted version, a `successful` version outside
   * the retained set, a foreign or unknown version, or a deleted/blocked record
   * throws `not_found` and leaves the pointer (and the revision) exactly as they
   * were.
   */
  restore(
    token: string,
    asnId: string,
    versionId: string,
  ): Promise<FeedRestore>;
}
