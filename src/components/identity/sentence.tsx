"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { AlertCircle, ArrowRight, Eye, EyeOff, Loader2 } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * The account screens' form language (DESIGN.md "账号页框架"): the form is one
 * sentence, its blanks are the fields, and an arrow finishes it — "Sign in as
 * ___ with ___ →". Fields stay real labelled inputs: the labels are for screen
 * readers because the sentence already says the same thing to the eye.
 */

// DESIGN.md "Components · Button": the qualified focus indicator.
export const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

// Past this the field scrolls: a long value must not push the arrow off a phone.
const maxGrow = 26;

type BlankProps = ComponentProps<typeof Input> & {
  label: string;
  id: string;
  size: number;
};

// Starts at the size of its placeholder, then grows with what is typed so the
// sentence keeps reading as a sentence.
function Blank({ label, id, size, className, onChange, ...props }: BlankProps) {
  const [typed, setTyped] = useState(0);
  return (
    <>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Input
        id={id}
        variant="bare"
        size={Math.min(Math.max(size, typed + 1), maxGrow)}
        onChange={(event) => {
          setTyped(event.currentTarget.value.length);
          onChange?.(event);
        }}
        className={cn(
          "sentence-blank max-w-full min-w-[5ch] rounded-none border-0 border-b-2 border-input bg-transparent px-0.5 outline-none transition-colors duration-[120ms] placeholder:text-ink-tertiary focus:border-primary",
          className,
        )}
        {...props}
      />
    </>
  );
}

export function SentenceInput(props: BlankProps) {
  return <Blank {...props} />;
}

export function SentencePassword({
  id,
  label,
  size,
  ...props
}: Omit<BlankProps, "type">) {
  const [shown, setShown] = useState(false);
  return (
    <span className="relative inline-block min-w-0 max-w-full">
      <Blank
        id={id}
        label={label}
        size={size}
        type={shown ? "text" : "password"}
        className="pr-8"
        {...props}
      />
      <IconButton
        onClick={() => setShown((value) => !value)}
        name={shown ? "Hide password" : "Show password"}
        className={cn(
          "absolute right-0.5 top-1/2 flex size-6 shift-middle items-center justify-center rounded-md text-ink-tertiary transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground",
          focusRing,
        )}
      >
        {shown ? (
          <EyeOff aria-hidden="true" className="size-3.5" />
        ) : (
          <Eye aria-hidden="true" className="size-3.5" />
        )}
      </IconButton>
    </span>
  );
}

/** The words between the blanks. */
export function SentenceWords({ children }: { children: ReactNode }) {
  return <Words className="text-muted-foreground">{children}</Words>;
}

/**
 * Words, blank and arrow that wrap as one, so no word is left behind a line. With
 * a blank among them they are a row, in which the blank alone gives way: it stops
 * growing once the arrow is at the page's margin. A row draws no plain space
 * between its pieces, so the one after a word is a no-break space.
 */
export function SentenceGroup({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block max-w-full whitespace-nowrap has-[input]:inline-flex has-[input]:items-baseline">
      {children}
    </span>
  );
}

/** The arrow that finishes the sentence: the form's one primary action. */
export function SentenceSubmit({
  label,
  busy,
  busyLabel,
  disabled,
}: {
  label: string;
  busy: boolean;
  busyLabel: string;
  disabled?: boolean;
}) {
  // In a span of its own it keeps its height on the line in a row too.
  return (
    <span>
      <IconButton
        type="submit"
        disabled={busy || disabled}
        name={busy ? busyLabel : label}
        hint={label}
        aria-busy={busy}
        className={cn(
          "ml-2 inline-flex size-9 items-center justify-center rounded-lg bg-primary align-middle text-primary-foreground transition-colors duration-[120ms] hover:bg-primary-hover active:bg-primary-pressed disabled:cursor-default disabled:opacity-60 md:size-11 2xl:size-[52px]",
          focusRing,
        )}
      >
        {busy ? (
          <Loader2
            aria-hidden="true"
            className="size-4 animate-spin md:size-5"
          />
        ) : (
          <ArrowRight aria-hidden="true" className="size-4 md:size-5" />
        )}
      </IconButton>
    </span>
  );
}

export const sentenceText =
  "m-0 text-[27px] font-medium leading-[1.55] tracking-[-0.025em] md:text-[38px] 2xl:text-[46px]";

export function SentenceError({ children }: { children: string }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="mt-5 flex items-start gap-1.5 text-[13px] leading-[1.5] text-destructive md:justify-center"
    >
      <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <Words>{children}</Words>
    </p>
  );
}

/** The quiet line under a sentence: what comes next, and the other routes. */
export const sentenceNote =
  "mt-6 text-[13px] leading-[1.5] text-muted-foreground";

export const sentenceLink = cn(
  "rounded-sm text-[12px] text-muted-foreground underline-offset-[3px] transition-colors duration-[120ms] hover:text-foreground hover:underline",
  focusRing,
);
