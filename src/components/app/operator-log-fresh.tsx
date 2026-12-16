"use client";

import { useEffect } from "react";

/*
 * The Operator log's "new entry" signal (story 8.8; EXPERIENCE · Component
 * Patterns · Operator log, DESIGN.md "Components · Operator log"): the top
 * entry that the tab has not seen yet gets one blue-glow flash and rises in;
 * under prefers-reduced-motion the glow is a static mark that stays until the
 * page is left, per the motion discipline's rule for flash-class signals.
 *
 * "New" is decided by a sessionStorage note of the last-seen top id — no
 * global state, and the tab session is the boundary: a first visit marks
 * everything seen without flashing, coming back with nothing new never
 * re-flashes, and a publish that lands between two visits flashes once. The
 * rows themselves stay server-rendered; script only names the new ones.
 */

const freshCss = `
@keyframes ledger-log-rise { from { opacity: 0; transform: translateY(6px) } }
@keyframes ledger-log-flash { from { opacity: 1 } to { opacity: 0 } }
.ledger-log-new { animation: ledger-log-rise 240ms cubic-bezier(0.2, 0, 0, 1) backwards; }
.ledger-log-new::after {
  content: "";
  position: absolute;
  inset: 2px -8px;
  z-index: 10;
  border-radius: 6px;
  background: var(--accent-soft);
  animation: ledger-log-flash 1600ms ease-out forwards;
  pointer-events: none;
}
@media (prefers-reduced-motion: reduce) {
  /* No entrance, and the glow does not fade: a persistent static mark. */
  .ledger-log-new { animation: none; }
  .ledger-log-new::after { animation: none; }
}
`;

const seenKey = "ledger:log-seen";

export function OperatorLogFresh({ topId }: { topId: string }) {
  useEffect(() => {
    const list = document.querySelector<HTMLElement>("[data-operator-log]");
    if (!list) return;
    const items = [...list.querySelectorAll<HTMLElement>("[data-log-id]")];
    if (items.length === 0) return;
    let seen: string | null = null;
    try {
      seen = sessionStorage.getItem(seenKey);
    } catch {
      return; // No storage: nothing can be "new", so nothing flashes.
    }
    if (seen !== null && seen !== topId) {
      // Entries above the last-seen one are new; when the seen entry has
      // already left the 20-row window only the top is certainly new — a
      // quiet middle ground between a stale flash and a noisy one.
      const seenIndex = items.findIndex((item) => item.dataset.logId === seen);
      const upTo = seenIndex >= 0 ? seenIndex : 1;
      for (const item of items.slice(0, upTo))
        if (!item.closest("details:not([open])"))
          item.classList.add("ledger-log-new");
    }
    try {
      sessionStorage.setItem(seenKey, topId);
    } catch {
      // Reading worked but writing cannot: the flash stays a one-off.
    }
  }, [topId]);

  return (
    /* `precedence` hoists this into <head>, out of the list's markup. */
    <style href="ledger-log-fresh" precedence="medium">
      {freshCss}
    </style>
  );
}
