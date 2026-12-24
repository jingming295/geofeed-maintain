"use client";

import * as React from "react";
import {
  SegmentedControl as SegmentedControlPrimitive,
  SegmentedControlItem as SegmentedControlItemPrimitive,
} from "@ui-sdk/react/segmented-control";

import { cn } from "@/lib/utils";

/*
 * A few choices in one track, the chosen one on a white thumb: the sidebar's
 * Theme, the Overview's Strip order and the Settings page's Encryption.
 *
 *   <SegmentedControl value={order} onValueChange={choose} aria-label="…">
 *     <SegmentedControlThumb at={0} />
 *     <SegmentedControlItem value="address" className="h-[22px]">Address</SegmentedControlItem>
 *     <SegmentedControlItem value="location" className="h-[22px]">Location</SegmentedControlItem>
 *   </SegmentedControl>
 *
 * UI SDK gives it the behaviour: a radio group with one tab stop, on the chosen
 * item, whose arrow keys move to the next one, choose it and focus it, past the
 * ends too. `onValueChange` runs for another choice only, never for the one that
 * is already made.
 *
 * The track (`toggle-track`) is hover-wash in light mode and a groove darker
 * than the page in dark mode, so the thumb stands up in both. Every item is as
 * wide as the widest one, so the thumb is one item wide. It is drawn here and
 * not by UI SDK's `SegmentedControlIndicator`, which has no place until scripts
 * have measured the items and would arrive late on every page: this one is in
 * its place in the server's HTML.
 */
function SegmentedControl<T extends string>({
  className,
  onValueChange,
  ...props
}: Omit<
  React.ComponentProps<typeof SegmentedControlPrimitive<T>>,
  "className" | "onValueChange"
> & {
  className?: string;
  onValueChange?: (value: T) => void;
}) {
  return (
    <SegmentedControlPrimitive
      data-slot="segmented-control"
      className={cn(
        "relative inline-grid shrink-0 auto-cols-fr grid-flow-col rounded-md bg-toggle-track p-0.5",
        className,
      )}
      onValueChange={(value: T | null) => {
        if (value !== null) onValueChange?.(value);
      }}
      {...props}
    />
  );
}

/** Lies in the first item's cell and slides to the one `at` names. */
function SegmentedControlThumb({
  at,
  className,
  style,
  ...props
}: React.ComponentProps<"span"> & {
  /** The chosen item's place, from 0: a number, or a CSS variable with one. */
  at: number | string;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="segmented-control-thumb"
      className={cn(
        "absolute inset-0 [grid-area:1/1/2/2] rounded-sm bg-card shadow-control transition-transform duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none",
        className,
      )}
      style={{ transform: `translateX(calc(${at} * 100%))`, ...style }}
      {...props}
    />
  );
}

// DESIGN.md "Components · Button": the qualified focus indicator.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

/** One choice: a word, or an icon that brings its own name. */
function SegmentedControlItem({
  className,
  onKeyDown,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof SegmentedControlItemPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children: React.ReactNode;
}) {
  const word = typeof children === "string";
  return (
    <SegmentedControlItemPrimitive
      data-slot="segmented-control-item"
      className={cn(
        "relative inline-flex items-center justify-center rounded-sm text-muted-foreground transition-colors duration-[120ms] hover:text-foreground disabled:pointer-events-none disabled:opacity-50 data-checked:text-foreground",
        word && "whitespace-nowrap px-2.5 text-[12px] data-checked:font-medium",
        focusRing,
        className,
      )}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || event.key !== "Enter") return;
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        // Enter chooses, like Space. Left to UI SDK it would submit the form
        // around the control instead, as Enter on a native radio does.
        event.preventDefault();
        if (!event.repeat) event.currentTarget.click();
      }}
      {...props}
    >
      {word ? (
        // The hidden 500-weight copy holds the width the word takes when it is
        // chosen, so nothing moves with the weight.
        <span className="grid">
          <span
            aria-hidden="true"
            className="invisible col-start-1 row-start-1 font-medium"
          >
            {children}
          </span>
          <span className="col-start-1 row-start-1">{children}</span>
        </span>
      ) : (
        children
      )}
    </SegmentedControlItemPrimitive>
  );
}

export { SegmentedControl, SegmentedControlItem, SegmentedControlThumb };
