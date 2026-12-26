"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type MouseEvent,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  Globe,
  LayoutGrid,
  LogOut,
  MapPin,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Users,
} from "lucide-react";
import {
  accountHref,
  initialsOf,
  roleLabel,
} from "@/components/app/account-view";
import { IntentLink } from "@/components/app/intent-link";
import { sheetKey } from "@/components/app/page-turn";
import { Mark } from "@/components/app/mark";
import { ThemeButton, ThemeSwitch } from "@/components/app/theme-switch";
import { Button, IconButton } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Words } from "@/components/ui/words";
import { cn } from "@/lib/utils";

export type ShellNavItem = { href: string; label: string };

/*
 * Ledger app shell (EXPERIENCE.md "Component Patterns · Sidebar collapse",
 * DESIGN.md "Components"). One sidebar, two widths (216px / 60px): every row
 * keeps a fixed 36px leading column (mark, icon, feed bar, avatar) at the same
 * x in both states, so collapsing only hides what sits to the right of it —
 * nothing jumps or disappears. Below md (768px) the sidebar is hidden; a top
 * bar and a wrapping nav row keep every destination, the theme and the
 * sign-out reachable.
 */

/*
 * Motion library (UX-DR-L16): 120ms hover/press lives in Tailwind classes;
 * these are the entrances/exits. opacity/transform only, backwards fill so a
 * finished entrance never pins a property. DESIGN.md exempts two layout
 * animations: the sidebar width transition, and the panels that unfold and
 * fold inside the account page's and the Settings page's cards
 * (`components/app/unfold.tsx`, a grid row's height with a fade, in Tailwind
 * classes there). Under prefers-reduced-motion
 * everything inside `.ledger` drops to 0ms (the sidebar switches instantly,
 * a panel opens or goes at once), except one wait: the quarter of a second
 * before the draft card dims (`components/app/pending-diff-card.tsx`).
 *
 * The page turn (`PageTurn`): the old sheet leaves in 40ms, the new one arrives
 * in 90ms a beat later, so the two never read as a double exposure. The sidebar
 * is the table of contents, so the paper moves against the pill: pill down, page
 * up. The shell itself never takes part, hence no root animation. From the click
 * until the next page arrives the sheet stays settled at a lower opacity: any
 * link in the shell answers at once, however long the server takes.
 */
const EASE = "cubic-bezier(0.2,0,0,1)";
const motionCss = `
@keyframes ledger-rise { from { opacity: 0; transform: translateY(6px) } }
@keyframes ledger-fade { from { opacity: 0 } }
@keyframes ledger-pop { from { opacity: 0; transform: translateY(4px) } }
@keyframes ledger-leave { to { opacity: 0; transform: translateY(-4px) } }
@keyframes ledger-flash { from { opacity: 1 } to { opacity: 0 } }
.ledger-rise { animation: ledger-rise 200ms ${EASE} var(--d, 0ms) backwards }
.ledger-fade { animation: ledger-fade 200ms ${EASE} var(--d, 0ms) backwards }
.ledger-pop { animation: ledger-pop 160ms ${EASE} var(--d, 0ms) backwards }
.ledger-leave { animation: ledger-leave 160ms ${EASE} var(--d, 0ms) forwards }
.ledger-flash { animation: ledger-flash 1600ms ease-out forwards }
@keyframes ledger-turn-out { to { opacity: 0; transform: translateY(var(--turn-y, 0)) } }
@keyframes ledger-turn-in { from { opacity: 0; transform: translateY(var(--turn-y, 4px)) } }
::view-transition { pointer-events: none }
::view-transition-old(root) { display: none }
::view-transition-new(root) { animation: none }
::view-transition-old(.turn) {
  animation: ledger-turn-out 40ms ${EASE} both;
}
::view-transition-new(.turn) {
  animation: ledger-turn-in 90ms ${EASE} 20ms both;
}
html[data-turn="forward"]::view-transition-old(.turn), html[data-turn="back"]::view-transition-new(.turn) { --turn-y: -6px }
html[data-turn="back"]::view-transition-old(.turn), html[data-turn="forward"]::view-transition-new(.turn) { --turn-y: 6px }
::view-transition-new(.ledger-reveal) { animation: ledger-turn-in 120ms ${EASE} both }
.ledger[data-turning="sheet"] .ledger-sheet, .ledger[data-turning="panel"] .ledger-panel { opacity: 0.6; transition: opacity 80ms ${EASE} }
.ledger-sheet { animation: ledger-rise 120ms ${EASE} backwards }
.ledger-settle { animation: ledger-fade 120ms ${EASE} backwards }
:active-view-transition .ledger-sheet, :active-view-transition .ledger-settle { animation-duration: 0s }
@media (prefers-reduced-motion: reduce) {
  ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) {
    animation: none !important;
  }
  .ledger, .ledger *, .ledger *::before, .ledger *::after {
    animation-duration: 0ms !important;
    animation-delay: 0ms !important;
    transition-duration: 0ms !important;
    transition-delay: 0ms !important;
  }
}
`;

function setTurn(direction: "forward" | "back" | null) {
  const { dataset } = document.documentElement;
  if (direction) dataset.turn = direction;
  else delete dataset.turn;
}

const SIDEBAR_KEY = "ledger:sidebar";

// The preference is per browser profile: the custom event keeps two shells in
// one tab on the same state, `storage` keeps other tabs on it too.
const sidebarPref = {
  subscribe(callback: () => void) {
    window.addEventListener("storage", callback);
    window.addEventListener(SIDEBAR_KEY, callback);
    return () => {
      window.removeEventListener("storage", callback);
      window.removeEventListener(SIDEBAR_KEY, callback);
    };
  },
  // Storage can refuse (disabled, quota full): a failed read is simply "not
  // collapsed", and a failed write still flips the tab via the custom event —
  // the shell must never crash over a preference it cannot persist.
  get: () => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) === "collapsed";
    } catch {
      return false;
    }
  },
  set(next: boolean) {
    try {
      localStorage.setItem(SIDEBAR_KEY, next ? "collapsed" : "open");
    } catch {
      // The preference is best-effort; the event below still syncs the tab.
    }
    window.dispatchEvent(new Event(SIDEBAR_KEY));
  },
};

// DESIGN.md "Components · Button": the only qualified focus indicator is a
// 2px solid accent ring (offset 2px); the accent-soft halo is decoration.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

// One sidebar row: 32px high, the 16px icon at the 36px leading column's x.
// The nav rows share it, and the Theme button of the collapsed sidebar.
const sidebarRow =
  "flex h-8 items-center gap-2.5 rounded-md px-2.5 transition-colors duration-[120ms]";

// Icons belong to the shell, not the nav contract: the layout still sends
// `{href, label}` only, so an unknown destination simply gets the overview
// glyph instead of a new prop.
const navIcons: Record<string, ComponentType<{ className?: string }>> = {
  "/app": LayoutGrid,
  "/manage/asns": Network,
  "/manage/locations": MapPin,
  "/admin/users": Users,
  "/admin/dictionary": Globe,
  "/admin/settings": Settings,
};

/*
 * One sidebar feed row, injected by the server layout (story 8.3): the
 * aggregate read already knows the current version and the cheap pending
 * mark, so the shell makes no requests of its own. `null` means the layout's
 * read failed and the section degrades to a state word.
 */
export type ShellFeed = {
  asNumber: number;
  publicId: string;
  version: number | null;
  pending: boolean;
};

/** What one feed row shows; the pending mark is never a guess. */
function feedSummary(row: ShellFeed): {
  file: string;
  version: string;
  note: string;
} {
  const file = `as${row.asNumber}.csv`;
  const version = row.version !== null ? `v${row.version}` : "—";
  const note =
    row.version !== null
      ? `v${row.version}${row.pending ? ", has draft" : ""}`
      : row.pending
        ? "not published, has draft"
        : "not published";
  return { file, version, note };
}

/**
 * One record under Public feeds. The row is drawn anew with its `title`: inside
 * an element whose title the browser has translated, a new word would stay
 * English (DESIGN.md "Components · Changing words"). Its bar then starts from
 * the colour it had, so a draft still fades in and out. For the same reason the
 * collapsed row's label is there from the start, and only heard once collapsed.
 */
function FeedRow({
  row,
  collapsed,
  fade,
}: {
  row: ShellFeed;
  collapsed: boolean;
  fade: string;
}) {
  const { file, version, note } = feedSummary(row);
  const { pending } = row;
  const [drawn, setDrawn] = useState({ note, pending, before: pending });
  if (drawn.note !== note) setDrawn({ note, pending, before: drawn.pending });
  return (
    <li
      key={note}
      title={`${file} · ${note}`}
      className="flex h-6 items-center gap-2.5 px-2.5"
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-1.5 w-4 shrink-0 rounded-full transition-colors duration-300",
          pending ? "bg-draft" : "bg-ink-tertiary/50",
          drawn.before !== pending &&
            (pending ? "starting:bg-ink-tertiary/50" : "starting:bg-draft"),
        )}
      />
      <span
        aria-hidden={collapsed}
        className={`min-w-0 flex-1 truncate whitespace-nowrap ${fade}`}
      >
        {file}
      </span>
      <span
        aria-hidden={collapsed}
        className={cn(
          "shrink-0",
          pending ? "text-draft-ink" : "text-muted-foreground",
          fade,
        )}
      >
        {/* The file name is the row's fact, so the trailing word stays one
            word; the title and the collapsed label still carry version and
            draft together. */}
        {pending ? "draft" : version}
      </span>
      <span
        aria-hidden={!collapsed}
        inert={!collapsed}
        className="heard-only select-none"
      >
        {`AS${row.asNumber}, ${note}`}
      </span>
    </li>
  );
}

// One place for the application's destinations. The layout still filters
// admin entries, so a non-administrator never sees a link the page would 404.
export function AppShell({
  email,
  role,
  nav,
  feeds,
  children,
}: {
  email: string;
  role: string;
  nav: ShellNavItem[];
  feeds: ShellFeed[] | null;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const collapsed = useSyncExternalStore(
    sidebarPref.subscribe,
    sidebarPref.get,
    () => false,
  );

  // Toggling swaps which control stays live — the expand button
  // mounts/dismounts with the state, the collapse button goes inert — so
  // focus is moved to the control that remains after the flip. It must never
  // fall to the body (EXPERIENCE Accessibility Floor). The move must happen
  // after React commits: a requestAnimationFrame callback can run before the
  // newly mounted button exists, so `setSidebar` only records the intent and
  // the effect below consumes it once the commit landed, without scrolling to
  // it: the collapse button is still past the narrow sidebar's clipped edge,
  // and the rows would jump sideways. The `[` shortcut writes the store
  // directly and never records the marker, so it leaves focus where it is; the
  // marker starts null, so mounting steals nothing.
  const collapseRef = useRef<HTMLButtonElement | null>(null);
  const expandRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef<"collapse" | "expand" | null>(null);

  function setSidebar(next: boolean) {
    pendingFocus.current = next ? "expand" : "collapse";
    sidebarPref.set(next);
  }

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    const button =
      target === "collapse" ? collapseRef.current : expandRef.current;
    button?.focus({ preventScroll: true });
  }, [collapsed]);

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await fetch("/api/identity/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        cache: "no-store",
      });
    } finally {
      router.replace("/identity/login");
      router.refresh();
    }
  }

  // `[` toggles the sidebar everywhere except inside an editing context
  // (EXPERIENCE.md "Interaction Primitives"). A held key must not rattle the
  // width back and forth, so repeats are ignored. The visible button remains
  // the equivalent path; the shortcut only complements it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.key !== "[" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable], [role=combobox]",
        )
      )
        return;
      sidebarPref.set(!sidebarPref.get());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The longest matching href is "the current page": a plain prefix match
  // would also highlight a shorter sibling of the current page.
  let activeHref: string | null = null;
  for (const item of nav)
    if (pathname === item.href || pathname.startsWith(`${item.href}/`))
      if (activeHref === null || item.href.length > activeHref.length)
        activeHref = item.href;
  // The account page has no row in the nav: the footer's account row and the
  // mobile avatar lead there, and they are what marks it current.
  const onAccount =
    pathname === accountHref || pathname.startsWith(`${accountHref}/`);

  // The sidebar answers the click itself, before the next page has arrived: the
  // pill moves to the row just chosen. Remembered against the page it was
  // clicked on, so it stops mattering as soon as that page changes.
  const [clicked, setClicked] = useState<{
    from: string;
    href: string;
  } | null>(null);
  // Let go as soon as the page changes: left in place, coming back to this page
  // with the browser's back button would put the pill on the row it had left.
  if (clicked && clicked.from !== pathname) setClicked(null);
  const turning = clicked !== null && clicked.from === pathname;
  const navClicked = turning && nav.some((item) => item.href === clicked.href);
  // The footer's account row answers its click the same way: the pill lets go
  // of the nav at once and the row shows itself current; a click on a nav row
  // takes the current look back from it just as fast.
  const accountClicked = turning && clicked.href === accountHref;
  const pillHref = navClicked
    ? clicked.href
    : accountClicked
      ? null
      : activeHref;
  const accountShown = !navClicked && (accountClicked || onAccount);
  const pillIndex = nav.findIndex((item) => item.href === pillHref);
  const activeIndex = nav.findIndex((item) => item.href === activeHref);

  // Which way the page turns is the row's place against this one. It goes on
  // <html> for the CSS to read, not through `transitionTypes`: React dropped
  // those on some navigations to the Overview, and the page turned without a
  // direction. Cleared once the turn is over, so that a link elsewhere on the
  // next page does not inherit it.
  useEffect(() => {
    const clear = setTimeout(() => setTurn(null), 200);
    return () => clearTimeout(clear);
  }, [pathname]);

  // Every link in the shell answers its click, not just the sidebar's: the sheet
  // settles at once and the pill moves if the destination has a row of its own.
  function answerClick(event: MouseEvent<HTMLDivElement>) {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      "a[href]",
    );
    if (
      !link ||
      link.target ||
      link.origin !== window.location.origin ||
      link.pathname === pathname ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const index = nav.findIndex((item) => item.href === link.pathname);
    if (activeIndex >= 0 && index >= 0)
      setTurn(index > activeIndex ? "forward" : "back");
    setClicked({ from: pathname, href: link.pathname });
  }

  // The mobile top bar carries the current page's name next to the mark
  // (EXPERIENCE IA: "Mark + Overview 字样"); the desktop sidebar needs no
  // such caption — its rows already say it.
  const currentLabel = onAccount
    ? "Account"
    : nav.find((item) => item.href === activeHref)?.label;

  // Labels leave fast and arrive a beat after the width has started to grow;
  // hidden labels are inert (no pointer, no tab stop — spans are never
  // tabbable, the collapsed button below carries tabIndex -1).
  const fade = `transition-opacity duration-[120ms] ${
    collapsed ? "pointer-events-none opacity-0" : "opacity-100 delay-75"
  }`;

  const iconButton = cn(
    "flex size-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground disabled:cursor-default",
    focusRing,
  );

  // One sign-out control, placed in the desktop footer and the mobile header.
  // The footer copy fades with the collapse like every other trailing label;
  // its slot stays at the right edge in both states.
  const renderSignOut = (className: string, hiddenByCollapse = false) => (
    <Button
      variant="bare"
      onClick={() => void signOut()}
      disabled={signingOut}
      aria-label="Sign out"
      aria-busy={signingOut}
      title="Sign out"
      aria-hidden={hiddenByCollapse || undefined}
      tabIndex={hiddenByCollapse ? -1 : undefined}
      className={className}
    >
      {signingOut ? (
        <Spinner className="size-3.5" aria-hidden="true" />
      ) : (
        <LogOut aria-hidden="true" className="size-3.5" />
      )}
    </Button>
  );

  return (
    <div
      data-turning={
        turning
          ? sheetKey(clicked.href) === sheetKey(pathname)
            ? "panel"
            : "sheet"
          : undefined
      }
      onClickCapture={answerClick}
      className="ledger flex min-h-svh flex-col bg-background text-foreground md:flex-row"
    >
      {/* `precedence` hoists this into <head> (React 19), out of the shell's
          own markup — the strip and the toast use the same injection rule. */}
      <style href="ledger-shell-motion" precedence="medium">
        {motionCss}
      </style>

      {/* Below md the sidebar is hidden: a top bar (mark + theme + account)
          and a wrapping nav row keep every destination reachable, no
          horizontal scrolling. */}
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3 md:hidden">
        <div className="flex min-w-0 items-center gap-2">
          <Mark />
          <p className="truncate text-[14px] font-semibold tracking-[-0.015em]">
            geofeed
            <span className="font-normal text-ink-tertiary">/maintain</span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {currentLabel ? (
            <Words className="truncate text-[12px] text-muted-foreground">
              {currentLabel}
            </Words>
          ) : null}
          {/* The sidebar's Theme row, on a phone: one button, a tap moves to
              the next theme. */}
          <ThemeButton className={iconButton} iconClassName="size-3.5" />
          {/* The account's way in on a phone: the caption beside it says
              "Account" while that page is open. */}
          <IntentLink
            href={accountHref}
            aria-current={onAccount ? "page" : undefined}
            title={`${email} · ${roleLabel(role)} · Account`}
            aria-label={`${email}, ${roleLabel(role)}. Account`}
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-full bg-card font-mono text-[10px] font-semibold shadow-control transition-colors duration-[120ms]",
              focusRing,
              onAccount ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {initialsOf(email)}
          </IntentLink>
          {renderSignOut(iconButton)}
        </div>
      </header>
      <nav
        aria-label="Main"
        className="flex flex-wrap gap-1 border-b border-border px-5 py-2 text-[13px] md:hidden"
      >
        {nav.map((item) => {
          const active = item.href === activeHref;
          return (
            <IntentLink
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex h-8 items-center rounded-md px-2.5 transition-colors duration-[120ms]",
                focusRing,
                active
                  ? "bg-card font-medium shadow-control"
                  : "hover:bg-hover-wash",
              )}
            >
              {item.label}
            </IntentLink>
          );
        })}
      </nav>

      <aside
        className={cn(
          // Vertical scrolling keeps a long feed list (or a short viewport)
          // from clipping the account footer; horizontal clipping is what
          // makes the width transition tidy.
          "hidden shrink-0 flex-col overflow-x-hidden overflow-y-auto border-r border-sidebar-border bg-sidebar px-3 py-5 text-[13px] transition-[width] duration-200 md:sticky md:top-0 md:flex md:h-svh",
          collapsed ? "w-[60px]" : "w-[216px]",
        )}
        style={{ transitionTimingFunction: EASE }}
      >
        <div className="flex h-6 items-center gap-1.5">
          {collapsed ? (
            <IconButton
              ref={expandRef}
              onClick={() => setSidebar(false)}
              name="Expand sidebar"
              hint="Expand sidebar  ["
              aria-expanded="false"
              className={cn(
                "group flex h-6 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-hover-wash hover:text-foreground",
                focusRing,
              )}
            >
              <span className="relative flex size-5 items-center justify-center">
                <span className="transition-opacity duration-[120ms] group-hover:opacity-0 group-focus-visible:opacity-0">
                  <Mark />
                </span>
                <PanelLeftOpen
                  aria-hidden="true"
                  className="absolute size-4 opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100 group-focus-visible:opacity-100"
                />
              </span>
            </IconButton>
          ) : (
            <span className="flex h-6 w-9 shrink-0 items-center justify-center">
              <Mark />
            </span>
          )}
          <p
            aria-hidden={collapsed}
            className={`min-w-0 flex-1 truncate whitespace-nowrap text-[14px] font-semibold tracking-[-0.015em] ${fade}`}
          >
            geofeed
            <span className="font-normal text-ink-tertiary">/maintain</span>
          </p>
          <Button
            variant="bare"
            ref={collapseRef}
            onClick={() => setSidebar(true)}
            aria-label="Collapse sidebar"
            aria-expanded="true"
            aria-hidden={collapsed}
            tabIndex={collapsed ? -1 : undefined}
            title="Collapse sidebar  ["
            className={cn(iconButton, fade)}
          >
            <PanelLeftClose aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        <nav aria-label="Main" className="relative mt-8 space-y-px">
          {/* One pill, moved between rows rather than one per row: rows are a
              fixed 32px plus the 1px gap, so its offset needs no measuring. */}
          {pillIndex >= 0 ? (
            <span
              aria-hidden="true"
              className="absolute inset-x-0 top-0 h-8 rounded-md bg-card shadow-control transition-transform duration-[120ms]"
              style={{
                transform: `translateY(${pillIndex * 33}px)`,
                transitionTimingFunction: EASE,
              }}
            />
          ) : null}
          {nav.map((item) => {
            const active = item.href === pillHref;
            const Icon = navIcons[item.href] ?? LayoutGrid;
            return (
              <IntentLink
                key={item.href}
                href={item.href}
                aria-current={item.href === activeHref ? "page" : undefined}
                className={cn(
                  "relative",
                  sidebarRow,
                  focusRing,
                  active ? "font-medium" : "hover:bg-hover-wash",
                )}
              >
                <Icon
                  aria-hidden="true"
                  className={cn(
                    "size-4 shrink-0 transition-colors duration-[120ms]",
                    active ? "text-foreground" : "text-muted-foreground",
                  )}
                />
                <span
                  className={`min-w-0 flex-1 truncate whitespace-nowrap ${fade}`}
                >
                  {item.label}
                </span>
                {/* Faded out, the label is still the link's name. The hint too
                    is there from the start, because the browser translates no
                    attribute that comes later; the pointer finds it only once
                    the label is gone. */}
                <span
                  aria-hidden="true"
                  title={item.label}
                  className={cn(
                    "absolute inset-0 rounded-[inherit]",
                    !collapsed && "pointer-events-none",
                  )}
                />
              </IntentLink>
            );
          })}
        </nav>

        {/* Public feeds: injected by the server layout from the overview
            aggregate — file name, current version, and the cheap pending
            mark (orange bar + word) with no client requests. */}
        {feeds === null || feeds.length > 0 ? (
          <div className="mt-8">
            <div className="relative flex h-4 items-center px-2.5">
              <span
                aria-hidden="true"
                className={cn(
                  "absolute left-2.5 h-px w-4 bg-border transition-opacity duration-[120ms]",
                  collapsed ? "opacity-100" : "opacity-0",
                )}
              />
              <p
                aria-hidden={collapsed}
                className={`whitespace-nowrap text-[11px] font-medium text-muted-foreground ${fade}`}
              >
                Public feeds
              </p>
            </div>
            <ul className="ledger-fade mt-1.5 space-y-px font-mono text-[11.5px] tabular-nums">
              {feeds === null ? (
                <li className="flex h-6 items-center px-2.5 text-muted-foreground">
                  Could not check
                </li>
              ) : (
                feeds.map((row) => (
                  <FeedRow
                    key={row.publicId}
                    row={row}
                    collapsed={collapsed}
                    fade={fade}
                  />
                ))
              )}
            </ul>
          </div>
        ) : null}

        {/* Theme: a row of its own right above the footer's divider (8px
            between), pushed down by the free space before it. In a sidebar
            that scrolls there is none: the row still keeps its height and
            16px above it, so it never reads as one more feed. It is not a
            page, so it has no place in the nav and the pill never lands on it;
            collapsed, one button takes its place, in the leading column. */}
        <div className="grow" />
        <ThemeSwitch
          collapsed={collapsed}
          fade={fade}
          className="mb-2 mt-4 shrink-0"
          // Its icon brings the row's 10px along: an icon button has no
          // padding (`IconButton`).
          buttonClassName={cn(
            sidebarRow,
            focusRing,
            "w-full px-0 text-muted-foreground hover:bg-hover-wash",
          )}
        />

        {/* Footer: always one row — the chip keeps its leading-column slot in
            both states and the sign-out keeps the right edge while expanded;
            collapsed, only the email block and the sign-out recede (the faded,
            inert sign-out sits past the sidebar's clipped edge). The row's
            aria-label keeps the account readable when collapsed. */}
        <div className="flex items-center gap-2 border-t border-sidebar-border px-0.5 pt-4">
          {/* The account row opens the account page and is marked current
              there. The nav pill moves by row index, so the row carries its own
              current look: expanded, the white slab lies under the whole row;
              collapsed, the row never narrows past the chip's own box (it used
              to shrink to an 8px sliver with the chip spilling out), so the
              slab, the hover wash and the focus ring frame the chip alone.
              Nothing changes size between the states. */}
          <IntentLink
            href={accountHref}
            aria-current={onAccount ? "page" : undefined}
            title={`Account · ${email}`}
            aria-label={`${email}, ${roleLabel(role)}. Account`}
            className={cn(
              "-m-1 flex min-w-10 flex-1 items-center gap-2 rounded-md p-1 transition-colors duration-[120ms]",
              focusRing,
              accountShown ? "bg-card shadow-control" : "hover:bg-hover-wash",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full bg-card font-mono text-[10.5px] font-semibold shadow-control transition-colors duration-[120ms]",
                accountShown ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {initialsOf(email)}
            </span>
            <span aria-hidden="true" className={`min-w-0 flex-1 ${fade}`}>
              <span className="block truncate whitespace-nowrap text-[12px] font-medium leading-4">
                {email}
              </span>
              <span className="block truncate whitespace-nowrap text-[11.5px] leading-4 text-muted-foreground">
                {roleLabel(role)}
              </span>
            </span>
          </IntentLink>
          {renderSignOut(cn(iconButton, fade), collapsed)}
        </div>
      </aside>

      <main className="min-w-0 flex-1">
        {/* The content measure widens with the collapsed sidebar — the same
            200ms exemption, nothing else animates layout. */}
        <div
          className={cn(
            "mx-auto w-full px-5 pb-16 pt-6 transition-[max-width] duration-200 md:px-12 md:pt-9",
            collapsed ? "max-w-[1240px]" : "max-w-[1080px]",
          )}
          style={{ transitionTimingFunction: EASE }}
        >
          {children}
        </div>
      </main>
    </div>
  );
}
