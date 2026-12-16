"use client";

import * as React from "react";
import { Label as LabelPrimitive } from "@ui-sdk/react/label";

import { cn } from "@/lib/utils";

function Label({
  className,
  ...props
}: Omit<React.ComponentProps<typeof LabelPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <LabelPrimitive
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-[12.5px] leading-none font-medium select-none group-data-disabled:pointer-events-none group-data-disabled:opacity-50 group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Label };
