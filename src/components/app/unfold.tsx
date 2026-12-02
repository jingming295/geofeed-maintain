"use client";

import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/*
 * How the account page's row panels open and close (DESIGN.md "Components ·
 * Account page", the owner's call of 2026-11-16): a row's form, or
 * Regenerate's new codes, grows from no height while it fades in (200ms) and
 * folds back while it fades out (160ms), so the rows and cards below slide
 * instead of jumping. It is DESIGN.md's second layout-animation exemption,
 * beside the sidebar width, and this wrapper owns it; the one other part of
 * it is a row form's status line, which folds with its closing panel on the
 * same clock (`motionMs`, and CLOSE_MS's 160ms in `row-form.tsx`).
 *
 *   - The panel is a one-row grid whose row runs between 0fr and 1fr: nothing
 *     is measured, and a press mid-motion turns it around from where it is.
 *   - It mounts on open, so `@starting-style` gives the motion its first
 *     frame. While it folds it stays, `inert` (no focus, no typing, no submit,
 *     hidden from assistive tech) and showing what it showed when it closed;
 *     then it leaves the DOM and `onFolded` runs.
 *   - A timer ends each motion, not `transitionend`: under
 *     prefers-reduced-motion the transitions take 0ms (the shell's switch, and
 *     `motion-reduce:` here) and fire none, so the timers take 0ms too.
 *   - It clips only while it moves, and then only vertically: an open panel
 *     never cuts a focus ring, a list inside keeps its own sideways scroll,
 *     and `clip`, unlike `hidden`, leaves focus nothing to scroll.
 */

const OPEN_MS = 200;
const CLOSE_MS = 160;

/** How long a panel takes to open or fold here; 0 under reduced motion. */
export function motionMs(opening: boolean): number {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return 0;
  return opening ? OPEN_MS : CLOSE_MS;
}

export function Unfold({
  open,
  onFolded,
  children,
}: {
  open: boolean;
  /** Runs once the panel has folded and left the DOM. */
  onFolded?: () => void;
  children: ReactNode;
}) {
  // In the DOM from the press that opens it until its fold ends.
  const [present, setPresent] = useState(open);
  // Unfolding or folding: the only time it clips.
  const [moving, setMoving] = useState(open);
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
      setShown(null);
      folded();
    }, motionMs(open));
    return () => clearTimeout(timer);
  }, [open, moving]);

  if (!present) return null;
  const closing = !open;
  return (
    <div
      data-closing={closing || undefined}
      inert={closing}
      className="grid grid-cols-[minmax(0,1fr)] grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.2,0,0,1)] starting:grid-rows-[0fr] starting:opacity-0 data-closing:grid-rows-[0fr] data-closing:opacity-0 data-closing:duration-160 motion-reduce:transition-none"
    >
      <div className={cn("min-h-0", moving && "overflow-y-clip")}>
        {open ? children : shown}
      </div>
    </div>
  );
}
