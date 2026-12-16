"use client";

import {
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { chooseTheme, themeStore, type ThemeChoice } from "@/lib/client/theme";
import { cn } from "@/lib/utils";

const choices: { value: ThemeChoice; label: string; Icon: typeof Sun }[] = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
];

/*
 * All three icons, each tagged with its choice: the rules in globals.css show
 * the one `html[data-theme]` names, which the head script set before the first
 * paint, so the control is right before React has run.
 */
function ThemeIcons({ className }: { className: string }) {
  return choices.map(({ value, Icon }) => (
    <Icon
      key={value}
      data-theme-show={value}
      aria-hidden="true"
      className={className}
    />
  ));
}

// The Select's list (`components/ui/select-field.tsx`): a white surface that
// only fades in, 32px rows, the row a pointer or the keyboard is on washed.
const menuSurface =
  "ledger-settle z-50 overflow-hidden rounded-[12px] bg-popover p-1 text-popover-foreground shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_12px_32px_-12px_rgba(0,0,0,0.28)] outline-none";

/*
 * Theme (DESIGN.md "Components · Theme"): Light, Dark or System, chosen from
 * a menu. On desktop it is a sidebar row right above the account footer
 * (`row`: the shell passes its nav row classes and the collapse fade); on a
 * phone an icon button left of the avatar (`icon`: the shell's icon button).
 * The choice is applied and remembered by the head script (`chooseTheme`);
 * this only reads it back, from `html[data-theme]`.
 *
 * The menu is a non-modal Popover, as the Select's list is, so the page still
 * scrolls and an outside click lands. It opens on the checked item; ↑ and ↓
 * wrap, Home and End jump, a pointer focuses the item it moves over, and
 * Enter, Space or a click chooses and closes. Choosing the current item only
 * closes. Esc closes with no change, and Tab closes rather than leaving focus
 * on Radix's focus guard at the end of the page; either way focus goes back
 * to the trigger.
 */
export function ThemeSwitch(
  props:
    | { variant: "row"; collapsed: boolean; className: string; fade: string }
    | { variant: "icon"; className: string },
) {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.get,
    themeStore.getServer,
  );
  const [open, setOpen] = useState(false);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const current = choices.findIndex((choice) => choice.value === theme);
  const name = `Theme: ${choices[current].label}`;
  const row = props.variant === "row";

  // Enter and Space open the menu as a click does; ↓ opens it too.
  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== "ArrowDown" ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    event.preventDefault();
    setOpen(true);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Tab") {
      event.preventDefault();
      setOpen(false);
      return;
    }
    const last = choices.length - 1;
    const from = items.current.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const to =
      event.key === "ArrowDown"
        ? from < 0 || from === last
          ? 0
          : from + 1
        : event.key === "ArrowUp"
          ? from <= 0
            ? last
            : from - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (to === null) return;
    event.preventDefault();
    items.current[to]?.focus();
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        {row ? (
          <button
            type="button"
            aria-haspopup="menu"
            aria-label={name}
            // As on the nav rows: the hint only where the words are hidden.
            title={props.collapsed ? name : undefined}
            onKeyDown={onTriggerKeyDown}
            className={cn(props.className, "data-[state=open]:bg-hover-wash")}
          >
            <ThemeIcons className="size-4 shrink-0 text-muted-foreground" />
            <span
              aria-hidden="true"
              className={cn("min-w-0 truncate whitespace-nowrap", props.fade)}
            >
              Theme
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "ml-auto shrink-0 whitespace-nowrap text-[12px] text-muted-foreground",
                props.fade,
              )}
            >
              {choices.map(({ value, label }) => (
                <span key={value} data-theme-show={value}>
                  {label}
                </span>
              ))}
            </span>
          </button>
        ) : (
          <button
            type="button"
            aria-haspopup="menu"
            aria-label={name}
            title={name}
            onKeyDown={onTriggerKeyDown}
            className={cn(
              props.className,
              "data-[state=open]:bg-hover-wash data-[state=open]:text-foreground",
            )}
          >
            <ThemeIcons className="size-3.5" />
          </button>
        )}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          role="menu"
          aria-label="Theme"
          // Expanded, the row's menu opens above it and as wide as it is;
          // collapsed, beside the icon; on a phone, below the button.
          side={row ? (props.collapsed ? "right" : "top") : "bottom"}
          align={row && !props.collapsed ? "start" : "end"}
          sideOffset={4}
          collisionPadding={12}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            items.current[current]?.focus();
          }}
          onKeyDown={onMenuKeyDown}
          className={cn(
            menuSurface,
            row && !props.collapsed
              ? "w-[var(--radix-popover-trigger-width)]"
              : "w-40",
          )}
        >
          {choices.map(({ value, label, Icon }, index) => {
            const checked = index === current;
            return (
              <button
                key={value}
                ref={(element) => {
                  items.current[index] = element;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                tabIndex={-1}
                onPointerMove={(event) => event.currentTarget.focus()}
                onClick={() => {
                  if (!checked) chooseTheme(value);
                  setOpen(false);
                }}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none select-none focus:bg-hover-wash"
              >
                <Icon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {checked ? (
                  <Check
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-primary"
                  />
                ) : null}
              </button>
            );
          })}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
