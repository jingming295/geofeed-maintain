"use client";

import * as React from "react";
import {
  CheckboxIndicator,
  Checkbox as CheckboxPrimitive,
} from "@ui-sdk/react/checkbox";
import { CheckIcon, MinusIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/*
 * One look everywhere (the dictionary page, and the recovery codes at sign-in
 * and on `/identity/mfa`). The edge is ink-secondary, not the hairline, so an
 * unticked box stands at least 3:1 against the ground it is on, the sunken one
 * included (WCAG 2.2 non-text contrast). A form's hidden checkbox comes with it,
 * placed absolutely: what holds the box, a label or a row, is `relative`.
 */
function Checkbox({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof CheckboxPrimitive>,
  "className" | "children"
> & {
  className?: string;
}) {
  return (
    <CheckboxPrimitive
      data-slot="checkbox"
      className={cn(
        "peer border-muted-foreground dark:bg-input/30 data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary data-checked:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground dark:data-indeterminate:bg-primary data-indeterminate:border-primary focus-visible:border-ring focus-visible:ring-ring aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive size-4 shrink-0 rounded-[4px] border shadow-xs transition-shadow outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <CheckboxIndicator
        data-slot="checkbox-indicator"
        className="flex items-center justify-center text-current transition-none"
      >
        {props.checked === "indeterminate" ? (
          <MinusIcon aria-hidden="true" className="size-3.5" />
        ) : (
          <CheckIcon aria-hidden="true" className="size-3.5" />
        )}
      </CheckboxIndicator>
    </CheckboxPrimitive>
  );
}

export { Checkbox };
