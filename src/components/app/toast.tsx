"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AlertCircle, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Words, type Blocks } from "@/components/ui/words";
import { cn } from "@/lib/utils";

/*
 * The Ledger toast (story 8.7; EXPERIENCE · Component Patterns · Toast,
 * DESIGN.md "Components · Toast"). One toast at a time, top centre: a white
 * card in popover shadow, the success check (never on a failure), an optional
 * action such as the post-publish Restore, and a close control that is always
 * there. The timer is a pause clock, not a countdown: hovering or focusing the
 * card freezes the remaining time, and while focus is inside the card it never
 * auto-closes. `role="status"` carries the announcement; the entrance is the
 * design system's drop and the exit the shell's existing `ledger-leave`
 * (this provider always renders inside the shell's `.ledger` scope).
 *
 * The card and its clock stay written by hand, with the shared Button inside:
 * UI SDK's Toast queues toasts and stacks them, and here the next one replaces
 * the one on screen.
 */

// ~4 s base, extended by roughly 1 s per 3 words of copy (UX spine), so long
// failure sentences stay readable.
const BASE_MS = 4_000;
const LEAVE_MS = 160;

export function durationFor(title: string, note?: string): number {
  const words = `${title} ${note ?? ""}`
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return BASE_MS + Math.ceil(words / 3) * 1_000;
}

export type ToastAction = { label: string; onClick: () => void };

export type ToastInput = {
  title: string;
  note?: string;
  /** `success` shows the check; failures never wear it. */
  tone?: "success" | "error";
  action?: ToastAction;
};

type ToastSpec = ToastInput & {
  id: number;
  tone: "success" | "error";
  durationMs: number;
};

type ToastApi = {
  show: (input: ToastInput) => void;
  dismiss: () => void;
};

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error("useToast must be used inside <ToastProvider>.");
  return api;
}

// The entrance the design mock calls `ledger-drop`; the shell already owns
// `ledger-leave`, so only this half lives here.
const toastCss = `
@keyframes ledger-drop { from { opacity: 0; transform: translateY(-6px) } }
.ledger-drop { animation: ledger-drop 200ms cubic-bezier(0.2,0,0,1) backwards }
`;

// DESIGN.md "Components · Button": the only qualified focus indicator is a
// 2px solid accent ring (offset 2px); the accent-soft halo is decoration.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

export function ToastProvider({ children }: { children: Blocks }) {
  const [spec, setSpec] = useState<ToastSpec | null>(null);
  const [closing, setClosing] = useState(false);
  // Pointer or focus freezes the clock; focus additionally forbids the close.
  const [paused, setPaused] = useState(false);
  const [focused, setFocused] = useState(false);
  const tickRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deadlineRef = useRef(0);
  const remainingRef = useRef(0);
  const idRef = useRef(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Where the focus was before it came into the card. It goes back there when the
  // button that has it goes with the card, closed or replaced by the next one;
  // without a way back, to the page's own link in the navigation.
  const cameFrom = useRef<HTMLElement | null>(null);
  const heir = () => [
    cameFrom.current,
    ...document.querySelectorAll<HTMLElement>('[aria-current="page"]'),
  ];

  const clearTick = useCallback(() => {
    if (tickRef.current) {
      clearTimeout(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTick();
    if (hideRef.current) clearTimeout(hideRef.current);
    setClosing(true);
    hideRef.current = setTimeout(() => {
      setSpec(null);
      setClosing(false);
    }, LEAVE_MS);
  }, [clearTick]);

  const show = useCallback(
    (input: ToastInput) => {
      clearTick();
      if (hideRef.current) clearTimeout(hideRef.current);
      const next: ToastSpec = {
        ...input,
        id: (idRef.current += 1),
        tone: input.tone ?? "success",
        durationMs: durationFor(input.title, input.note),
      };
      remainingRef.current = next.durationMs;
      deadlineRef.current = Date.now() + next.durationMs;
      // A replacing toast starts its own clock: the pointer that sat on the
      // old card has not "entered" the new one as far as events go.
      setPaused(false);
      setFocused(false);
      setClosing(false);
      setSpec(next);
    },
    [clearTick],
  );

  // The auto-close clock: (re)armed while running, frozen with the remaining
  // time while paused, and disarmed entirely while focus is inside.
  useEffect(() => {
    if (!spec || closing) return;
    clearTick();
    if (paused || focused) {
      remainingRef.current = Math.max(0, deadlineRef.current - Date.now());
      return;
    }
    deadlineRef.current = Date.now() + remainingRef.current;
    tickRef.current = setTimeout(close, remainingRef.current);
  }, [spec, paused, focused, closing, close, clearTick]);

  // A replacing toast remounts the card (`key`), so the pointer that rests
  // on it never "enters" the new one as far as events go. Once per new card,
  // after it commits, the real hover/focus state restores the pause the
  // missed events would have set.
  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    if (card.matches(":hover")) setPaused(true);
    if (card.contains(document.activeElement)) setFocused(true);
  }, [spec]);

  useEffect(
    () => () => {
      if (tickRef.current) clearTimeout(tickRef.current);
      if (hideRef.current) clearTimeout(hideRef.current);
    },
    [],
  );

  const api = useMemo(() => ({ show, dismiss: close }), [show, close]);

  return (
    <ToastContext.Provider value={api}>
      <style href="ledger-row-motion" precedence="medium">
        {toastCss}
      </style>
      {children}
      {spec ? (
        <div
          role="status"
          className="pointer-events-none fixed inset-x-0 top-4 z-50 flex justify-center px-4"
        >
          <div
            key={spec.id}
            ref={cardRef}
            onPointerEnter={() => setPaused(true)}
            onPointerLeave={() => setPaused(false)}
            onFocus={(event) => {
              setFocused(true);
              const last = event.relatedTarget;
              if (
                last instanceof HTMLElement &&
                !event.currentTarget.contains(last)
              )
                cameFrom.current = last;
            }}
            onBlur={(event) => {
              // Focus may merely be moving between the toast's own controls.
              const next = event.relatedTarget;
              if (
                !(next instanceof Node) ||
                !event.currentTarget.contains(next)
              )
                setFocused(false);
              // Nor has it left when another window comes to the front.
              if (!event.currentTarget.contains(next ?? document.activeElement))
                cameFrom.current = null;
            }}
            className={cn(
              "pointer-events-auto flex max-w-[440px] items-start gap-3 rounded-xl bg-popover py-2.5 pl-3 pr-2 shadow-popover",
              closing ? "ledger-leave" : "ledger-drop",
            )}
          >
            {spec.tone === "success" ? (
              <Check className="mt-0.5 size-4 shrink-0 text-success" />
            ) : (
              <AlertCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <Words
                as="p"
                className="text-[12.5px] font-medium leading-[1.45]"
              >
                {spec.title}
              </Words>
              <Words
                as="p"
                className="mt-0.5 text-[11.5px] leading-[1.45] text-muted-foreground"
              >
                {spec.note}
              </Words>
            </div>
            {spec.action ? (
              <Button
                variant="bare"
                heir={heir}
                onClick={() => spec.action?.onClick()}
                className={cn(
                  "mt-0.5 h-7 shrink-0 rounded-md px-2 text-[12px] font-medium text-primary transition-colors duration-[120ms] hover:bg-accent-soft",
                  focusRing,
                )}
              >
                {spec.action.label}
              </Button>
            ) : null}
            <Button
              variant="bare"
              aria-label="Dismiss notification"
              heir={heir}
              onClick={close}
              className={cn(
                "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground",
                focusRing,
              )}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}
    </ToastContext.Provider>
  );
}
