"use client";

import * as React from "react";
import { Button as ButtonPrimitive } from "@ui-sdk/react/button";
import type { VariantProps } from "class-variance-authority";

import { buttonVariants } from "@/components/ui/button-variants";
import { useHeirs, useHeldFocus, type Heirs } from "@/components/ui/held-focus";
import { Name, Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * `render` draws the button as another element when needed; for navigation
 * links prefer `<IntentLink className={buttonVariants(...)} />` so SSR never
 * emits `type="button"` on an anchor. The type is "button" unless the caller
 * says otherwise, so the button that submits a form has to say so.
 *
 * `variant="bare"` is the behaviour alone, for a button DESIGN.md draws for one
 * place only (the sidebar's rows, a sortable header, the sentence's arrow and
 * its links): `className` is its whole look, the focus ring included, and
 * `size` does nothing. An unavailable one still takes the pointer, so its
 * `title` can say why, unless its own classes say otherwise.
 *
 * An icon that comes and goes is written in front of the words, `{busy ?
 * <Spinner /> : null}`: the button gives the words an element of their own.
 *
 * An unavailable one that has the focus from the keyboard keeps it, and does not
 * pale (`held-focus.ts`). `disabled:` in a class means the ones without it,
 * `data-disabled:` every one. A button that goes once it has done its work, or
 * does another thing from then on, names its `heir`, who gets the focus then, and
 * for the second the `task` that a press does now.
 */
function Button({
  className,
  variant,
  size,
  disabled,
  heir,
  task,
  onClick,
  onFocus,
  onBlur,
  onKeyDown,
  onPointerDown,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof ButtonPrimitive>,
  "className" | "onClick" | "children"
> &
  Omit<VariantProps<typeof buttonVariants>, "variant"> & {
    className?: string;
    variant?: VariantProps<typeof buttonVariants>["variant"] | "bare";
    heir?: Heirs;
    task?: string | number | boolean | null;
    onClick?: (event: React.MouseEvent<HTMLElement>) => void;
    children?: React.ReactNode;
  }) {
  const [held, handlers] = useHeldFocus<HTMLButtonElement>(
    // A click leaves all as it was, and on one that stands down it does nothing.
    // Such a one is given the focus only as somebody's heir.
    (element, by) =>
      disabled ||
      by === "key" ||
      (by === "focus" && element.matches(":focus-visible")),
    { onFocus, onBlur, onKeyDown, onPointerDown },
  );
  useHeirs(held, heir, task);
  return (
    <ButtonPrimitive
      data-slot="button"
      disabled={disabled}
      focusableWhenDisabled={held !== null}
      {...handlers}
      className={
        variant === "bare"
          ? className
          : cn(buttonVariants({ variant, size, className }))
      }
      // UI SDK takes over an error thrown here, and a Promise returned from
      // here makes the button busy by itself. Every screen draws its own busy
      // state, so neither is handed on.
      onClick={
        onClick
          ? (event) => {
              try {
                onClick(event);
              } catch (error) {
                reportError(error);
              }
            }
          : undefined
      }
      {...props}
    >
      {ownWords(children)}
    </ButtonPrimitive>
  );
}

/*
 * On a page the browser has translated, nothing can be put in front of a bare
 * text and a bare text cannot change (DESIGN.md "Components · Changing words").
 * So texts side by side are drawn anew together, in an element of their own. The
 * pointer never meets it: what is pressed is the button, also when its words
 * change under the finger.
 */
function ownWords(children: React.ReactNode): React.ReactNode {
  const all: React.ReactNode[] = Array.isArray(children)
    ? children
    : [children];
  const isText = (at: number) =>
    typeof all[at] === "string" || typeof all[at] === "number";
  const drawn: React.ReactNode[] = [];
  for (let from = 0, to = 1; from < all.length; from = to, to += 1) {
    if (!isText(from)) {
      drawn.push(all[from]);
      continue;
    }
    while (isText(to)) to += 1;
    const texts = all.slice(from, to);
    drawn.push(
      texts.join("").trim() ? (
        <Words key={from} className="pointer-events-none">
          {texts}
        </Words>
      ) : (
        texts.join("")
      ),
    );
  }
  return drawn.length === 1 ? drawn[0] : drawn;
}

/*
 * A bare button that is only an icon, and whose name or hint changes, or that
 * comes by itself. The browser translates the words of an attribute only when
 * their element comes, and together with a text, so here they are texts in the
 * button, and what the pointer finds is the `title` of a layer that covers it.
 * With other words that layer is another one, while the button stays, and keeps
 * the focus. The layer takes the button's size and is placed by its flex box, so
 * the button needs a size of its own and no padding. It is not `relative`: that
 * redraws the edges of an icon that stands between two pixels.
 */
function IconButton({
  name,
  hint,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof Button>,
  "variant" | "size" | "aria-label" | "title"
> & { name: string; hint?: string }) {
  const id = React.useId();
  return (
    <Button
      variant="bare"
      aria-labelledby={id}
      aria-describedby={hint ? `${id}-hint` : undefined}
      {...props}
    >
      {children}
      <span
        key={`${name}|${hint}`}
        aria-hidden="true"
        title={hint}
        className="absolute size-[inherit] rounded-[inherit]"
      >
        <Name id={id}>{name}</Name>
        {hint ? <Name id={`${id}-hint`}>{hint}</Name> : null}
      </span>
    </Button>
  );
}

export { Button, buttonVariants, IconButton };
