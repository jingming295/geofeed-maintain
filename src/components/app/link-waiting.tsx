"use client";

import { useLinkStatus } from "next/link";

/**
 * Goes inside a link: a mark while the page it leads to is on its way, for the
 * CSS around it to answer (`has-[[data-waiting]]`). Nobody sees or hears it.
 */
export function LinkWaiting() {
  const { pending } = useLinkStatus();
  return pending ? <span data-waiting="" hidden /> : null;
}
