"use client";

import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/*
 * How a panel inside a card opens and closes (DESIGN.md "Components · Account
 * page", the owner's call of 2026-11-16, and "Settings page"): a row's form,
 * Regenerate's new codes, or the lines the Email card has only while it is
 * being changed grow from no height while they fade in (200ms) and fold back
 * while they fade out (160ms), so the rows and cards below slide instead of
 * jumping. It is DESIGN.md's second layout-animation exemption, beside the
 * sidebar width, and this wrapper owns it; the one other part of it is a row
 * form's status line, which folds with its closing panel on the same clock
 * (`motionMs`, and CLOSE_MS's 160ms in `row-form.tsx`).
 *
 *   - The panel is a one-row grid whose row runs between 0fr and 1fr: nothing
 *     is measured, and a press mid-motion turns it around from where it is.
 *   - It mounts on open, so `@starting-style` gives the motion its first
 *     frame. While it folds it stays, `inert` (no focus, no typing, no submit,
 *     hidden from assistive tech) and showing what it showed when it closed;
 *     then it leaves the DOM and `onFolded` runs.
 *   - A panel that is open when the page arrives answers no press, so it plays
 *     nothing: it stands there until it folds for the first time.
 *   - `over` is what stands in the panel's place while it is closed: a row's
 *     text, at least one line of 32px, or the card's ordinary foot. The two
 *     change places at once, with no fade, and the height slides straight from
 *     the one's to the other's. Both are then always in one grid: what is
 *     covered makes its first row, and the panel lies across that row and a
 *     second one, which only holds what the panel needs beyond it and runs
 *     between 0fr and 1fr.
 *   - A timer ends each motion, not `transitionend`: under
 *     prefers-reduced-motion the transitions take 0ms (the shell's switch, and
 *     `motion-reduce:` here) and fire none, so the timers take 0ms too.
 *   - It clips only while it moves, and then only vertically: an open panel
 *     never cuts a focus ring, a list inside keeps its own sideways scroll,
 *     and `clip`, unlike `hidden`, leaves focus nothing to scroll.
 *
 * It stays written by hand: it is a motion and no control (what opens a panel
 * is a shared Button), and UI SDK's Collapsible runs from no height to a
 * measured one, never from what stood in the panel's place.
 */

const OPEN_MS = 200;
const CLOSE_MS = 160;

const motion =
  "grid grid-cols-[minmax(0,1fr)] transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.2,0,0,1)] data-closing:duration-160 motion-reduce:transition-none";

/** How long a panel takes to open or fold here; 0 under reduced motion. */
export function motionMs(opening: boolean): number {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return 0;
  return opening ? OPEN_MS : CLOSE_MS;
}

export function Unfold({
  open,
  over,
  onFolded,
  children,
}: {
  open: boolean;
  /** What stands here while the panel is closed; null while there is none. */
  over?: ReactNode;
  /** Runs once the panel has folded and left the DOM. */
  onFolded?: () => void;
  children: ReactNode;
}) {
  // In the DOM from the press that opens it until its fold ends.
  const [present, setPresent] = useState(open);
  // Open since the page arrived: no first frame to grow from.
  const [standing, setStanding] = useState(open);
  // Unfolding or folding: the only time it clips.
  const [moving, setMoving] = useState(false);
  // What it showed while open, which a folding panel keeps showing.
  const [shown, setShown] = useState<ReactNode>(open ? children : null);
  if (open) {
    if (!present) {
      setPresent(true);
      setMoving(true);
    }
    if (shown !== children) setShown(children);
  } else if (present && !moving) {
    setMoving(true);
  }

  const folded = useEffectEvent(() => onFolded?.());
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => {
      setMoving(false);
      if (open) return;
      setPresent(false);
      setStanding(false);
      setShown(null);
      folded();
    }, motionMs(open));
    return () => clearTimeout(timer);
  }, [open, moving]);

  const closing = !open;
  const panel = open ? children : shown;
  if (over !== undefined)
    return (
      <div
        data-closing={closing || undefined}
        className={cn(
          motion,
          "grid-rows-[minmax(2rem,auto)_1fr] *:col-start-1 *:row-start-1 data-closing:grid-rows-[minmax(2rem,auto)_0fr]",
        )}
      >
        {/* Out of sight it still holds its height, so nothing jumps. */}
        <div className={cn(open && "invisible")}>{over}</div>
        {present ? (
          <div
            inert={closing}
            className={cn(
              "row-end-3 min-h-0",
              closing && "invisible",
              moving && "overflow-y-clip",
            )}
          >
            {panel}
          </div>
        ) : null}
      </div>
    );

  if (!present) return null;
  return (
    <div
      data-closing={closing || undefined}
      inert={closing}
      className={cn(
        motion,
        "grid-rows-[1fr] data-closing:grid-rows-[0fr] data-closing:opacity-0",
        !standing && "starting:grid-rows-[0fr] starting:opacity-0",
      )}
    >
      <div className={cn("min-h-0", moving && "overflow-y-clip")}>{panel}</div>
    </div>
  );
}
