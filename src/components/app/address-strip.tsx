"use client";

import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { OverviewStrips } from "@/infra/db/overview";
import type { StripChange } from "@/infra/db/pending-diff";
import type { StripPrefixView } from "@/infra/db/strip-prefix";
import { IntentLink } from "@/components/app/intent-link";
import { useStripOrder } from "@/components/app/strip-order";
import { call, MarkedCode } from "@/components/catalog/location-fields";
import { retiredWord } from "@/components/catalog/location-view";
import { Button } from "@/components/ui/button";
import { Name, Words } from "@/components/ui/words";
import { genericMessage } from "@/modules/catalog/messages";
import { cn } from "@/lib/utils";

/*
 * Address strip (story 8.4; EXPERIENCE.md "Component Patterns · Address
 * strip", DESIGN.md "Components · Address strip / Legend"). The strip answers
 * "where does this network live?": sparse records (≤ 160 prefixes) draw one
 * block per prefix, dense records draw city runs with a grain so a segment
 * still reads as "many prefixes". Hovering (or arrowing) lights up the whole
 * city — every segment that city occupies, not just the run under the
 * pointer — and the ruler names wide segments. Pinning keeps the highlight
 * and mounts the inspector card (story 8.5). A sparse block's annotation came
 * with the page, so its card needs no request; a dense strip has none, so the
 * card reads it by index the first time that prefix is pinned, never on hover.
 *
 * Data arrives once with the page: runs in CIDR order, per-prefix lists only
 * for sparse records (the payload is run-shaped for dense ones), country
 * totals as raw counts. The Top3+Other tone ranking is computed here in the
 * client, never assigned server-side, and the legend shares it so a swatch
 * and its blocks can never disagree.
 *
 * The strip draws its runs in the order the page's toggle chose (DESIGN.md
 * "Components · Strip order"): Address as they arrive, or Location, each place
 * gathered into one run. Every index below — the pin, the hover, the keys, the
 * cells and the card's "#k of N" — counts in the drawn order; only the dense
 * card's read translates it back to the server's address order.
 *
 * The strip itself stays written by hand: no shared component draws addresses
 * as blocks that answer to hovering, scrubbing and the arrow keys. Its card's
 * Copy line is the shared Button.
 */

/*
 * The payload is the server's `OverviewStrips` — one shape, one place, so a
 * wire change breaks the build instead of drifting. The type-only import
 * never reaches the client bundle. The wire's `dense` flag is deliberately
 * not consumed: the aggregate and the strips statements can answer from two
 * different READ COMMITTED snapshots inside one read, so the strip only ever
 * trusts what the runs themselves say (see below).
 */
export type StripRun = OverviewStrips["runs"][number];
type StripData = OverviewStrips;

/*
 * The strip's pure arithmetic and tone ranking live in `@/lib/client/strip`
 * (unit-tested there); the historical `CountryCount` export stays so the page
 * keeps importing it from this module.
 */
export type { CountryCount } from "@/lib/client/strip";
import {
  arrangeRuns,
  byCount,
  placeOf,
  rankTones,
  runIndexAt,
  runIndexAtX,
  sourceIndexAt,
  type ArrangedRun,
  type CountryCount,
  type StripOrder,
} from "@/lib/client/strip";

/*
 * The inspector card's answer (story 8.5): the pinned prefix's annotation in
 * `FeedSourceRow` synonym fields, plus the approximation flags. The five columns
 * join into the line the card shows and Copy line writes; the title reads the
 * stored names and the country or region's status instead, because a retired
 * country or region blanks the line, never the title.
 */
type StripPrefixPayload = StripPrefixView;

type StripDetail =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ok"; prefix: StripPrefixPayload };

// A 200 whose `prefix` does not carry every field is a failed read, never a
// half-rendered card: the values below reach a clipboard write and a link.
function stripPrefixPayload(value: unknown): StripPrefixPayload | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const text = (key: string) =>
    typeof raw[key] === "string" ? (raw[key] as string) : null;
  const strings = {
    cidr: text("cidr"),
    country: text("country"),
    countryName: text("countryName"),
    region: text("region"),
    city: text("city"),
    cityName: text("cityName"),
    postal: text("postal"),
  };
  if (Object.values(strings).some((value) => value === null)) return null;
  if (
    typeof raw.countryRetired !== "boolean" ||
    typeof raw.expandsTo !== "number" ||
    typeof raw.childWithin !== "boolean" ||
    typeof raw.parentAbove !== "boolean"
  )
    return null;
  return {
    ...strings,
    countryRetired: raw.countryRetired,
    expandsTo: raw.expandsTo,
    childWithin: raw.childWithin,
    parentAbove: raw.parentAbove,
  } as StripPrefixPayload;
}

const feedLineOf = (prefix: StripPrefixPayload): string =>
  [prefix.cidr, prefix.country, prefix.region, prefix.city, prefix.postal].join(
    ",",
  );

/*
 * Motion, same discipline as the shell (UX-DR: 120/160/200ms, opacity and
 * transform only, everything 0ms under prefers-reduced-motion). The component
 * injects its own copy so it never depends on the shell having mounted.
 */
const EASE = "cubic-bezier(0.2,0,0,1)";
const motionCss = `
@keyframes ledger-fade { from { opacity: 0 } }
.ledger-fade { animation: ledger-fade 200ms ${EASE} var(--d, 0ms) backwards }
@keyframes ledger-pop { from { opacity: 0; transform: translateY(4px) } }
.ledger-pop { animation: ledger-pop 160ms ${EASE} backwards }
@keyframes ledger-card-out { to { opacity: 0; transform: translateY(4px) } }
.ledger-card-out { animation: ledger-card-out 120ms ${EASE} forwards }
@keyframes ledger-caret-out { to { opacity: 0 } }
.ledger-caret-out { animation: ledger-caret-out 120ms ${EASE} forwards }
@media (prefers-reduced-motion: reduce) {
  .ledger-strip, .ledger-strip *, .ledger-strip *::before, .ledger-strip *::after {
    animation-duration: 0ms !important;
    animation-delay: 0ms !important;
    transition-duration: 0ms !important;
    transition-delay: 0ms !important;
  }
}
`;

const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

// DESIGN.md "Components · Button": the only qualified focus indicator is the
// 2px solid accent ring; the accent-soft halo is decoration.
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft";

// Hairline grain so a dense city segment still reads as "many prefixes".
const grain =
  "bg-[repeating-linear-gradient(90deg,transparent_0_3px,var(--strip-grain)_3px_4px)]";

// Draft change marks: orange stripes for additions, a dashed outline for
// withdrawals (DESIGN.md Colors — change semantics never introduce red).
const addedStripes =
  "bg-[repeating-linear-gradient(135deg,var(--draft)_0_2px,var(--draft-wash)_2px_4px)]";
const removedDashed = "border border-dashed border-draft-ink/70 bg-transparent";

/*
 * Past this many prefixes a sparse block's two 1px edges would eat its fill
 * (a light tone reads as a dark outline, and on a phone the blocks overflow
 * the row), so the blocks butt together with a grain line between them and
 * the edge moves out to the whole run. Every block stays its own target.
 * Decided by count, not measured width, so the first paint is already right.
 */
const fineBlocksAbove = 48;

// The block edge at run level. An outline, not a border: it takes no layout,
// so a run stays exactly as wide as its ruler column below.
const runEdge = "outline-1 -outline-offset-1 outline-block-edge";

// Static class strings — Tailwind cannot see computed class names.
const toneBg = {
  1: "bg-geo-1",
  2: "bg-geo-2",
  3: "bg-geo-3",
} as const;

/*
 * A retired country or region is marked wherever the strip names it (DESIGN.md
 * "Retired mark"): a place named by the country, and the country code. A city
 * is not a retired code, so a place named by its city carries no mark. What
 * the screen reader hears carries the word itself.
 */
const placeRetired = (run: StripRun): boolean =>
  !run.city && run.countryRetired;
const spokenPlaceOf = (run: StripRun): string =>
  placeRetired(run) ? `${placeOf(run)} ${retiredWord}` : placeOf(run);
const spokenCodeOf = (run: StripRun): string =>
  run.countryRetired ? `${run.country} ${retiredWord}` : run.country;

const cityKeyOf = (run: StripRun): string => `${run.country} ${run.city}`;

export function AddressStrip({
  asn,
  asnId,
  strip,
  countries,
  changes,
  initialOrder,
}: {
  asn: string;
  /** The record id: the inspector card's endpoint and Edit location target. */
  asnId: string;
  strip: StripData;
  countries: CountryCount[];
  /** Per-CIDR draft marks, wired from the card target's pending diff. */
  changes?: Record<string, StripChange>;
  /** The server's read of the order cookie, which the hydration starts from. */
  initialOrder: StripOrder;
}) {
  const order = useStripOrder(initialOrder);
  const runs = useMemo(
    () => arrangeRuns(strip.runs, order, countries),
    [strip.runs, order, countries],
  );
  const tones = useMemo(() => rankTones(countries), [countries]);

  const nameId = useId();
  const wrap = useRef<HTMLDivElement | null>(null);
  const runEls = useRef<(HTMLDivElement | null)[]>([]);
  const cellEls = useRef<(HTMLSpanElement | null)[]>([]);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const copyBtnRef = useRef<HTMLButtonElement | null>(null);
  // One focus handoff per pin: Enter (or a click) pins, and when the card's
  // buttons arrive the first one takes focus (EXPERIENCE · Inspector card).
  const focusedPin = useRef<number | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The fetch debounce: arrow-key pins browse, so their /strip-prefix read
  // trails the keys by a beat and repeats coalesce into one request.
  const fetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  // The pin whose annotation the card fetches. It follows the pin, but on its
  // own clock: an explicit pin (Enter/click) sets it at once, a keyboard pin
  // only after the debounce — and never while a different index is pinned, so
  // a stale debounced index can never fetch. `source` is the prefix's address
  // order index, the server's coordinate, fixed when it was pinned: the read
  // never depends on the drawn order, so switching it can never send the old
  // order's index before the pin resets.
  const [fetchAt, setFetchAt] = useState<{
    index: number;
    source: number;
  } | null>(null);
  const [detail, setDetail] = useState<StripDetail | null>(null);
  // Dense answers already read, by address order index, so pinning the same
  // prefix again costs nothing.
  const fetched = useRef(new Map<number, StripPrefixPayload>());
  const [copied, setCopied] = useState(false);
  // Where the active prefix sits inside the strip — measured in handlers, so
  // render never touches the DOM's geometry.
  const [geo, setGeo] = useState<{
    x: number;
    w: number;
    width: number;
  } | null>(null);
  // The card's measured width (320px until measured), so clamping uses the
  // real box even where `max-w` narrows it on a small viewport.
  const [cardW, setCardW] = useState(320);

  const active = pinned ?? hover;
  const activeRunIndex = active === null ? null : runIndexAt(runs, active);
  const activeRun = activeRunIndex === null ? null : runs[activeRunIndex];
  const activeCity = activeRun === null ? null : cityKeyOf(activeRun);

  /*
   * Everything below derives from the runs themselves, never from the other
   * statement's counts: a run that ships its CIDR list is drawable
   * block-per-block, and the strip's total is the runs' own sum. A snapshot
   * race between the two queries can therefore only change which mode the
   * strip picks, never leave it rendering zero blocks or clamping keyboard
   * navigation outside the payload it actually holds.
   */
  const dense = !runs.some((run) => run.cidrs);
  const total = runs.reduce((count, run) => count + run.length, 0);
  const fine = total > fineBlocksAbove;

  /*
   * One column per run, shared by the strip and the ruler so the two rows stay
   * column-identical: the run's share of the width, and before a new country
   * or region (Location order only) 3px more than the row's 3px gap, because
   * the third tone repeats (Germany and Other share it). The key carries the
   * order, so switching it mounts every segment anew and each fades in as on
   * the first load.
   */
  const columnOf = (run: ArrangedRun): CSSProperties => ({
    flex: `${run.length} 1 0`,
    ...(run.breakBefore ? { marginLeft: 3 } : {}),
  });
  const keyOf = (run: ArrangedRun) =>
    `${order}-${run.country}-${run.city}-${run.start}`;

  const track = useCallback(
    (index: number | null) => {
      if (index === null || !wrap.current) {
        setGeo(null);
        return;
      }
      const width = wrap.current.offsetWidth;
      if (dense) {
        const runIndex = runIndexAt(runs, index);
        const run = runs[runIndex];
        const el = runEls.current[runIndex];
        if (!run || !el) {
          setGeo(null);
          return;
        }
        const t = (index - run.start + 0.5) / run.length;
        setGeo({ x: el.offsetLeft + t * el.offsetWidth, w: 2, width });
        return;
      }
      const el = cellEls.current[index];
      setGeo(
        el
          ? {
              x: el.offsetLeft + el.offsetWidth / 2,
              w: el.offsetWidth + 2,
              width,
            }
          : null,
      );
    },
    [dense, runs],
  );

  // The indicator's offsets are cached in state, so a width change (the
  // sidebar's two widths, a window resize) has to re-measure the current
  // index — otherwise a pinned or hovered line keeps pointing at stale pixels.
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => track(active));
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, track]);

  /*
   * Story 8.5: the read for a prefix the page did not bring (dense strips,
   * first pin only) — with one refinement for keyboards: arrowing while pinned
   * is browsing, not inspecting, so those pins fetch on a short trailing
   * debounce (one request no matter how fast the keys repeat), while an
   * explicit pin (Enter or a click) fetches at once. The card's detail state
   * moves with the pin itself (see `pinAt`), so this effect only owns the fetch
   * and its abort: unpinning or pinning a different block cancels the in-flight
   * request, and hover never fetches (the 8.4 boundary). The strip keeps drawing
   * from the page's own payload while the card loads.
   */
  useEffect(() => {
    if (fetchAt === null || pinned !== fetchAt.index) return;
    const { source } = fetchAt;
    const controller = new AbortController();
    let active = true;
    // A failed read lets go of its target, so pinning the same prefix again
    // reads it again instead of waiting on "Loading…" forever. A re-pin made
    // while it was out goes too: its debounce would start a second read.
    const letGo = () => {
      if (fetchTimer.current) {
        clearTimeout(fetchTimer.current);
        fetchTimer.current = null;
      }
      setFetchAt(null);
    };
    void call(`/api/manage/asns/${asnId}/strip-prefix?index=${source}`, {
      signal: controller.signal,
    })
      .then(({ status, result }) => {
        if (!active) return;
        const payload =
          status === 200 && result?.code === 0
            ? stripPrefixPayload(
                (result.data as { prefix?: unknown } | undefined)?.prefix,
              )
            : null;
        if (payload) fetched.current.set(source, payload);
        setDetail(
          payload ? { state: "ok", prefix: payload } : { state: "failed" },
        );
        if (!payload) letGo();
      })
      .catch(() => {
        if (!active) return;
        setDetail({ state: "failed" });
        letGo();
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [fetchAt, pinned, asnId]);

  /*
   * A new strip payload, or the other order, is a new coordinate system: the
   * runs↔index mapping the pin, its detail, the copied mark and the hover were
   * built on is gone, so they reset together instead of pointing at whatever
   * now lives at the old index. A pinned card closes; when it held focus, the
   * strip takes it, as on Esc, so the arrow keys walk on from the first prefix
   * instead of focus dropping to the page. Focus anywhere else stays put.
   */
  useEffect(() => {
    if (cardRef.current?.contains(document.activeElement))
      wrap.current?.focus();
    if (fetchTimer.current) {
      clearTimeout(fetchTimer.current);
      fetchTimer.current = null;
    }
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    // The cancelled close would have let go of the focus handoff too; without
    // this, pinning the same index again would never hand focus to the card.
    focusedPin.current = null;
    fetched.current.clear();
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- a new
       arrangement invalidates the index-based pin state; resetting during
       render would read the stale mapping, and deferring it leaves a dead pin
       visible for a frame. */
    setPinned(null);
    setClosing(false);
    setDetail(null);
    setCopied(false);
    setHover(null);
  }, [runs]);

  // The card waits for its annotation so that it arrives whole, rather than
  // flashing "Loading…" and growing when the line and the buttons land; only a
  // slow read opens it early. Once open it stays open as the pin moves.
  const [cardOpen, setCardOpen] = useState(false);
  if (pinned === null && cardOpen) setCardOpen(false);
  if (pinned !== null && !cardOpen && detail && detail.state !== "loading")
    setCardOpen(true);
  const holding = pinned !== null && !cardOpen;
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => setCardOpen(true), 300);
    return () => clearTimeout(timer);
  }, [holding]);

  // An open card leaves before the pin lets go, because everything it shows is
  // read from the pin. Pinning again in that moment cancels the leaving.
  const closeCard = useCallback(() => {
    if (closeTimer.current) return;
    if (fetchTimer.current) {
      clearTimeout(fetchTimer.current);
      fetchTimer.current = null;
    }
    setClosing(true);
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      focusedPin.current = null;
      setClosing(false);
      setPinned(null);
      setDetail(null);
      setFetchAt(null);
      setCopied(false);
    }, 120);
  }, []);

  // A press anywhere outside the strip and its card puts the card away, the same
  // as Esc but without taking focus back: the press has just put it elsewhere.
  useEffect(() => {
    if (pinned === null) return;
    const onPress = (event: PointerEvent) => {
      if (wrap.current?.contains(event.target as Node)) return;
      setHover(null);
      closeCard();
    };
    document.addEventListener("pointerdown", onPress);
    return () => document.removeEventListener("pointerdown", onPress);
  }, [pinned, closeCard]);

  // Once the pin has let go, the highlight goes back to whatever is hovered.
  useEffect(() => {
    if (pinned === null) track(hover);
  }, [pinned, hover, track]);

  // The card's real width, for the horizontal clamp below.
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setCardW(el.offsetWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [pinned, cardOpen]);

  // Focus handoff: when the buttons arrive for the current pin, the first one
  // (Copy line) takes focus — once per pin, so re-rendering the card does not
  // steal focus back. A failed read leaves focus on the strip.
  useEffect(() => {
    if (pinned === null || detail?.state !== "ok") return;
    if (focusedPin.current === pinned) return;
    focusedPin.current = pinned;
    copyBtnRef.current?.focus();
  }, [pinned, detail]);

  // Neither the fetch debounce nor the 1.2s "Copied" confirmation ever
  // outlives the strip.
  useEffect(
    () => () => {
      if (fetchTimer.current) clearTimeout(fetchTimer.current);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      if (closeTimer.current) clearTimeout(closeTimer.current);
    },
    [],
  );

  // Zero-prefix records never reach the component today, but the honest empty
  // bar beats a crash if that ever changes.
  if (runs.length === 0)
    return (
      <div
        aria-hidden="true"
        className="h-8 rounded-sm border border-dashed border-border/60"
      />
    );

  const hoverAt = (index: number) => {
    setHover(index);
    // A pinned card stays on its block; hovering elsewhere must not move it.
    if (pinned === null) track(index);
  };
  const pinAt = (index: number | null, immediate = true) => {
    if (index === null && cardOpen) {
      closeCard();
      return;
    }
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setClosing(false);
    setPinned(index);
    // What the page brought or an earlier pin read needs no request. A read
    // is asked for, and remembered, by the prefix's address order index.
    const run = index === null ? null : runs[runIndexAt(runs, index)];
    const source = index === null ? null : sourceIndexAt(runs, index);
    const known =
      index === null || source === null
        ? undefined
        : (run?.details?.[index - (run?.start ?? 0)] ??
          fetched.current.get(source));
    // The card's read state is part of the pin, not a side effect of it: a
    // new pin starts ready or loading, no pin carries no detail. The focus
    // handoff marker resets with the pin so re-pinning the same block still
    // lands focus on the card's first button, and a pending confirmation from
    // the previous pin dies with it (no fake "Copied" on the next card).
    setDetail(
      index === null
        ? null
        : known
          ? { state: "ok", prefix: known }
          : { state: "loading" },
    );
    setCopied(false);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    // Every new pin invalidates whatever fetch was pending or in flight:
    // the timer is dropped (an explicit pin never waits behind a debounce)
    // and the fetch target moves with it.
    if (fetchTimer.current) {
      clearTimeout(fetchTimer.current);
      fetchTimer.current = null;
    }
    if (index === null || source === null) {
      focusedPin.current = null;
      setFetchAt(null);
      track(hover);
      return;
    }
    // Arrowing between pins browses, so focus stays on the strip: the card's
    // answer can arrive at once now, and must not take the next key press.
    if (!immediate) focusedPin.current = index;
    // The same pin again keeps its target, so a read already in flight for it
    // carries on instead of starting over.
    const target = (current: { index: number; source: number } | null) =>
      current?.index === index && current.source === source
        ? current
        : { index, source };
    if (known) {
      setFetchAt(null);
    } else if (immediate) {
      // Enter and a click are intent: fetch this block now, no debounce.
      setFetchAt(target);
    } else {
      // A keyboard pin browses: the fetch trails the keys by a beat so
      // repeats coalesce into one request, while the highlight and the
      // card's loading state follow at once.
      fetchTimer.current = setTimeout(() => {
        fetchTimer.current = null;
        setFetchAt(target);
      }, 180);
    }
    track(index);
  };
  const leave = () => {
    setHover(null);
    track(pinned);
  };

  const move = (to: number) => {
    const next = Math.min(Math.max(to, 0), total - 1);
    // A keyboard move while pinned re-pins on the debounced fetch path; with
    // no pin it is only a hover, and hover never fetches at all.
    if (pinned !== null) pinAt(next, false);
    else hoverAt(next);
  };

  // The dense coordinate arithmetic — the same clientX→index math from
  // `@/lib/client/strip` — serves the hover scrub and the touch/click pin
  // alike, so a tap never depends on a hover event having landed first.
  const scrubOver = (run: StripRun, event: ReactMouseEvent<HTMLDivElement>) => {
    hoverAt(
      runIndexAtX(
        run,
        event.clientX,
        event.currentTarget.getBoundingClientRect(),
      ),
    );
  };

  // Copy line writes the five-column annotation to the real clipboard; only a
  // resolved write may show "Copied" (1.2s), so a rejected write keeps the
  // original label instead of a fake confirmation. A browser with no clipboard
  // API at all never enters the chain — the label simply stays "Copy line".
  const copyLine = () => {
    if (detail?.state !== "ok") return;
    if (typeof navigator.clipboard?.writeText !== "function") return;
    const text = feedLineOf(detail.prefix);
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {
        // No fake confirmation; the label stays "Copy line".
      });
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Esc closes the card from anywhere inside the strip — including the
    // card's own buttons — and hands focus back to the trigger strip.
    if (event.key === "Escape") {
      if (pinned !== null) {
        pinAt(null);
        wrap.current?.focus();
        event.preventDefault();
      }
      return;
    }
    // Inside the card its own controls own their keys: an Enter on Copy line
    // must click the button, not also unpin the card underneath it.
    if (cardRef.current?.contains(event.target as Node)) return;
    const runIndex = active === null ? null : runIndexAt(runs, active);
    if (event.key === "ArrowRight" && event.shiftKey)
      move(runIndex === null ? 0 : (runs[runIndex + 1]?.start ?? total - 1));
    else if (event.key === "ArrowLeft" && event.shiftKey)
      move(
        runIndex === null ? 0 : (runs[Math.max(runIndex - 1, 0)]?.start ?? 0),
      );
    else if (event.key === "ArrowRight") move((active ?? -1) + 1);
    else if (event.key === "ArrowLeft") move((active ?? total) - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(total - 1);
    else if (event.key === "Enter" && active !== null)
      pinAt(pinned === null ? active : null);
    else return;
    event.preventDefault();
  };

  const describe = (index: number): string => {
    const run = runs[runIndexAt(runs, index)];
    if (!run) return "";
    const place = spokenPlaceOf(run);
    if (dense) return `#${index - run.start + 1} of ${run.length} in ${place}`;
    const cidr = run.cidrs?.[index - run.start];
    const change = cidr !== undefined ? changes?.[cidr] : undefined;
    const word =
      change === "added"
        ? ", added in draft"
        : change === "removed"
          ? ", withdrawn in draft"
          : "";
    return `${cidr ?? ""}, ${place}, ${spokenCodeOf(run)}${word}`;
  };

  // The group label carries the text summary (EXPERIENCE): total, the two
  // largest places, and everything else folded into one count.
  const summary = (() => {
    const byPlace = new Map<string, number>();
    for (const run of runs) {
      const place = spokenPlaceOf(run);
      byPlace.set(place, (byPlace.get(place) ?? 0) + run.length);
    }
    const ranked = [...byPlace].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
    );
    const named = ranked.slice(0, 2).map(([place, n]) => `${place} ${n}`);
    const rest = ranked.slice(2).reduce((n, [, count]) => n + count, 0);
    const parts = rest > 0 ? [...named, `Other ${rest}`] : named;
    const head = `${total.toLocaleString("en-US")} ${
      total === 1 ? "prefix" : "prefixes"
    }`;
    return parts.length > 0 ? `${head} · ${parts.join(" · ")}` : head;
  })();

  const anchor = active !== null && geo ? geo : null;
  // The card's centre is clamped inside the strip (the mock's anchor.card
  // arithmetic), measured against the card's real width so a `max-w` narrowed
  // card on a small viewport stays honest too.
  const cardCenter = anchor
    ? Math.min(
        Math.max(anchor.x, cardW / 2),
        Math.max(anchor.width - cardW / 2, cardW / 2),
      )
    : null;
  // The pinned block's run — the card's heading, dense reading and tone chip
  // all read from it, exactly like the strip's own highlight.
  const pinnedRun = pinned === null ? null : runs[runIndexAt(runs, pinned)];
  const pinnedPlace = pinnedRun === null ? "" : placeOf(pinnedRun);
  const pinnedCidr =
    pinned !== null && pinnedRun && !dense
      ? pinnedRun.cidrs?.[pinned - pinnedRun.start]
      : undefined;
  const prefix = detail?.state === "ok" ? detail.prefix : null;
  // The heading reads "City, Country"; a country-level annotation has no
  // city, so the country stands alone instead of repeating itself. It names
  // where the prefix is stored, so a retired country or region keeps its city
  // here and wears the retired mark, while the line below prints what the
  // feed does: nothing but the prefix. The answer is read first, the run's
  // own names until it arrives.
  const pinnedHeading = prefix
    ? {
        city: prefix.cityName,
        countryName: prefix.countryName,
        countryRetired: prefix.countryRetired,
      }
    : pinnedRun;

  return (
    /* eslint-disable-next-line jsx-a11y/role-supports-aria-props --
       the 8.5 plan and EXPERIENCE require the trigger strip itself to carry
       aria-expanded; the group role is the keyboard contract and stays. */
    <div
      ref={wrap}
      tabIndex={0}
      role="group"
      aria-expanded={pinned !== null}
      aria-labelledby={nameId}
      onMouseLeave={leave}
      onBlur={leave}
      onKeyDown={onKeyDown}
      className={cn(
        // No `outline-none` here: it would set --tw-outline-style to none on
        // the same element and void the solid focus ring above (Tailwind v4).
        "ledger-strip relative rounded-[4px]",
        focusRing,
      )}
    >
      <Name id={nameId}>
        {`${asn} address space, ${summary}. Use arrow keys to inspect, Shift to jump between cities.`}
      </Name>
      {/* `precedence` hoists this into <head> (React 19), out of the strip's
          own markup — the same injection rule the shell and the toast use. */}
      <style href="ledger-strip-motion" precedence="medium">
        {motionCss}
      </style>
      <div className="relative flex h-8 gap-[3px]">
        {runs.map((run, runIndex) => {
          const tone = tones.get(run.country) ?? 3;
          const dimmed =
            activeCity !== null && cityKeyOf(run) !== activeCity
              ? "opacity-20"
              : "";
          const enter = delay(Math.min(runIndex, 8) * 40);
          return dense ? (
            <div
              key={keyOf(run)}
              ref={(el) => {
                runEls.current[runIndex] = el;
              }}
              onMouseMove={(event) => scrubOver(run, event)}
              onClick={(event) => {
                // Dense touch/click pins from the tap's own coordinates —
                // the scrubOver math — so a finger tap lands even when no
                // hover ever set an index.
                const index = runIndexAtX(
                  run,
                  event.clientX,
                  event.currentTarget.getBoundingClientRect(),
                );
                pinAt(pinned === index ? null : index);
              }}
              className={cn(
                "ledger-fade flex min-w-0 cursor-crosshair overflow-hidden rounded-[2px] transition-opacity duration-[120ms]",
                toneBg[tone],
                grain,
                runEdge,
                dimmed,
              )}
              style={{ ...columnOf(run), ...enter }}
            />
          ) : (
            <div
              key={keyOf(run)}
              className={cn(
                "ledger-fade flex min-w-0 transition-opacity duration-[120ms]",
                fine ? cn("overflow-hidden rounded-[2px]", runEdge) : "gap-px",
                dimmed,
              )}
              style={{ ...columnOf(run), ...enter }}
            >
              {(run.cidrs ?? []).map((cidr, k) => {
                const index = run.start + k;
                const change = changes?.[cidr];
                return (
                  <span
                    key={cidr}
                    ref={(el) => {
                      cellEls.current[index] = el;
                    }}
                    onMouseEnter={() => hoverAt(index)}
                    onClick={() => pinAt(pinned === index ? null : index)}
                    className={cn(
                      "min-w-0 flex-1 cursor-pointer transition-opacity duration-[120ms]",
                      fine
                        ? cn(
                            "border-r border-strip-grain last:border-r-0",
                            // Stripes restart in every block, which is noise
                            // this narrow: an addition reads as flat draft.
                            change === "added"
                              ? "bg-draft"
                              : change === "removed"
                                ? "border-y border-dashed border-y-draft-ink/70 bg-transparent"
                                : toneBg[tone],
                          )
                        : cn(
                            "rounded-[1.5px] border",
                            change === "added"
                              ? addedStripes
                              : change === "removed"
                                ? removedDashed
                                : cn(toneBg[tone], "border-block-edge"),
                          ),
                    )}
                  />
                );
              })}
            </div>
          );
        })}
        {/* Dense: a scrub line that tracks the pointer 1:1 — no easing, or it
            lags behind the hand. Sparse: an underline that glides between
            blocks (120ms, the one transition either indicator gets). */}
        {anchor && dense ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-[5px] -top-[5px] left-0 w-[2px] rounded-full bg-foreground"
            style={{ transform: `translateX(${anchor.x - 1}px)` }}
          />
        ) : null}
        {anchor && !dense ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-[5px] left-0 h-[2px] rounded-full bg-foreground transition-transform duration-[120ms]"
            style={{
              width: anchor.w,
              transform: `translateX(${anchor.x - anchor.w / 2}px)`,
              transitionTimingFunction: EASE,
            }}
          />
        ) : null}
      </div>

      {/* Inspector card (story 8.5, EXPERIENCE · Component Patterns, DESIGN ·
          Components · Inspector card): a 320px white card above the pinned
          block, popover shadow, caret pointing at the block. Mounted only
          while pinned; its annotation is fetched once per pin. */}
      {cardOpen &&
      pinned !== null &&
      anchor &&
      pinnedRun &&
      cardCenter !== null ? (
        <div
          ref={cardRef}
          className="pointer-events-none absolute bottom-[calc(100%+14px)] left-0 z-20 w-[320px] max-w-[calc(100vw-2.5rem)] transition-transform duration-[160ms]"
          style={{
            transform: `translateX(${cardCenter - cardW / 2}px)`,
            transitionTimingFunction: EASE,
          }}
        >
          {/* The entrance animation lives on the card (and the caret below),
              not on this positioning box: a keyframe transform here would
              interpolate the translateX from zero and fly the card in from
              the strip's left edge on every pin. */}
          <div
            className={cn(
              closing ? "ledger-card-out" : "ledger-pop pointer-events-auto",
              "overflow-hidden rounded-[12px] bg-popover text-left shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_12px_32px_-12px_rgba(0,0,0,0.28)]",
            )}
          >
            <div className="flex items-start justify-between gap-3 px-3.5 pb-2 pt-3">
              <div className="min-w-0">
                <Words
                  as="p"
                  className="truncate font-mono text-[13px] font-semibold leading-[1.4]"
                >
                  {prefix?.cidr ?? pinnedCidr ?? "…"}
                </Words>
                <Words
                  as="p"
                  className="mt-0.5 text-[12px] leading-[1.5] text-muted-foreground"
                >
                  {pinnedHeading?.city ? `${pinnedHeading.city}, ` : null}
                  <MarkedCode
                    text={pinnedHeading?.countryName ?? ""}
                    retired={pinnedHeading?.countryRetired ?? false}
                  />
                </Words>
                {/* Dense reading: the run is the only address the strip has,
                    so the card names the position inside it. */}
                {dense ? (
                  <Words
                    as="p"
                    className="mt-0.5 font-mono text-[11.5px] leading-[1.4] text-muted-foreground tabular-nums"
                  >
                    #{pinned - pinnedRun.start + 1} of {pinnedRun.length} in{" "}
                    <MarkedCode
                      text={pinnedPlace}
                      retired={placeRetired(pinnedRun)}
                    />
                  </Words>
                ) : null}
              </div>
              <span className="flex shrink-0 items-center gap-1.5 text-[11px] leading-[1.4] text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 rounded-[1.5px]",
                    toneBg[tones.get(pinnedRun.country) ?? 3],
                  )}
                />
                <MarkedCode
                  text={pinnedRun.country}
                  retired={pinnedRun.countryRetired}
                />
              </span>
            </div>
            <div className="px-3.5">
              {prefix ? (
                <p
                  // Another line is another element, its title included.
                  key={feedLineOf(prefix)}
                  className="truncate rounded-[6px] bg-background px-2 py-1.5 font-mono text-[11.5px] leading-[1.75] text-foreground"
                  title={feedLineOf(prefix)}
                >
                  {feedLineOf(prefix)}
                </p>
              ) : (
                <Words
                  as="p"
                  className="rounded-[6px] bg-background px-2 py-1.5 font-mono text-[11.5px] leading-[1.75] text-muted-foreground"
                >
                  {detail?.state === "failed" ? genericMessage : "Loading…"}
                </Words>
              )}
            </div>
            {/* Honest approximations only (Design Notes): the wide count is
                mask arithmetic and the overlap note names the local child —
                real bytes come from real generation (8.6 wires the diff). */}
            {prefix && prefix.expandsTo > 1 ? (
              <Words
                as="p"
                className="px-3.5 pt-1.5 text-[11.5px] leading-[1.4] text-muted-foreground"
              >
                Expands to{" "}
                <span className="font-mono tabular-nums">
                  {prefix.expandsTo.toLocaleString("en-US")}
                </span>{" "}
                /24 lines when published.
              </Words>
            ) : null}
            {prefix && prefix.childWithin ? (
              <p className="px-3.5 pt-1.5 text-[11.5px] leading-[1.4] text-muted-foreground">
                A more specific prefix owns part of this range.
              </p>
            ) : null}
            {detail?.state !== "failed" ? (
              <div
                className={cn(
                  "mt-2.5 flex items-center justify-end gap-1 border-t border-border px-3.5 py-2 text-[11.5px]",
                  !prefix && "invisible",
                )}
              >
                <Button
                  ref={copyBtnRef}
                  variant="bare"
                  disabled={!prefix}
                  onClick={copyLine}
                  className={cn(
                    "whitespace-nowrap rounded-[6px] px-1.5 py-0.5 text-primary transition-colors duration-[120ms] hover:bg-primary/10",
                    focusRing,
                  )}
                >
                  {copied ? "Copied" : "Copy line"}
                </Button>
                <IntentLink
                  href={`/manage/asns/${asnId}${prefix ? `?prefix=${encodeURIComponent(prefix.cidr)}` : ""}`}
                  prefetch={false}
                  className={cn(
                    "whitespace-nowrap rounded-[6px] px-1.5 py-0.5 text-primary transition-colors duration-[120ms] hover:bg-primary/10",
                    focusRing,
                  )}
                >
                  Edit location
                </IntentLink>
              </div>
            ) : null}
          </div>
          {/* The caret points at the exact block the card was pinned to. */}
          <span
            aria-hidden="true"
            className={cn(
              closing ? "ledger-caret-out" : "ledger-pop",
              "absolute -bottom-[5px] left-[calc(50%-5px)] size-2.5 bg-popover shadow-[1px_1px_0_0_rgba(0,0,0,0.08)] transition-transform duration-[160ms]",
            )}
            style={{
              transform: `translateX(${anchor.x - cardCenter}px) rotate(45deg)`,
              transitionTimingFunction: EASE,
            }}
          />
        </div>
      ) : null}

      {/* City ruler: every run gets a tick; wide runs (≥ 8% of the strip)
          and the active city get their name. A run named by a retired
          country or region wears the mark, which fits with the name or goes
          with it. Every tick holds its name all the time and only its look
          changes: nothing is written while the pointer moves, so the names a
          browser has translated stay translated. A tick with another count in
          its `title` is another element. */}
      <div className="mt-2 flex h-4 gap-[3px] text-[11px] leading-4">
        {runs.map((run) => {
          const on = activeCity !== null && cityKeyOf(run) === activeCity;
          const wide = run.length / total >= 0.08;
          return (
            <div
              key={`${keyOf(run)}-${run.length}`}
              title={`${spokenPlaceOf(run)} · ${run.length}`}
              onMouseEnter={() => hoverAt(run.start)}
              className="min-w-0"
              style={columnOf(run)}
            >
              {/* Padding and border live inside, so this column is exactly as
                  wide as its strip segment above. */}
              <div
                className={cn(
                  "h-4 border-l pl-1.5 transition-colors duration-[120ms]",
                  on
                    ? "truncate border-foreground font-medium text-foreground"
                    : "overflow-hidden border-border text-muted-foreground",
                )}
              >
                {/* A name that does not fit wraps onto a second line, which
                    the 16px box clips: the tick stays clean instead of
                    reading "Ts…". The zero-width first box makes that wrap
                    possible; hover still names the city, and so does `title`. */}
                <span className={on ? "hidden" : "inline-block w-0"} />
                <span
                  className={
                    on
                      ? undefined
                      : cn(
                          "inline-block whitespace-nowrap",
                          !wide && "invisible",
                        )
                  }
                >
                  <MarkedCode text={placeOf(run)} retired={placeRetired(run)} />
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <p className="heard-only" aria-live="polite">
        <Words>{active === null ? "" : describe(active)}</Words>
      </p>
    </div>
  );
}

/*
 * The country legend (DESIGN.md "Components · Legend"): swatch, name, count —
 * Top 3 by prefix count, everything else folded into "Other" on the third
 * tone. Text always carries the meaning; the swatch never works alone. A
 * country or region ISO 3166 no longer lists wears the retired mark after its
 * name, the same word the location lists use.
 */
export function AddressLegend({
  countries,
  showDraft = false,
}: {
  countries: CountryCount[];
  /** Some block on the page wears a draft mark, so the mark needs a name. */
  showDraft?: boolean;
}) {
  if (countries.length === 0) return null;
  const tones = rankTones(countries);
  const sorted = [...countries].sort(byCount);
  const top = sorted.slice(0, 3);
  const otherCount = sorted
    .slice(3)
    .reduce((total, country) => total + country.prefixes, 0);

  const entry = (
    key: string,
    name: string,
    retired: boolean,
    count: number,
    className: string,
  ) => (
    <span key={key} className="inline-flex items-center gap-1.5">
      <span
        aria-hidden="true"
        className={cn("size-2 rounded-[1.5px]", className)}
      />
      <MarkedCode text={name} retired={retired} />
      <span className="font-mono tabular-nums">
        {count.toLocaleString("en-US")}
      </span>
    </span>
  );

  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
      {top.map((country) =>
        entry(
          country.code,
          country.name,
          country.retired,
          country.prefixes,
          toneBg[tones.get(country.code) ?? 3],
        ),
      )}
      {sorted.length > 3
        ? entry("other", "Other", false, otherCount, toneBg[3])
        : null}
      {showDraft ? (
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-2 rounded-[1.5px] bg-draft"
          />
          Draft
        </span>
      ) : null}
    </p>
  );
}
