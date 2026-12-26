"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { noteText } from "@/components/app/page-header";
import { motionMs, Unfold } from "@/components/app/unfold";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Words, type Blocks } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * Epic 9 story 6: the shell of the account page's row forms (DESIGN.md
 * "Components · Account page"): Change on the Password row, Replace on the
 * Passkey row, Regenerate on the Recovery codes row, Reset on the Two-step row
 * and, since ticket 10, Delete on the Delete account card. Each action keeps
 * its own fields, words, calls and result handling; what they share lives here:
 *
 *   - the toggle on the row: a quiet small button that names its panel
 *     (`aria-expanded`, `aria-controls`) and keeps the hover wash while open;
 *   - the panel under the row, from the value column (the whole row on a
 *     phone), whose form unfolds when it opens and folds away when it closes
 *     (`unfold.tsx`); a folding form is closed already, inert from the press;
 *   - the status line, mounted even while empty, so its first message is
 *     announced, and kept through a page refresh, because the shell stays
 *     mounted; a message appears at once, and folds away with the panel
 *     when the row closes, clearing once the fold is over;
 *   - one submit at a time, the cursor in the first field when the form opens,
 *     and focus back on the next step once a submit is over.
 *
 * `useRowForm` holds that state for the action to read and set; `RowForm`
 * draws it around the action's fields.
 */

/** Where focus goes once the fields stand up again; see `finish`. */
type Refocus = { target?: RefObject<HTMLElement | null> };

export function useRowForm({
  onClose,
}: {
  /** The action's own clean-up when the person closes the row. */
  onClose?: () => void;
} = {}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // Closing the row folds a showing message away with the panel; the text
  // clears once that fold is over (`close`).
  const [fading, setFading] = useState(false);
  const fadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitting = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef<Refocus | null>(null);

  // Opening the form puts the cursor in its first field.
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  useEffect(
    () => () => {
      if (fadeTimer.current) clearTimeout(fadeTimer.current);
    },
    [],
  );

  // A new message or a new submit stops a fold of the old one.
  function stopFading() {
    if (fadeTimer.current) clearTimeout(fadeTimer.current);
    fadeTimer.current = null;
    setFading(false);
  }

  // The fields and buttons stand down while the device and the server answer,
  // which drops keyboard focus. When they stand up again, focus goes where the
  // submit pointed, once this render has put its fields in place.
  useEffect(() => {
    if (busy || !refocus.current) return;
    const { target } = refocus.current;
    refocus.current = null;
    const element = target?.current;
    if (element?.isConnected) {
      element.focus();
      // A field to fix is selected, ready to be typed over.
      if (element instanceof HTMLInputElement) element.select();
      return;
    }
    // The next step: the form's first field, its submit button while a stage
    // hides that field, or the row's toggle once the form has closed. A form
    // still folding away is closed: it is inert, so focus never lands in it.
    (open
      ? [field.current, submitButton.current, toggle.current]
      : [toggle.current]
    )
      .find((next) => next?.isConnected)
      ?.focus();
  }, [busy, open]);

  return {
    panelId,
    open,
    setOpen,
    busy,
    message,
    /** Whether the status line is folding away with the closing row. */
    fading,
    /** Shows a message at once, never folding. */
    setMessage(next: string) {
      stopFading();
      setMessage(next);
    },
    /** The row's toggle. */
    toggle,
    /** The form's first field: the cursor goes there when the form opens. */
    field,
    /** The form's submit button, which `RowForm` draws. */
    submitButton,
    /** Whether a submit is running; another one is dropped meanwhile. */
    running: () => submitting.current,
    /** Opens the form under a clear status line. */
    show() {
      // A message still folding away from the last close keeps folding, and
      // clears when its fold ends; it never drops out mid-fold.
      if (!fadeTimer.current) setMessage("");
      setOpen(true);
    },
    /**
     * Closes the row as the person asked, back on its toggle. A message on
     * the status line folds and fades with the panel, in the same time, and
     * clears once the fold is over, so nothing below jumps first.
     */
    close() {
      setOpen(false);
      stopFading();
      if (message) {
        setFading(true);
        fadeTimer.current = setTimeout(() => {
          fadeTimer.current = null;
          setFading(false);
          setMessage("");
        }, motionMs(false));
      }
      toggle.current?.focus();
      onClose?.();
    },
    /** A submit is on its way: fields stand down, the status line clears. */
    start() {
      submitting.current = true;
      setBusy(true);
      stopFading();
      setMessage("");
    },
    /**
     * The submit is over and the fields stand up again. Focus then goes to
     * `target`, selected if it is a field, ready to be typed over; without a
     * target, or once it has gone, to the next step.
     */
    finish(target?: RefObject<HTMLElement | null>) {
      refocus.current = { target };
      submitting.current = false;
      setBusy(false);
    },
  };
}

export type RowFormState = ReturnType<typeof useRowForm>;

/**
 * The row's toggle and its panel: two `<dd>`s that follow the row's label and
 * value in the Security card's `label | value | action` grid.
 */
export function RowForm({
  form,
  label,
  toggleText,
  destructive = false,
  expanded,
  submitText,
  busyText,
  onSubmit,
  children,
  after,
}: {
  form: RowFormState;
  /** What the action does: the toggle's and the form's accessible name. */
  label: string;
  /** The toggle's word on the row. */
  toggleText: string;
  /** Reset and Delete: the toggle in destructive ink, a destructive submit. */
  destructive?: boolean;
  /** Whether the row counts as open when more than its form opens it. */
  expanded?: boolean;
  /** The submit button's words, and its words while the submit runs. */
  submitText: string;
  busyText: string;
  /** One submit with the form's fields: it calls `start`, then `finish`. */
  onSubmit: (fields: FormData) => Promise<void>;
  /** The action's fields and note, above the buttons. */
  children: Blocks;
  /** What the panel shows under the status line (Regenerate's codes). */
  after?: Blocks;
}) {
  // Taken apart here so the refs only ever reach `ref` (react-hooks/refs).
  const {
    panelId,
    open,
    busy,
    message,
    fading,
    toggle,
    submitButton,
    running,
    show,
    close,
  } = form;
  const shown = expanded ?? open;
  const toggleId = useId();
  return (
    <>
      <dd>
        <Button
          ref={toggle}
          id={toggleId}
          type="button"
          variant="outline"
          size="sm"
          aria-label={label}
          aria-expanded={shown}
          aria-controls={panelId}
          disabled={busy}
          className={cn(
            destructive && "text-destructive hover:text-destructive",
            shown && "bg-hover-wash",
          )}
          onClick={() => (shown ? close() : show())}
        >
          {toggleText}
        </Button>
      </dd>
      <dd id={panelId} className="col-span-full min-w-0 sm:col-start-2">
        <Unfold open={open}>
          <form
            aria-labelledby={toggleId}
            aria-busy={busy}
            onSubmit={(event) => {
              event.preventDefault();
              if (running()) return;
              void onSubmit(new FormData(event.currentTarget));
            }}
            className="mt-3 space-y-3 pb-1"
          >
            {children}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                ref={submitButton}
                type="submit"
                variant={destructive ? "destructive" : "default"}
                disabled={busy}
              >
                {busy ? <Spinner /> : null}
                {busy ? busyText : submitText}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => close()}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Unfold>
        {/* The status line is the same mounted element throughout, so its
            messages are announced. It never animates in: only a folding line
            transitions. When the row closes it folds back and fades with the
            panel, then clears; the 160ms and curve here are `Unfold`'s
            CLOSE_MS and curve, and the timer in `close` takes `motionMs`.
            Under reduced motion it has no transition at all (`transition-none`
            too: the shell's switch would otherwise give it 0.01ms of `all`,
            one stale frame), so it goes in the first frame. */}
        <div
          data-fading={fading || undefined}
          className="grid grid-cols-[minmax(0,1fr)] grid-rows-[1fr] data-fading:grid-rows-[0fr] data-fading:opacity-0 motion-safe:data-fading:transition-[grid-template-rows,opacity] motion-safe:data-fading:duration-160 motion-safe:data-fading:ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none"
        >
          <div className={cn("min-h-0", fading && "overflow-y-clip")}>
            <p
              role="status"
              aria-live="polite"
              className={cn(noteText, "mt-2 empty:sr-only")}
            >
              <Words>{message}</Words>
            </p>
          </div>
        </div>
        {after}
      </dd>
    </>
  );
}
