"use client";

import { ViewTransition } from "react";
import { usePathname } from "next/navigation";

/*
 * The one place a page leaves and enters. Keyed by pathname rather than left to
 * a template: a template only re-mounts when its own segment changes, so
 * /manage/asns -> /manage/locations would not turn at all. The sidebar sets the
 * direction: a link further down its list turns the page up, a link further up
 * turns it back down (see `motionCss` in `app-shell.tsx`); any other link turns
 * without one.
 *
 * One record's tabs share a key: the same page with another panel, not another
 * page. The head stays exactly where it is and only the panel changes.
 *
 * What runs no view transition (a browser load, the back button, which React
 * commits synchronously, a browser without the API) still rises: `.ledger-sheet`
 * always does, except during a turn.
 *
 * It stays written by hand: the turn is React's own `ViewTransition`, a motion
 * between two pages, which no shared component has.
 */
export const sheetKey = (pathname: string): string =>
  /^\/manage\/asns\/[^/]+/.exec(pathname)?.[0] ?? pathname;

export function PageTurn({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <ViewTransition
      key={sheetKey(pathname)}
      enter="turn"
      exit="turn"
      default="none"
    >
      <div className="ledger-sheet">{children}</div>
    </ViewTransition>
  );
}
