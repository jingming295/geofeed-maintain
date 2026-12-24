"use client";

import * as React from "react";
import { Button as ButtonPrimitive } from "@ui-sdk/react/button";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-[12.5px] font-medium transition-[background-color,border-color,box-shadow,color] duration-150 disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive dark:bg-destructive/60",
        outline:
          "border border-border bg-card text-foreground hover:bg-hover-wash",
        secondary:
          "border border-border bg-secondary text-secondary-foreground shadow-xs hover:bg-muted",
        ghost: "hover:bg-hover-wash",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8 px-3 py-1.5 has-[>svg]:px-2.5",
        sm: "h-7 rounded-md gap-1.5 px-2.5 text-[12px] has-[>svg]:px-2",
        lg: "h-9 rounded-lg px-5 has-[>svg]:px-4",
        icon: "size-8",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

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
