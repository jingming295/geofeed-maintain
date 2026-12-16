"use client";

import {
  Select,
  SelectContent,
  SelectEmpty,
  SelectInput,
  SelectItem,
  SelectItemIndicator,
  SelectList,
  SelectTrigger,
} from "@ui-sdk/react/select";
import { Check, ChevronDown, Search } from "lucide-react";
import { searchScore } from "@/lib/client/option-search";
import { cn } from "@/lib/utils";

export type SelectOption = {
  value: string;
  label: string;
  /**
   * A word that qualifies the option, such as "retired" (epic 10, story 3).
   * It is drawn after the label as its own `ink-secondary` 12px element that
   * never shrinks, so a label too long for the field is cut, never the mark.
   */
  mark?: string;
};

// The mark beside a label. The dot is only visual; a screen reader hears the
// label and then the word.
function OptionMark({ mark }: { mark: string }) {
  return (
    <>
      {" "}
      <span className="shrink-0 text-[12px] text-muted-foreground">
        <span aria-hidden="true">· </span>
        {mark}
      </span>
    </>
  );
}

// The list needs a value for every row; "" is this field's "none" option.
const NONE = "__none__";

// Past this many rows the list is searched rather than scrolled.
const SEARCH_FROM = 8;

// The search reads a row's code and its name: "HK" and "hong" both find it.
const matches = (row: { value: string; label: string }, query: string) =>
  searchScore(`${row.value} ${row.label}`, query);

/*
 * The Ledger's select, in place of the browser's native dropdown: a white
 * surface of its own, the list keyboard-navigable and, when long, searchable.
 * `placeholder` is the empty choice, so a level can always be cleared. Choosing
 * the row that is already selected only closes the list: it is not a change, so
 * `onChange` never fires with the value the field already holds. It opens by
 * fading, never by growing. Not modal: the page scrolls while the list is open,
 * and a press beside it closes it and still reaches what was pressed. The list
 * is drawn beside the trigger, in the browser's top layer, so the wrapper keeps
 * both away from the caller's `space-y-*`.
 */
export function SelectField({
  id,
  value,
  onChange,
  options,
  placeholder,
  disabled = false,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder: string;
  disabled?: boolean;
}) {
  const searchable = options.length > SEARCH_FROM;
  const selected = options.find((option) => option.value === value);
  const rows: SelectOption[] = [
    { value: NONE, label: placeholder },
    ...options,
  ];

  return (
    <div className="relative w-full min-w-0">
      <Select
        value={value || NONE}
        onValueChange={(next, details) => {
          // Only a row chosen in the open list is a change. Typing on the
          // closed field, a form reset or the browser's autofill is not: a
          // cascade clears the levels below on every change, and a stored
          // retired code once cleared is never offered again. Autofill calls
          // itself an "item-press" too, but only a real one carries its event.
          if (details.reason !== "item-press" || !details.event)
            details.cancel();
          else onChange(next === NONE || next === null ? "" : next);
        }}
        onOpenChange={(_, details) => {
          // Another window taking over keeps the list, its search and its place.
          if (details.reason === "window-blur") details.cancel();
        }}
        items={rows}
        filter={matches}
        loop={false}
        modal={false}
        disabled={disabled}
        autoComplete="off"
      >
        <SelectTrigger
          id={id}
          onKeyDown={(event) => {
            // Typing on the closed field would look a row up by itself, and the
            // next Space would go on with that search instead of opening.
            if (
              event.key.length === 1 &&
              event.key !== " " &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey
            )
              event.preventDefault();
          }}
          className={cn(
            "border-input flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border bg-card px-2.5 text-left text-[13px] transition-[background-color,border-color,box-shadow] duration-[120ms] outline-none hover:bg-hover-wash",
            "focus-visible:border-primary focus-visible:shadow-[0_0_0_1px_var(--primary),0_0_0_4px_var(--accent-soft)]",
            "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
          )}
        >
          <span className="flex min-w-0 items-baseline gap-1">
            <span
              className={cn(
                "min-w-0 truncate",
                !selected && "text-ink-tertiary",
              )}
            >
              {selected?.label ?? placeholder}
            </span>
            {selected?.mark ? <OptionMark mark={selected.mark} /> : null}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </SelectTrigger>
        <SelectContent
          align="start"
          sideOffset={4}
          collisionPadding={12}
          // The list takes the keys straight away, after a tap too: the search
          // box when there is one, otherwise the row it opens on.
          initialFocus={searchable ? "input" : undefined}
          className="ledger-settle w-[max(var(--anchor-width),220px)] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-[12px] border-0 bg-popover p-0 text-popover-foreground shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_12px_32px_-12px_rgba(0,0,0,0.28)] outline-none"
        >
          {searchable ? (
            <div className="flex h-9 items-center gap-2 border-b border-border px-3">
              <Search
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <SelectInput
                aria-label="Search"
                placeholder="Search"
                className="h-full w-full bg-transparent text-[13px] outline-none placeholder:text-ink-tertiary"
              />
            </div>
          ) : null}
          {searchable ? (
            // A live region: always there, and taking no room until it speaks.
            <SelectEmpty className="text-[12.5px] text-muted-foreground data-empty:px-3 data-empty:pt-4 data-empty:pb-2">
              No matches.
            </SelectEmpty>
          ) : null}
          <SelectList className="max-h-[264px] scroll-py-1 overflow-y-auto overscroll-contain p-1">
            {({ items }) =>
              (items as SelectOption[]).map((row) => (
                <SelectItem
                  key={row.value}
                  value={row.value}
                  label={row.label}
                  className={cn(
                    "flex h-8 cursor-default items-center justify-between gap-2 rounded-md px-2 text-[13px] outline-none select-none data-highlighted:bg-hover-wash",
                    row.value === NONE && "text-muted-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-baseline gap-1">
                    <span className="min-w-0 truncate">{row.label}</span>
                    {row.mark ? <OptionMark mark={row.mark} /> : null}
                  </span>
                  {row.value === NONE ? null : (
                    <SelectItemIndicator>
                      <Check
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-primary"
                      />
                    </SelectItemIndicator>
                  )}
                </SelectItem>
              ))
            }
          </SelectList>
        </SelectContent>
      </Select>
    </div>
  );
}
