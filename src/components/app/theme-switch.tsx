"use client";

import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import {
  chooseTheme,
  nextTheme,
  themeStore,
  type ThemeChoice,
} from "@/lib/client/theme";
import { cn } from "@/lib/utils";

/*
 * Theme (DESIGN.md "Components · Theme"): Light, Dark or System, chosen with a
 * click and no menu. The open sidebar shows all three as buttons with a thumb
 * under the chosen one (`ThemeSwitch`); where only one fits, in the collapsed
 * sidebar and on a phone, one button shows the choice and a click moves to the
 * next (`ThemeButton`).
 *
 * The choice is applied and remembered by the head script (`chooseTheme`), which
 * also fades the page to its new colours; this only reads it back, from
 * `html[data-theme]`. What is drawn from it (the thumb's place, the chosen icon
 * and how the one before it makes way) is CSS on that attribute in globals.css,
 * so the control is right before React has run.
 */

const choices: { value: ThemeChoice; label: string; Icon: typeof Sun }[] = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
];

// DESIGN.md "Components · Button": the only qualified focus indicator is the
// 2px solid accent ring; the accent-soft halo is decoration.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

const useTheme = () =>
  useSyncExternalStore(
    themeStore.subscribe,
    themeStore.get,
    themeStore.getServer,
  );

/** One button: its icon and its name are the choice, a click chooses the next. */
export function ThemeButton({
  className,
  iconClassName,
}: {
  className: string;
  iconClassName: string;
}) {
  const theme = useTheme();
  const name = `Theme: ${choices.find(({ value }) => value === theme)!.label}`;
  return (
    <button
      type="button"
      aria-label={name}
      title={name}
      // A held Enter would click over and over, and the page would flash.
      onKeyDown={(event) => {
        if (event.repeat) event.preventDefault();
      }}
      onClick={() =>
        chooseTheme(
          nextTheme(
            theme,
            window.matchMedia("(prefers-color-scheme: dark)").matches,
          ),
        )
      }
      className={className}
    >
      <span className={cn("grid shrink-0", iconClassName)}>
        {choices.map(({ value, Icon }) => (
          <Icon
            key={value}
            data-theme-show={value}
            aria-hidden="true"
            className="col-start-1 row-start-1 size-full"
          />
        ))}
      </span>
    </button>
  );
}

/*
 * The three buttons: a radio group in the Strip order's look (the track, the
 * white thumb). Tab stops on the chosen one; the arrow keys move to the next,
 * choose it and focus it.
 */
function ThemePicker() {
  const theme = useTheme();
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    // One step a press: a held key would flash the page from look to look.
    if (event.repeat) return;
    const from = items.current.indexOf(event.target as HTMLButtonElement);
    const next = (from + step + choices.length) % choices.length;
    chooseTheme(choices[next].value);
    items.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Theme"
      onKeyDown={onKeyDown}
      className="relative grid shrink-0 grid-cols-3 rounded-md bg-toggle-track p-0.5"
    >
      <span
        aria-hidden="true"
        data-theme-thumb=""
        className="absolute bottom-0.5 left-0.5 top-0.5 w-7 rounded-sm bg-card shadow-control transition-transform duration-[240ms] ease-[cubic-bezier(0.2,0,0,1)]"
        style={{ transform: "translateX(calc(var(--theme-at) * 100%))" }}
      />
      {choices.map(({ value, label, Icon }, index) => {
        const checked = value === theme;
        return (
          <button
            key={value}
            ref={(element) => {
              items.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={label}
            title={label}
            tabIndex={checked ? 0 : -1}
            data-theme-pick={value}
            onClick={() => {
              if (!checked) chooseTheme(value);
            }}
            className={cn(
              "relative flex h-6 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-[120ms] hover:text-foreground",
              focusRing,
            )}
          >
            <Icon aria-hidden="true" className="size-3.5" />
          </button>
        );
      })}
    </div>
  );
}

/*
 * The sidebar's row: the word and the three buttons, or the one button in the
 * leading column when the sidebar is collapsed. Both are there, the one out of
 * use faded out and inert, so folding the sidebar moves nothing: the words and
 * the three buttons go the way every label does (`fade`), and the icon arrives
 * as they come back.
 */
export function ThemeSwitch({
  collapsed,
  fade,
  className,
  buttonClassName,
}: {
  collapsed: boolean;
  fade: string;
  className: string;
  buttonClassName: string;
}) {
  const wide = useRef<HTMLDivElement>(null);
  const narrow = useRef<HTMLDivElement>(null);

  // The `[` key folds the sidebar with the focus still in here, on a button
  // that goes out of use: the focus moves to the one that takes its place. Not
  // scrolled to, as in the shell: the three buttons start past the edge.
  useLayoutEffect(() => {
    const [from, to] = collapsed
      ? [wide.current, narrow.current]
      : [narrow.current, wide.current];
    if (from?.contains(document.activeElement))
      to?.querySelector<HTMLElement>('button:not([tabindex="-1"])')?.focus({
        preventScroll: true,
      });
  }, [collapsed]);

  return (
    <div className={cn("relative h-8", className)}>
      <div
        ref={wide}
        inert={collapsed}
        className={cn("flex h-full items-center pl-2.5", fade)}
      >
        <span
          aria-hidden="true"
          className="min-w-0 flex-1 truncate whitespace-nowrap text-[12px] text-muted-foreground"
        >
          Theme
        </span>
        <ThemePicker />
      </div>
      <div
        ref={narrow}
        inert={!collapsed}
        className={cn(
          "absolute inset-0 transition-opacity duration-[120ms]",
          collapsed ? "opacity-100 delay-75" : "opacity-0",
        )}
      >
        <ThemeButton className={buttonClassName} iconClassName="size-4" />
      </div>
    </div>
  );
}
