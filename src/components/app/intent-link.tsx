"use client";

import { useState, type ComponentProps } from "react";
import Link from "next/link";

/*
 * A link that starts fetching its page as soon as the pointer or focus reaches
 * it, so the click lands on something already on its way. Only on intent: every
 * page here reads the database, too much to do for each link merely in view.
 * What it fetches stays valid for `staleTimes.static` (next.config.ts), and a
 * write's `router.refresh()` drops it. A `prefetch` prop says what to do before
 * that intent; a link that appears on every click passes `false`.
 */
export function IntentLink({
  onPointerEnter,
  onFocus,
  prefetch = null,
  ...props
}: ComponentProps<typeof Link>) {
  const [intent, setIntent] = useState(false);
  return (
    <Link
      {...props}
      prefetch={intent ? true : prefetch}
      onPointerEnter={(event) => {
        setIntent(true);
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        setIntent(true);
        onFocus?.(event);
      }}
    />
  );
}
