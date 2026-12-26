"use client";

import type { MouseEvent } from "react";
import Link from "next/link";
import { useKeptFocus } from "@/components/app/kept-focus";
import { draftLink } from "@/components/app/page-header";

/*
 * The sentence tail's jump (story 8.6; EXPERIENCE · Interaction Primitives,
 * "One draft is waiting."): a real link to `#pending` — so it works without
 * script too — that on activation scrolls smoothly to the Pending diff card,
 * flashes its inner frame once with the draft colour, and moves focus to the
 * target (it carries `tabindex="-1"` on the page). Under
 * prefers-reduced-motion the scroll is instant and the frame mark is
 * persistent instead of a flash, per the motion discipline's rule that a
 * flash-class signal becomes a static marker.
 *
 * The classes live here rather than in the RSC card because only this
 * component knows when they fire; the card just owns the target id.
 */

const flashCss = `
@keyframes ledger-draft-flash { from { opacity: 1 } to { opacity: 0 } }
.ledger-flash-frame { position: relative; }
.ledger-flash-frame::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 10;
  border-radius: 12px;
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--draft) 45%, transparent);
  animation: ledger-draft-flash 1600ms ease-out forwards;
  pointer-events: none;
}
.ledger-flash-frame-static { position: relative; }
.ledger-flash-frame-static::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 10;
  border-radius: 12px;
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--draft) 45%, transparent);
  pointer-events: none;
}
@media (prefers-reduced-motion: reduce) {
  .ledger-flash-frame::after { animation: none; }
}
`;

/**
 * The sentence's tail on a page outside the Overview: the jump back to the one
 * place a draft can be published.
 */
export function DraftTail({ href, text }: { href: string; text: string }) {
  const link = useKeptFocus<HTMLAnchorElement>();
  return (
    <Link ref={link} href={href} className={draftLink}>
      {text}
    </Link>
  );
}

export function DraftWaitingLink({ count }: { count: number }) {
  const link = useKeptFocus<HTMLAnchorElement>();
  const jump = (event: MouseEvent<HTMLAnchorElement>) => {
    // Modified or non-primary clicks are the browser's (new tab, window,
    // shortcut download…): leave them their native meaning.
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    )
      return;
    event.preventDefault();
    const target = document.getElementById("pending");
    if (!target) return;
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    target.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "start",
    });
    // Restart the frame on every click: remove, force a reflow, re-add. The
    // static class is the reduced-motion stand-in and may simply persist.
    target.classList.remove("ledger-flash-frame", "ledger-flash-frame-static");
    void target.offsetWidth;
    target.classList.add(
      reduced ? "ledger-flash-frame-static" : "ledger-flash-frame",
    );
    target.focus({ preventScroll: true });
  };

  return (
    <>
      {/* `precedence` makes React 19 hoist this into <head> — a style tag
          inside the sentence's <h1> would pollute its text and name. */}
      <style href="ledger-draft-flash" precedence="medium">
        {flashCss}
      </style>
      <a ref={link} href="#pending" onClick={jump} className={draftLink}>
        {count === 1 ? "One draft is waiting." : `${count} drafts are waiting.`}
      </a>
    </>
  );
}
