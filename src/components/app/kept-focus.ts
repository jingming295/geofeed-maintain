import { useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/*
 * What is drawn anew when its words change (DESIGN.md "Components · Changing
 * words") is another element, and the focus would go with the old one: a link in
 * the page's sentence, an input with another placeholder. With this ref on it,
 * the one that takes its place on the same page takes the focus too.
 */

/** The page whose focused element is going, while the drawing it goes in lasts. */
let left: string | null = null;

export function useKeptFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const page = usePathname();
  useLayoutEffect(() => {
    const element = ref.current;
    if (left === page) element?.focus({ preventScroll: true });
    return () => {
      if (!element || element !== document.activeElement) return;
      left = page;
      queueMicrotask(() => {
        left = null;
      });
    };
  }, [page]);
  return ref;
}
