import type { LegacyFeedAddress, PublishedFeed } from "../domain/feed";

/**
 * Publication's outward ports. Neither takes a session: the public feed is read
 * anonymously, so there is no token to verify. The visibility gate lives in the
 * store's SQL and the file adapter is keyed by a stored version id only.
 */

export interface PublicationStore {
  /**
   * The current servable version for one public id, or `null` for every miss
   * (unknown id, no pointer, owner disabled or deleted, ASN deleted or blocked,
   * pointer to a version that is not `successful`).
   */
  currentFeed(publicId: string): Promise<PublishedFeed | null>;
  /**
   * The same gate, asked from the legacy digit address. A migrated number has a
   * fixed alias, so the answer is that record's current pointer. Every other
   * answer (`unknown`, `file`, `hidden`) is the reader's 404: since 2026-11-21
   * an unaliased number is never served, and no file is read.
   */
  legacyAddress(asNumber: number): Promise<LegacyFeedAddress>;
}

export interface FeedContentStore {
  /**
   * Bytes of one immutable version, or `null` when the file is absent. The
   * buffer is tied to a real `ArrayBuffer` so it can be a response body as-is,
   * without copying the file on every read.
   */
  readFeedVersion(versionId: string): Promise<Uint8Array<ArrayBuffer> | null>;
}

/**
 * The write side of the same tree, used only by the generation worker. A version
 * is written once — temp file, fsync, atomic rename into its own directory — and
 * is never rewritten: the id names the directory, so a second write can only
 * fail, never overwrite (AD-9).
 */
export interface FeedVersionWriter {
  writeFeedVersion(versionId: string, bytes: Uint8Array): Promise<void>;
  /**
   * Removes one version directory. Used only when the job could not be finished
   * after the bytes were already in place, so the file has no database half.
   */
  discardFeedVersion(versionId: string): Promise<void>;
}
