"use client";

import { useRef, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { Check, ChevronDown, Search } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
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

// cmdk needs a non-empty value for every row; "" is this field's "none" option.
const NONE = "__none__";

// Past this many rows the list is searched rather than scrolled.
const SEARCH_FROM = 8;

/*
 * The Ledger's select, in place of the browser's native dropdown: a white
 * surface of its own, the list keyboard-navigable and, when long, searchable.
 * `placeholder` is the empty choice, so a level can always be cleared. Choosing
 * the row that is already selected only closes the list: it is not a change, so
 * `onChange` never fires with the value the field already holds. It opens by
 * fading, never by growing. Not modal: a modal popover locks page scrolling,
 * which takes the scrollbar away and shifts the page. No select sits in a dialog
 * today; one that does would need its list portalled into the dialog, whose
 * scroll lock would otherwise swallow the wheel.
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
  const [open, setOpen] = useState(false);
  const listRoot = useRef<HTMLDivElement | null>(null);
  const searchable = options.length > SEARCH_FROM;
  const selected = options.find((option) => option.value === value);
  const rows = [{ value: "", label: placeholder }, ...options];

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={`${id}-list`}
          disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setOpen(true);
            }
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
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          collisionPadding={12}
          onOpenAutoFocus={(event) => {
            // The list takes the keys straight away: the search box when there
            // is one, otherwise the list itself.
            event.preventDefault();
            (
              listRoot.current?.querySelector("input") ?? listRoot.current
            )?.focus();
          }}
          className="ledger-settle z-50 w-[max(var(--radix-popover-trigger-width),220px)] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-[12px] bg-popover text-popover-foreground shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_12px_32px_-12px_rgba(0,0,0,0.28)] outline-none"
        >
          <CommandPrimitive
            ref={listRoot}
            tabIndex={-1}
            defaultValue={value || NONE}
            className="outline-none"
          >
            {searchable ? (
              <div className="flex h-9 items-center gap-2 border-b border-border px-3">
                <Search
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <CommandPrimitive.Input
                  aria-label="Search"
                  placeholder="Search"
                  className="h-full w-full bg-transparent text-[13px] outline-none placeholder:text-ink-tertiary"
                />
              </div>
            ) : null}
            <CommandPrimitive.List
              id={`${id}-list`}
              className="max-h-[264px] scroll-py-1 overflow-y-auto overscroll-contain p-1"
            >
              <CommandPrimitive.Empty className="px-2 py-3 text-[12.5px] text-muted-foreground">
                No matches.
              </CommandPrimitive.Empty>
              {rows.map((row) => (
                <CommandPrimitive.Item
                  key={row.value || NONE}
                  value={row.value || NONE}
                  keywords={[row.label]}
                  onSelect={() => {
                    // The list opens on the current value, so a click or an
                    // Enter can choose it again. A cascade clears the levels
                    // below on every change, and a stored retired code once
                    // cleared is never offered again, so that only closes.
                    if (row.value !== value) onChange(row.value);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex h-8 cursor-default items-center justify-between gap-2 rounded-md px-2 text-[13px] outline-none select-none data-[selected=true]:bg-hover-wash",
                    !row.value && "text-muted-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-baseline gap-1">
                    <span className="min-w-0 truncate">{row.label}</span>
                    {row.mark ? <OptionMark mark={row.mark} /> : null}
                  </span>
                  {row.value && row.value === value ? (
                    <Check
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-primary"
                    />
                  ) : null}
                </CommandPrimitive.Item>
              ))}
            </CommandPrimitive.List>
          </CommandPrimitive>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
