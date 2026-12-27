"use client";

import { useEffect, useRef, useState } from "react";
import { ledgerFocus } from "@/components/app/page-header";
import {
  letGo,
  look,
  movedTo,
  opened,
  pressed,
  wayTo,
  type Page,
} from "@/components/public/contents-state";
import { cn } from "@/lib/utils";

/*
 * An article's contents beside its text, from 1024px up (DESIGN.md "公开页 ·
 * Contents"). The entries are plain links to the headings, so the URL, Back, a
 * new tab and the place where Tab goes on are the browser's own, with or without
 * scripts. The script adds the wash behind the section that is being read, holds
 * it on the entry somebody pressed, and makes that one jump a smooth one.
 *
 * Smooth for one press only: `scroll-behavior` in the stylesheet would also draw
 * out Back, and the way down to a section the page was opened with.
 */

/** The keys that move a page; Tab does, to show the link that has the focus now. */
const movingKeys = /^(Arrow(Up|Down|Left|Right)|Page(Up|Down)|Home|End|Tab| )$/;

/** The wash behind one entry, measured in the list. */
type Mark = { entry: number; top: number; height: number; slides: boolean };

export function Contents({
  label,
  entries,
}: {
  label: string;
  entries: readonly { id: string; heading: string }[];
}) {
  const list = useRef<HTMLOListElement>(null);
  // Nothing until the rows have been measured, so nothing slides in on opening.
  const [mark, setMark] = useState<Mark | null>(null);

  useEffect(() => {
    const rows = [...(list.current?.querySelectorAll("a") ?? [])];
    const root = document.documentElement;
    const listeners = new AbortController();
    const { signal } = listeners;
    let reading = opened;

    const measure = (): Page => ({
      height: window.innerHeight,
      scrolled: window.scrollY,
      end: root.scrollHeight - window.innerHeight,
      tops: entries.map(
        ({ id }) =>
          document.getElementById(id)?.getBoundingClientRect().top ?? Infinity,
      ),
    });
    const named = () =>
      entries.findIndex(({ id }) => `#${id}` === window.location.hash);

    function show(slides: boolean) {
      const row = rows[reading.entry];
      const { offsetTop: top, offsetHeight: height } = row;
      setMark((now) =>
        now?.entry === reading.entry && now.top === top && now.height === height
          ? now
          : { entry: reading.entry, top, height, slides },
      );
    }
    function follow(slides: boolean) {
      // In a narrow window the contents are elsewhere, and nothing follows.
      if (!list.current?.offsetParent) return;
      reading = look(reading, measure(), named());
      show(slides);
    }
    function moved() {
      // The press's own way has begun, and keeps its pace without this.
      root.style.removeProperty("scroll-behavior");
      follow(true);
    }

    rows.forEach((row, entry) =>
      row.addEventListener(
        "click",
        (event) => {
          // With a key held down, the link opens somewhere else.
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
            return;
          // The second half of a double click: by now the list may have moved up,
          // and another entry is under the pointer.
          if (event.detail > 1) {
            event.preventDefault();
            return;
          }
          const page = measure();
          reading = pressed(page, entry);
          show(true);
          if (
            wayTo(page, entry) >= 1 &&
            !matchMedia("(prefers-reduced-motion: reduce)").matches
          )
            root.style.setProperty("scroll-behavior", "smooth");
        },
        { signal },
      ),
    );
    window.addEventListener("scroll", moved, { passive: true, signal });
    window.addEventListener("hashchange", () => follow(true), { signal });
    window.addEventListener("resize", () => follow(true), { signal });
    window.addEventListener(
      "popstate",
      () => (reading = movedTo(reading, named())),
      { signal },
    );
    for (const sign of ["wheel", "touchmove", "keydown"])
      window.addEventListener(
        sign,
        (event) => {
          if (!(event instanceof KeyboardEvent) || movingKeys.test(event.key))
            reading = letGo(reading);
        },
        { capture: true, passive: true, signal },
      );
    // Tells the rows' size when it starts, and again when a font, the window or
    // a translation of the page changes it.
    const sizes = new ResizeObserver(() => follow(false));
    rows.forEach((row) => sizes.observe(row));

    return () => {
      listeners.abort();
      sizes.disconnect();
      root.style.removeProperty("scroll-behavior");
    };
  }, [entries]);

  return (
    <nav aria-label={label} className="relative -mx-3 mt-[18px]">
      {mark ? (
        <span
          aria-hidden="true"
          className={cn(
            "absolute inset-x-0 top-0 rounded-lg bg-hover-wash",
            mark.slides &&
              "transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)]",
          )}
          style={{
            height: mark.height,
            transform: `translateY(${mark.top}px)`,
          }}
        />
      ) : null}
      <ol ref={list} className="relative grid gap-px">
        {entries.map(({ id, heading }, entry) => (
          <li key={id}>
            <a
              href={`#${id}`}
              aria-current={mark?.entry === entry ? "location" : undefined}
              className={cn(
                "block rounded-lg px-3 py-[7px] hover:text-foreground aria-[current=location]:text-foreground",
                ledgerFocus,
              )}
            >
              {heading}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
