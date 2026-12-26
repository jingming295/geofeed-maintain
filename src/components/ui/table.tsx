"use client";

import * as React from "react"

import { cellWords, Words } from "@/components/ui/words"
import { cn } from "@/lib/utils"

// The wrapper is the table's own box and a size container, so a fixed-width
// table (DESIGN.md · Data table) can rearrange a cell by the width it really
// has — beside an open sidebar or in a half-width column — not the window's.
function Table({ className, ...props }: React.ComponentProps<"table">) {
  return (
    <div
      data-slot="table-container"
      className="@container relative w-full overflow-x-auto"
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-[13px] tabular-nums", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b [&_tr]:hover:bg-transparent [&_th]:h-8 [&_th]:text-[11.5px] [&_th]:font-medium [&_th]:text-muted-foreground", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "bg-muted/50 border-t font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "hover:bg-hover-wash data-[state=selected]:bg-accent border-b transition-colors duration-[120ms]",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-foreground h-10 px-2 first:pl-3 last:pr-3 text-left align-middle font-medium whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-2 py-1.5 first:pl-3 last:pr-3 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

/**
 * A network in a fixed-width column (DESIGN.md · Data table): the only places
 * it may wrap are after a run of colons and after the slash, so a long IPv6
 * network breaks between its groups (`2001:db8:1234:5678:` / `9abc::/80`) and
 * never inside one. Its cell has to allow wrapping (`whitespace-normal`); the
 * break points are `<wbr>`, so the text, a copy of it and a search for it are
 * the CIDR unchanged.
 */
function Cidr({ value }: { value: string }) {
  const parts = value.match(/[^:/]*(?::+|\/)?/g)?.filter(Boolean) ?? [value]
  return (
    <Words className={cellWords}>
      {parts.map((part, index) => (
        <React.Fragment key={index}>
          {index > 0 ? <wbr /> : null}
          {part}
        </React.Fragment>
      ))}
    </Words>
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-sm", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
  Cidr,
}
