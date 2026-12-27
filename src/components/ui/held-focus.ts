import {
  useEffectEvent,
  useLayoutEffect,
  useState,
  type FocusEventHandler,
  type KeyboardEventHandler,
  type PointerEventHandler,
} from "react";

/*
 * A control that stands down while the server answers keeps the keyboard's focus
 * (DESIGN.md "Components · Focus while waiting"). The browser's own `disabled`
 * takes the focus away and never gives it back: no ring says where the reader is,
 * and the next Enter does nothing. So one that stands down with the focus on it
 * refuses its press and says `aria-disabled` instead. Every other one keeps
 * `disabled`, and with it its look and its place outside the Tab order.
 */

type Handlers<E extends HTMLElement> = {
  onFocus?: FocusEventHandler<E>;
  onBlur?: FocusEventHandler<E>;
  onKeyDown?: KeyboardEventHandler<E>;
  onPointerDown?: PointerEventHandler<E>;
};

/*
 * A key held down counts once: what it did may have moved the focus on, or have
 * ended with the same control ready to be pressed again. Said here for the whole
 * page, because the focus can come to a link too, and a dialog that closes gives
 * it to whatever is nearest.
 */
if (typeof document !== "undefined")
  document.addEventListener(
    "keydown",
    (event) => {
      if (
        event.repeat &&
        event.key === "Enter" &&
        event.target instanceof Element &&
        event.target.matches("a, button, input")
      )
        event.preventDefault();
    },
    true,
  );

/**
 * The control itself while it holds the focus, and null when it has none or would
 * not keep it. `keeps` is asked when the focus comes; when Enter or Space is
 * pressed, because a page can have the focus before its script has arrived; and
 * when what has the focus already is clicked.
 */
export function useHeldFocus<E extends HTMLElement>(
  keeps: (element: E, by: "focus" | "key" | "click") => boolean,
  { onFocus, onBlur, onKeyDown, onPointerDown }: Handlers<E>,
): [held: E | null, handlers: Required<Handlers<E>>] {
  const [held, setHeld] = useState<E | null>(null);
  const hold = (element: E, by: "focus" | "key" | "click") =>
    setHeld(keeps(element, by) ? element : null);
  return [
    held,
    {
      onFocus(event) {
        hold(event.currentTarget, "focus");
        onFocus?.(event);
      },
      onBlur(event) {
        // Another window coming to the front takes the keys, not the focus.
        if (event.currentTarget !== document.activeElement) setHeld(null);
        onBlur?.(event);
      },
      onKeyDown(event) {
        // Nor does a handler of its own hear of a key that goes on being held.
        if (event.defaultPrevented) return;
        if (event.key === "Enter" || event.key === " ")
          hold(event.currentTarget, "key");
        onKeyDown?.(event);
      },
      onPointerDown(event) {
        if (event.currentTarget === document.activeElement)
          hold(event.currentTarget, "click");
        onPointerDown?.(event);
      },
    },
  ];
}

/** Who gets the focus of a button that goes, the first that can take it. */
export type Heirs = () => Iterable<HTMLElement | null | undefined>;

/** Gives it the focus, also when it stands down itself just then. */
function take(element: HTMLElement): boolean {
  const down =
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement) &&
    element.disabled;
  // The focus on it, its own render writes `aria-disabled` in place of this.
  if (down) element.disabled = false;
  element.focus({ preventScroll: true });
  const taken = element === document.activeElement;
  if (down && !taken) element.disabled = true;
  return taken;
}

/**
 * Hands the focus on when the button that holds it leaves the page, or comes to
 * do something else in its place: another `task`. It asks once the page is drawn
 * anew. A page that was left has none of its heirs any more, so nothing happens.
 */
export function useHeirs(
  held: HTMLElement | null,
  heir: Heirs | undefined,
  task: unknown,
) {
  const handOn = useEffectEvent(() => {
    if (!held || !heir || held !== document.activeElement) return;
    queueMicrotask(() => {
      const at = document.activeElement;
      // The page has put it somewhere itself.
      if (at && at !== held && at !== document.body) return;
      for (const next of heir()) if (next && take(next)) return;
    });
  });
  useLayoutEffect(() => () => handOn(), [task]);
}
