"use client";

import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import {
  SegmentedControl,
  SegmentedControlItem,
  SegmentedControlThumb,
} from "@/components/ui/segmented-control";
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
    <IconButton
      name={name}
      hint={name}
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
    </IconButton>
  );
}

/*
 * The three buttons, on the shared segmented control. Which one is chosen is
 * drawn by globals.css, the thumb by `--theme-at` and the icon's ink by
 * `data-theme-pick`: until React has run, the control itself still takes System
 * for the chosen one. So the item's own ink for that is taken back here.
 */
function ThemePicker() {
  const theme = useTheme();
  return (
    <SegmentedControl
      value={theme}
      onValueChange={chooseTheme}
      aria-label="Theme"
    >
      <SegmentedControlThumb
        at="var(--theme-at)"
        data-theme-thumb=""
        className="duration-[240ms]"
      />
      {choices.map(({ value, label, Icon }) => (
        <SegmentedControlItem
          key={value}
          value={value}
          aria-label={label}
          title={label}
          data-theme-pick={value}
          // One step a press: a held key would flash the page from look to look.
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.repeat && event.key.startsWith("Arrow"))
              event.preventDefault();
          }}
          className="h-6 w-7 data-checked:text-muted-foreground data-checked:hover:text-foreground"
        >
          <Icon aria-hidden="true" className="size-3.5" />
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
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
        <ThemeButton
          className={buttonClassName}
          iconClassName="ml-2.5 size-4"
        />
      </div>
    </div>
  );
}
