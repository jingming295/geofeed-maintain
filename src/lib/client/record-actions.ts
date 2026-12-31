/*
 * The one record action (a publish, a restore or a sync) that is in flight
 * in this tab (story 8.7). The Pending diff card's action area registers
 * publishes and restores; the per-row sync entries register syncs —
 * confirm and cancel included, because a confirmed deactivation moves the
 * record's `revision`, as does a sync that finds a located prefix gone or
 * back. While any one runs, every other entry stands down in both
 * directions: such a sync between a publish's enqueue and commit would turn
 * the publish `stale`, and a publish or restore landing mid-sync would answer
 * a record the sync just changed. A remounted action area (the draft
 * switcher or a client-side navigation re-enters the page mid-flight) keeps
 * its buttons down until it lands.
 *
 * The slot names which record and which action, so a remounted area can also
 * show the state it missed ("Publishing…" / "Restoring…"), and a toast whose
 * Restore closure outlived the card that created it still cannot double-fire:
 * the guard is this shared store, never the closure's own refs.
 *
 * Module state, not React state, so every subscriber across the page shares
 * one slot per tab — the same shape the shell uses for its sidebar
 * preference.
 */

export type RecordAction = {
  asnId: string;
  kind: "publish" | "restore" | "sync";
};

let current: RecordAction | null = null;
const listeners = new Set<() => void>();

export const recordAction = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: () => current,
  set(next: RecordAction | null) {
    const same =
      current === next ||
      (current !== null &&
        next !== null &&
        current.asnId === next.asnId &&
        current.kind === next.kind);
    if (same) return;
    current = next;
    for (const listener of listeners) listener();
  },
};
