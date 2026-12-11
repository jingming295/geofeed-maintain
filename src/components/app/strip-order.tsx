"use client";

import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  stripOrderCookie,
  stripOrderFrom,
  type StripOrder,
} from "@/lib/client/strip";
import { cn } from "@/lib/utils";

/*
 * Strip order (DESIGN.md "Components · Strip order"): how the Overview's
 * address strips are drawn, Address (CIDR order) or Location (each place in
 * one segment). The choice is remembered in this browser in one cookie, so
 * the server renders the remembered order and the other one never flashes;
 * choosing Address deletes it.
 */

const STRIP_ORDER_EVENT = "ledger:strip-order";

// One year, the cookie's whole life; Address is the absence of the cookie.
const ONE_YEAR = 60 * 60 * 24 * 365;

// Location for a year from this write, or Address by deleting the cookie. On
// https the cookie is Secure, as the session cookie is there; http (this
// machine) cannot store a Secure one.
function writeOrder(order: StripOrder) {
  try {
    const secure = location.protocol === "https:" ? "; Secure" : "";
    document.cookie =
      order === "location"
        ? `${stripOrderCookie}=location; Path=/; Max-Age=${ONE_YEAR}; SameSite=Lax${secure}`
        : `${stripOrderCookie}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  } catch {
    // A refused write remembers nothing: `set()` still applies the order in
    // memory, so the page switches, and the tab falls back to what the cookie
    // says the next time it reads it (back in the foreground, or on the next
    // Overview).
  }
}

// The cookie, parsed the way the server parses the request's, so the first
// client render agrees with the server's HTML.
function readOrder(): StripOrder {
  try {
    return stripOrderFrom(document.cookie);
  } catch {
    return "address";
  }
}

const isOrder = (value: unknown): value is StripOrder =>
  value === "address" || value === "location";

/*
 * The preference store, shaped like the shell's `sidebarPref` but holding the
 * tab's one order in memory, so the toggle and every strip always draw the
 * same one and a re-render (hover, scrub, the arrow keys) never reads the
 * cookie. The order changes only three ways, each telling every subscriber at
 * once through the custom event:
 * - this tab's own switch, which writes the cookie and posts the order;
 * - another tab's message, which carries the order, so it never depends on
 *   when this tab can read the new cookie (a cookie has no `storage` event);
 * - a read of the cookie when the tab returns to the foreground, which also
 *   catches a cookie that went away behind the page's back (WebKit's 7 days,
 *   cleared site data) or a switch made where no channel reached.
 * The tab opens one channel however many strips there are, and a channel
 * never hears its own posts. When the last subscriber leaves, the order is
 * forgotten, so the next Overview reads the cookie again.
 */
let current: StripOrder | null = null;
let attached = 0;
let channel: BroadcastChannel | null = null;

function apply(next: StripOrder) {
  if (current === next) return;
  current = next;
  window.dispatchEvent(new Event(STRIP_ORDER_EVENT));
}

function followCookie() {
  if (document.visibilityState === "visible") apply(readOrder());
}

const stripOrderPref = {
  subscribe(callback: () => void) {
    window.addEventListener(STRIP_ORDER_EVENT, callback);
    if (attached++ === 0) {
      try {
        channel = new BroadcastChannel(STRIP_ORDER_EVENT);
        channel.onmessage = (event: MessageEvent) => {
          if (isOrder(event.data)) apply(event.data);
        };
      } catch {
        // No channel, no word from other tabs: the tab catches up when it
        // returns to the foreground.
        channel = null;
      }
      document.addEventListener("visibilitychange", followCookie);
      apply(readOrder());
    }
    return () => {
      window.removeEventListener(STRIP_ORDER_EVENT, callback);
      if (--attached > 0) return;
      channel?.close();
      channel = null;
      document.removeEventListener("visibilitychange", followCookie);
      current = null;
    };
  },
  get(): StripOrder {
    return current ?? (current = readOrder());
  },
  set(next: StripOrder) {
    writeOrder(next);
    apply(next);
    try {
      channel?.postMessage(next);
    } catch {
      // The other tabs catch up when they return to the foreground.
    }
  },
};

/**
 * The order the strips are drawn in. `initial` is the server's read of the
 * same cookie: the server renders with it and the hydration starts from it.
 */
export function useStripOrder(initial: StripOrder): StripOrder {
  return useSyncExternalStore(
    stripOrderPref.subscribe,
    stripOrderPref.get,
    () => initial,
  );
}

/**
 * Renews a remembered Location for another year on each Overview view and
 * each time the tab returns to the foreground (owner 2026-12-10): WebKit, so
 * Safari and every browser on iPhone and iPad, keeps a cookie written by
 * script 7 days at most, and without this the choice would quietly fall back
 * to Address after a week there, even in a tab left open. The Overview mounts
 * it once, whether or not the toggle shows; Address has no cookie to renew.
 * It goes by the cookie, not the order in memory.
 */
export function StripOrderRenewal() {
  useEffect(() => {
    const renew = () => {
      if (readOrder() === "location") writeOrder("location");
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") renew();
    };
    renew();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  return null;
}

const options: { value: StripOrder; label: string }[] = [
  { value: "address", label: "Address" },
  { value: "location", label: "Location" },
];

const EASE = "cubic-bezier(0.2,0,0,1)";

// DESIGN.md "Components · Button": the only qualified focus indicator is the
// 2px solid accent ring; the accent-soft halo is decoration.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

/*
 * The two-item radio group right of the "Address space" heading: a track
 * (`toggle-track`: hover-wash in light mode, a groove darker than the page in
 * dark mode, so the thumb stands up in both), and the checked item on a white
 * thumb (the sidebar's look) that slides by transform in 120ms, at once under
 * reduced motion. Both items are as wide as the wider 500-weight label, so the
 * thumb is one item wide and nothing moves when the weight changes. Tab stops
 * on the checked item; the arrow keys move to the other one, check it and
 * focus it.
 */
export function StripOrderToggle({
  initial,
  className,
}: {
  initial: StripOrder;
  className?: string;
}) {
  const order = useStripOrder(initial);
  const checkedIndex = options.findIndex((option) => option.value === order);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  const choose = (index: number) => {
    if (options[index].value !== order)
      stripOrderPref.set(options[index].value);
  };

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
    const from = items.current.indexOf(event.target as HTMLButtonElement);
    const next =
      ((from === -1 ? checkedIndex : from) + step + options.length) %
      options.length;
    choose(next);
    items.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Order the strips by"
      onKeyDown={onKeyDown}
      className={cn(
        "relative inline-grid shrink-0 grid-cols-2 rounded-md bg-toggle-track p-0.5",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="absolute bottom-0.5 left-0.5 top-0.5 w-[calc(50%-2px)] rounded-sm bg-card shadow-control transition-transform duration-[120ms] motion-reduce:transition-none"
        style={{
          transform: `translateX(${checkedIndex * 100}%)`,
          transitionTimingFunction: EASE,
        }}
      />
      {options.map((option, index) => {
        const checked = index === checkedIndex;
        return (
          <button
            key={option.value}
            ref={(el) => {
              items.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => choose(index)}
            className={cn(
              "relative inline-flex h-[22px] items-center justify-center whitespace-nowrap rounded-sm px-2.5 text-[12px] transition-colors duration-[120ms]",
              focusRing,
              checked
                ? "font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {/* The hidden 500-weight copy holds the width the label takes
                when checked. */}
            <span className="grid">
              <span
                aria-hidden="true"
                className="invisible col-start-1 row-start-1 font-medium"
              >
                {option.label}
              </span>
              <span className="col-start-1 row-start-1">{option.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
