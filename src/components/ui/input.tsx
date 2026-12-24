"use client";

import * as React from "react";
import { Input as InputPrimitive } from "@ui-sdk/react/input";

import { cn } from "@/lib/utils";

/*
 * `variant="bare"` is the behaviour alone, for the account screens' sentence,
 * whose blanks are a line in the text and no box: `className` is the whole look.
 */
function Input({
  className,
  variant,
  type,
  ...props
}: Omit<React.ComponentProps<typeof InputPrimitive>, "className"> & {
  className?: string;
  variant?: "bare";
}) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={
        variant === "bare"
          ? className
          : cn(
              "file:text-foreground placeholder:text-muted-foreground border-input flex h-8 w-full min-w-0 rounded-lg border bg-card px-2.5 py-1 text-[13px] transition-[color,box-shadow,border-color] duration-150 outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
              "focus-visible:border-primary focus-visible:shadow-[0_0_0_1px_var(--primary),0_0_0_4px_var(--accent-soft)]",
              "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
              className,
            )
      }
      {...props}
    />
  );
}

export { Input };
