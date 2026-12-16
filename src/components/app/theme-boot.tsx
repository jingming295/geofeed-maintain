"use client";

import { useLayoutEffect } from "react";
import { THEME_KEY, bootTheme } from "@/lib/client/theme";

/*
 * The theme (`lib/client/theme.ts`) on a page that React draws whole in the
 * browser, root layout included. That clears the attributes of <html>, and a
 * <script> that React creates never runs. It happens twice:
 *   - a page that ends in `notFound()` before anything was sent is answered
 *     with Next's empty document, so the head script has not run at all;
 *   - an extension or a translator changed the page's markup before React took
 *     it over, so React throws the markup away and draws the page again.
 * On every other page this writes what the head script has already written.
 *
 * A layout effect: after that commit and before the paint.
 */
export function ThemeBoot() {
  useLayoutEffect(() => bootTheme(THEME_KEY), []);
  return null;
}
