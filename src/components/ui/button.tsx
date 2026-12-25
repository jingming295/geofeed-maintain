"use client";

import * as React from "react";
import { Button as ButtonPrimitive } from "@ui-sdk/react/button";
import type { VariantProps } from "class-variance-authority";

import { buttonVariants } from "@/components/ui/button-variants";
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
 */
function Button({
  className,
  variant,
  size,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof ButtonPrimitive>, "className" | "onClick"> &
  Omit<VariantProps<typeof buttonVariants>, "variant"> & {
    className?: string;
    variant?: VariantProps<typeof buttonVariants>["variant"] | "bare";
    onClick?: (event: React.MouseEvent<HTMLElement>) => void;
  }) {
  return (
    <ButtonPrimitive
      data-slot="button"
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
    />
  );
}

export { Button, buttonVariants };
