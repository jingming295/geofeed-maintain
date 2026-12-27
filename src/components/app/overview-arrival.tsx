"use client";

import { Suspense, useState, type ReactNode } from "react";

/*
 * How the Overview's body comes onto the page: together with it, or after it,
 * behind "Loading overview…", when its data is `late`. Which of the two is
 * settled when the view opens and holds until it is left. The server times every
 * answer anew, the refresh after a sync, a publish or a restore as well, and
 * another draft. Drawn the other way than before, the same body would be a new
 * one to React: the line a sync has just answered with, the focus and the place
 * on the page would go with the old one. As long as the way stays the same,
 * React leaves everything where it is until the new answer is complete, however
 * long that takes, and then changes it in place.
 *
 * In time, the body stands outside any Suspense boundary, because a new boundary
 * always commits its fallback first, however ready its content is.
 *
 * Late, it rises in by an animation of its own (`ledger-arrive`), not by React's
 * `ViewTransition`: on a page opened by its address that one takes a picture of
 * the whole page, and Chrome, Edge and Safari let no press through to what is in
 * the picture, the sidebar's links included.
 */
export function OverviewArrival({
  late,
  children,
}: {
  late: boolean;
  children: ReactNode;
}) {
  const [behindLine] = useState(late);
  if (!behindLine) return children;
  return (
    <Suspense
      fallback={
        <p aria-busy="true" className="text-[13px] text-muted-foreground">
          Loading overview…
        </p>
      }
    >
      <div className="ledger-arrive">{children}</div>
    </Suspense>
  );
}
