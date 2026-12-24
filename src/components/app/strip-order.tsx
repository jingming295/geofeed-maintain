"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  SegmentedControl,
  SegmentedControlItem,
  SegmentedControlThumb,
} from "@/components/ui/segmented-control";
import {
  stripOrderCookie,
  stripOrderFrom,
  type StripOrder,
} from "@/lib/client/strip";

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

/** The two choices right of the "Address space" heading. */
export function StripOrderToggle({
  initial,
  className,
}: {
  initial: StripOrder;
  className?: string;
}) {
  const order = useStripOrder(initial);
  return (
    <SegmentedControl
      value={order}
      onValueChange={stripOrderPref.set}
      aria-label="Order the strips by"
      className={className}
    >
      <SegmentedControlThumb
        at={options.findIndex(({ value }) => value === order)}
      />
      {options.map(({ value, label }) => (
        <SegmentedControlItem key={value} value={value} className="h-[22px]">
          {label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
