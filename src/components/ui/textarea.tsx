"use client";

import * as React from "react";
import { Textarea as TextareaPrimitive } from "@ui-sdk/react/textarea";

import { cn } from "@/lib/utils";

/*
 * Text over several lines. The app has one such box, the authenticator's setup
 * link on `/identity/mfa`, so its look is this component's: a mono value to
 * read and copy, broken wherever it has to be. Focused, it is ringed as an
 * Input is.
 */
function Textarea({
  className,
  ...props
}: Omit<React.ComponentProps<typeof TextareaPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <TextareaPrimitive
      data-slot="textarea"
      className={cn(
        "min-h-24 w-full break-all rounded-lg border border-border bg-card p-2 font-mono text-[11.5px] transition-[box-shadow,border-color] duration-150 outline-none",
        "focus-visible:border-primary focus-visible:shadow-[0_0_0_1px_var(--primary),0_0_0_4px_var(--accent-soft)]",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
