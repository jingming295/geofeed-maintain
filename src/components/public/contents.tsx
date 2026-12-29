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

/** Fallback window after a TOC click if neither `scroll` nor double-rAF fires. */
export const smoothFallbackMs = 150;

/** The wash behind one entry, measured in the list. */
export type ContentsMark = {
  entry: number;
  top: number;
  height: number;
  slides: boolean;
};

export type ContentsClickEvent = {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  detail: number;
  preventDefault(): void;
};

export type ContentsRow = {
  offsetTop: number;
  offsetHeight: number;
  addEventListener(
    type: "click",
    listener: (event: ContentsClickEvent) => void,
    options?: { signal?: AbortSignal },
  ): void;
};

export type ContentsEventTarget = {
  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: { capture?: boolean; passive?: boolean; signal?: AbortSignal },
  ): void;
};

export type ContentsEnvironment = {
  entries: readonly { id: string }[];
  rows: readonly ContentsRow[];
  isVisible: () => boolean;
  containsTarget: (target: unknown) => boolean;
  measure: () => Page;
  hash: () => string;
  prefersReducedMotion: () => boolean;
  setScrollBehavior: (value: "smooth" | null) => void;
  events: ContentsEventTarget;
  observeRows: (onResize: () => void) => () => void;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
  scheduleTimeout: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  cancelTimeout: (id: ReturnType<typeof setTimeout>) => void;
  onMark: (update: (now: ContentsMark | null) => ContentsMark | null) => void;
};

/**
 * Wires TOC click, scroll, history, resize and smooth-scroll cleanup lifecycles
 * against an injectable environment so both the React component and deterministic
 * client tests exercise the exact same code.
 */
export function connectContents(env: ContentsEnvironment): () => void {
  const listeners = new AbortController();
  const { signal } = listeners;
  let reading = opened;
  let smooth = false;
  let expectOwnPopstate = false;
  let frameId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  function cancelSmoothTimers() {
    if (frameId !== null) {
      env.cancelFrame(frameId);
      frameId = null;
    }
    if (timeoutId !== null) {
      env.cancelTimeout(timeoutId);
      timeoutId = null;
    }
  }

  function clearSmooth() {
    cancelSmoothTimers();
    expectOwnPopstate = false;
    if (!smooth) return;
    smooth = false;
    env.setScrollBehavior(null);
  }

  function armSmooth(hashWillChange: boolean) {
    cancelSmoothTimers();
    smooth = true;
    expectOwnPopstate = hashWillChange;
    env.setScrollBehavior("smooth");
    // If the browser dispatches no `scroll` event (for instance 1–2px zoom
    // rounding or already against the page end), clear `scroll-behavior` after
    // two animation frames or a 150ms fallback so later Back/anchor jumps stay
    // instant.
    timeoutId = env.scheduleTimeout(clearSmooth, smoothFallbackMs);
    frameId = env.requestFrame(() => {
      frameId = env.requestFrame(() => {
        frameId = null;
        clearSmooth();
      });
    });
  }

  const named = () => {
    const hash = env.hash();
    return env.entries.findIndex(({ id }) => `#${id}` === hash);
  };

  function show(slides: boolean) {
    const row = env.rows[reading.entry];
    if (!row) {
      env.onMark((now) => (now === null ? now : null));
      return;
    }
    const { offsetTop: top, offsetHeight: height } = row;
    env.onMark((now) =>
      now?.entry === reading.entry && now.top === top && now.height === height
        ? now
        : { entry: reading.entry, top, height, slides },
    );
  }

  function follow(slides: boolean) {
    // In a narrow window the contents are elsewhere, and nothing follows.
    if (!env.isVisible()) return;
    reading = look(reading, env.measure(), named());
    show(slides);
  }

  function moved() {
    // The press's own way has begun, and keeps its pace without this.
    clearSmooth();
    follow(true);
  }

  env.rows.forEach((row, entry) =>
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
        const page = env.measure();
        reading = pressed(page, entry);
        show(true);
        if (wayTo(page, entry) >= 1 && !env.prefersReducedMotion()) {
          const id = env.entries[entry]?.id;
          armSmooth(id !== undefined && env.hash() !== `#${id}`);
        } else {
          clearSmooth();
        }
      },
      { signal },
    ),
  );

  env.events.addEventListener("scroll", moved, { passive: true, signal });
  env.events.addEventListener("hashchange", () => follow(true), { signal });
  env.events.addEventListener("resize", () => follow(true), { signal });
  env.events.addEventListener(
    "popstate",
    () => {
      const next = movedTo(reading, named());
      // Same-document fragment navigation from a TOC click fires `popstate`
      // before scrolling to the heading; keep smooth for that single own event
      // and clear it immediately for Back, Forward, or any other history jump.
      const own = expectOwnPopstate && next === reading;
      expectOwnPopstate = false;
      if (!own) clearSmooth();
      reading = next;
    },
    { signal },
  );
  env.events.addEventListener(
    "click",
    (event) => {
      const target =
        event && typeof event === "object" && "target" in event
          ? event.target
          : null;
      if (!env.containsTarget(target)) clearSmooth();
    },
    { capture: true, passive: true, signal },
  );
  for (const sign of ["wheel", "touchmove", "keydown"] as const)
    env.events.addEventListener(
      sign,
      (event) => {
        const key =
          event && typeof event === "object" && "key" in event
            ? String(event.key)
            : "";
        if (sign !== "keydown" || movingKeys.test(key)) {
          clearSmooth();
          reading = letGo(reading);
        }
      },
      { capture: true, passive: true, signal },
    );

  // Tells the rows' size when it starts, and again when a font, the window or
  // a translation of the page changes it.
  const stopObserving = env.observeRows(() => follow(false));

  return () => {
    listeners.abort();
    stopObserving();
    clearSmooth();
  };
}

export function Contents({
  label,
  entries,
}: {
  label: string;
  entries: readonly { id: string; heading: string }[];
}) {
  const list = useRef<HTMLOListElement>(null);
  // Nothing until the rows have been measured, so nothing slides in on opening.
  const [mark, setMark] = useState<ContentsMark | null>(null);

  useEffect(() => {
    const rows = [...(list.current?.querySelectorAll("a") ?? [])];
    const root = document.documentElement;
    return connectContents({
      entries,
      rows,
      isVisible: () => Boolean(list.current?.offsetParent),
      containsTarget: (target) =>
        target instanceof Node && Boolean(list.current?.contains(target)),
      measure: () => ({
        height: window.innerHeight,
        scrolled: window.scrollY,
        end: root.scrollHeight - window.innerHeight,
        tops: entries.map(
          ({ id }) =>
            document.getElementById(id)?.getBoundingClientRect().top ??
            Infinity,
        ),
      }),
      hash: () => window.location.hash,
      prefersReducedMotion: () =>
        matchMedia("(prefers-reduced-motion: reduce)").matches,
      setScrollBehavior: (value) => {
        if (value) root.style.setProperty("scroll-behavior", value);
        else root.style.removeProperty("scroll-behavior");
      },
      events: window,
      observeRows: (onResize) => {
        const sizes = new ResizeObserver(onResize);
        rows.forEach((row) => sizes.observe(row));
        return () => sizes.disconnect();
      },
      requestFrame: (cb) => window.requestAnimationFrame(cb),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      scheduleTimeout: (cb, ms) => setTimeout(cb, ms),
      cancelTimeout: (id) => clearTimeout(id),
      onMark: setMark,
    });
  }, [entries]);

  return (
    <nav aria-label={label} className="relative -mx-3 mt-[18px]">
      {mark && entries.length > 0 ? (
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
