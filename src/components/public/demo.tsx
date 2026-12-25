"use client";

import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import { Check, Loader2 } from "lucide-react";
import { ledgerFocus } from "@/components/app/page-header";
import {
  PublicRuler,
  PublicStrip,
  toneFill,
} from "@/components/public/address-strip";
import {
  nothingChosen,
  scene,
  walk,
  type DemoState,
  type FileLine,
  type Press,
} from "@/components/public/demo-state";
import { Sheet, SheetLine } from "@/components/public/sheet";
import { wide } from "@/components/public/wide";
import { Button } from "@/components/ui/button";
import {
  demoNetwork,
  places,
  publicFile,
  shopAddress,
  type City,
  type Shop,
} from "@/content/demo";
import type { HomeWords } from "@/content/words";
import { cn } from "@/lib/utils";

/*
 * The demonstration on the landing page (DESIGN.md "公开页 · Demo band"): one
 * block has moved, the public file still has it in the old place, and a shop
 * greets its people in the wrong language. The visitor says where the block is,
 * publishes, skips a week, and sees the shop change; all of it in this page's
 * memory. What each state shows and lets one press is `demo-state.ts`; this file
 * draws it, times it and moves the focus.
 *
 * What the server sends, and the browser draws first, is all that a visitor
 * without scripts ever sees: nothing chosen, and nothing that looks as if it
 * could be pressed. The places are plain text, and where a button will be, a
 * sentence says what it would do. The controls then take over in the same boxes,
 * so nothing moves when the script arrives.
 */
type Words = HomeWords["demo"];

/** How long publishing takes, and the week that is skipped. */
const WAIT_MS = 900;
/** Lets a screen reader say where the focus went before it hears what happened. */
const SPEAK_MS = 100;

const noopSubscribe = () => () => {};
const yes = () => true;
const no = () => false;

export function DemoBand({ words }: { words: Words }) {
  const scripted = useSyncExternalStore(noopSubscribe, yes, no);
  const [state, move] = useReducer(walk, nothingChosen);
  const now = scene(state, words);
  const spoken = useSpoken(now.spoken);
  const read = state.phase === "read";

  const band = useRef<HTMLElement>(null);
  const firstStep = useRef<HTMLHeadingElement>(null);
  const firstPlace = useRef<HTMLButtonElement>(null);
  const skipButton = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  function publish() {
    move({ type: "publish" });
    timer.current = setTimeout(() => {
      // A visitor who has gone on reading elsewhere keeps the focus there. On
      // nothing, or on what the band itself is in, it is still theirs to follow:
      // that is where Safari leaves it when a button is clicked.
      const at = document.activeElement;
      const elsewhere =
        at && !at.contains(band.current) && !band.current?.contains(at);
      flushSync(() => move({ type: "published" }));
      const next = skipButton.current;
      if (elsewhere || !next) return;
      next.focus({ preventScroll: true });
      // Only the keyboard needs to be shown where the focus went.
      if (next.matches(":focus-visible"))
        next.scrollIntoView({ block: "nearest" });
    }, WAIT_MS);
  }

  function skipWeek() {
    move({ type: "skip" });
    const visit = () => move({ type: "visited" });
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) visit();
    else timer.current = setTimeout(visit, WAIT_MS);
  }

  function startOver() {
    flushSync(() => move({ type: "restart" }));
    firstPlace.current?.focus({ preventScroll: true });
    // On a phone it is two screens up: bring it into view, its question too.
    firstPlace.current?.scrollIntoView({ block: "nearest" });
    firstStep.current?.scrollIntoView({ block: "nearest" });
  }

  return (
    <section
      ref={band}
      aria-labelledby="try"
      className="border-y border-border bg-card"
    >
      <h2 id="try" className="sr-only">
        {words.heading}
      </h2>
      <div
        className={cn(
          wide,
          "flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 pb-3 pt-4 md:pb-4 md:pt-5",
        )}
      >
        <p className="flex flex-wrap items-baseline gap-x-3 text-[14px] leading-[1.5] text-muted-foreground">
          <span className="font-mono text-[18px] font-medium text-foreground md:text-[20px]">
            {demoNetwork}
          </span>{" "}
          <span>{words.network}</span>
        </p>
        <ul
          aria-label={words.legend}
          className="flex flex-wrap gap-x-[13px] gap-y-0.5 text-[12.5px] text-muted-foreground md:gap-x-[18px] md:gap-y-1 md:text-[13px]"
        >
          {now.legend.map(({ country, tone, blocks }) => (
            <li key={country} className="flex items-center gap-[7px]">
              <span
                aria-hidden="true"
                className={cn(
                  "size-[11px] rounded-[2px] border border-block-edge",
                  toneFill[tone],
                )}
              />
              {country === "other" ? words.other : words.countries[country]}{" "}
              <span className="font-mono text-[12.5px] tabular-nums text-foreground">
                {blocks}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <PublicStrip moving={now.moving} />
      <PublicRuler cities={words.cities} />
      <div className={wide}>
        <ol className="mt-5 border-t border-border max-lg:-mx-5 md:mt-6 md:max-lg:-mx-12 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.26fr)_minmax(0,1fr)]">
          <Step
            number={1}
            title={words.step1.title}
            active={now.step === 1}
            heading={firstStep}
          >
            <Say id={scripted ? "ask" : undefined}>{words.step1.ask}</Say>
            <Places
              words={words}
              controls={
                scripted
                  ? {
                      ...now.places,
                      published: now.published,
                      first: firstPlace,
                      onPick: (city) => move({ type: "pick", city }),
                    }
                  : undefined
              }
            />
          </Step>
          <Step number={2} title={words.step2.title} active={now.step === 2}>
            <Say changes done={now.published}>
              {now.file.says}
            </Say>
            <PublicFile version={now.file.version} lines={now.file.lines} />
            {scripted ? (
              <Actions>
                <Action {...now.publish} onPress={publish}>
                  {now.publish.press === "busy" ? (
                    <Loader2
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : null}
                  {now.published ? <Check aria-hidden="true" /> : null}
                </Action>
              </Actions>
            ) : (
              <InPlaceOfButton>{words.publish}</InPlaceOfButton>
            )}
          </Step>
          <Step number={3} title={words.step3.title} active={now.step === 3}>
            <Say changes done={read}>
              {now.shop.says}
            </Say>
            <ShopWindow shop={now.shop} changed={read} />
            {scripted ? (
              <Actions>
                <Action
                  {...now.skip}
                  ref={skipButton}
                  onPress={read ? startOver : skipWeek}
                />
                <Week phase={state.phase} />
              </Actions>
            ) : (
              <InPlaceOfButton>{words.wait}</InPlaceOfButton>
            )}
          </Step>
        </ol>
      </div>
      {scripted ? (
        <p role="status" className="sr-only">
          {spoken}
        </p>
      ) : null}
    </section>
  );
}

/** What is read out, a moment after the step; undefined adds nothing to it. */
function useSpoken(sentence: string | undefined) {
  const [spoken, setSpoken] = useState("");
  useEffect(() => {
    if (sentence === undefined) return;
    const speak = () => setSpoken(sentence);
    const speaking = setTimeout(speak, sentence ? SPEAK_MS : 0);
    return () => clearTimeout(speaking);
  }, [sentence]);
  return spoken;
}

/**
 * A press counts once. A key held down would run through the whole walk, since
 * the focus moves on to the next button; and what the first click of a double
 * click leads to can be under the second.
 */
const pressOnce = (press: () => void) => ({
  onKeyDown: (event: KeyboardEvent) => {
    if (event.repeat && (event.key === "Enter" || event.key === " "))
      event.preventDefault();
  },
  onClick: (event: MouseEvent) => {
    if (event.detail < 2) press();
  },
});

/** A click beside the buttons, or on one that cannot be pressed now, keeps the focus. */
const keepFocus = (event: MouseEvent) => {
  if (!(event.target as Element).closest("button")) event.preventDefault();
};

const unavailable = (press: Press) => ({
  disabled: press !== "ready",
  focusableWhenDisabled: press === "busy",
});

function Step({
  number,
  title,
  active,
  heading,
  children,
}: {
  number: number;
  title: string;
  /** The step it is the visitor's turn to take. */
  active: boolean;
  heading?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "relative flex min-w-0 flex-col px-5 pb-6 pt-[18px] md:px-12 lg:px-7 lg:pb-8 lg:pt-5 lg:first:pl-0 lg:last:pr-0",
        number > 1 && "border-border max-lg:border-t lg:border-l",
        // The bar goes out to the right here and comes in from the left there.
        "before:absolute before:inset-x-0 before:-top-0.5 before:h-[3px] before:bg-foreground before:transition-[scale] before:duration-200 before:ease-[cubic-bezier(0.2,0,0,1)]",
        active ? "before:origin-left" : "before:origin-right before:scale-x-0",
      )}
    >
      <h3
        ref={heading}
        className={cn(
          "flex scroll-mt-6 items-baseline gap-[9px] text-[17px] font-semibold leading-[26px] tracking-[-0.01em]",
          !active && "text-muted-foreground",
        )}
      >
        <span className="font-mono text-[15px] font-normal">{number}</span>{" "}
        {title}
      </h3>
      {children}
    </li>
  );
}

// Side by side, every step's sentence is two lines tall, so the places, the file
// and the shop start level. Stacked, only the two that change keep room for the
// longest thing they say. The check in front of a step that is done has no room
// on the narrowest phones.
function Say({
  id,
  changes = false,
  done = false,
  children,
}: {
  id?: string;
  changes?: boolean;
  done?: boolean;
  children: ReactNode;
}) {
  return (
    <p
      id={id}
      className={cn(
        "mt-1.5 text-pretty text-[16px] leading-[1.5] lg:min-h-[3em]",
        changes && "max-md:min-h-[3em] max-md:[&:lang(zh)]:min-h-[1.5em]",
      )}
    >
      {done ? (
        <Check
          aria-hidden="true"
          className="mr-1.5 inline size-4 align-[-0.18em] text-success max-[360px]:hidden"
        />
      ) : null}
      {/* Alone in an element, like every text that changes or has an icon come
          and go beside it: a browser that translates the page puts its own
          elements in place of the text. React would still write to the text
          that is gone, or break the page putting an icon in front of it. */}
      <span>{children}</span>
    </p>
  );
}

const place =
  "flex h-[60px] flex-col justify-center px-[13px] leading-[1.35] lg:h-12 lg:flex-row lg:items-center lg:justify-between lg:gap-2.5 lg:px-4";

/** The four places: plain text until there are controls to choose one with. */
function Places({
  words,
  controls,
}: {
  words: Words;
  controls?: {
    chosen?: City;
    press: Press;
    published: boolean;
    first: Ref<HTMLButtonElement>;
    onPick: (city: City) => void;
  };
}) {
  return (
    <ul
      aria-labelledby={controls && "ask"}
      onMouseDown={controls && keepFocus}
      className="mt-3.5 grid grid-cols-2 gap-2 md:max-lg:grid-cols-4 lg:grid-cols-1"
    >
      {places.map(({ city, country }, index) => {
        const name = (
          <>
            <span className="text-[16px] font-medium">
              {words.cities[city]}
            </span>
            {/* A city that is its own country is named once. */}
            {words.cities[city] === words.countries[country] ? null : (
              <>
                {" "}
                <span className="text-[13px] text-muted-foreground lg:text-[14px]">
                  {words.countries[country]}
                </span>
              </>
            )}
          </>
        );
        if (!controls)
          return (
            <li key={city} className={place}>
              {name}
            </li>
          );
        const { chosen, press, published, first, onPick } = controls;
        return (
          <li key={city}>
            <Button
              ref={index === 0 ? first : undefined}
              variant="bare"
              aria-pressed={city === chosen}
              {...unavailable(press)}
              {...pressOnce(() => onPick(city))}
              className={cn(
                place,
                "w-full scroll-my-6 rounded-lg text-left transition-colors duration-[120ms] data-disabled:pointer-events-none",
                ledgerFocus,
                // The edge is a shadow, half of a chosen one's inside, so that
                // no word moves and the focus ring fits around it. A button
                // with the ring does not pale, or the ring would too.
                city !== chosen
                  ? "shadow-[0_0_0_1px] shadow-foreground/25 hover:bg-hover-wash data-disabled:not-focus-visible:opacity-50"
                  : published
                    ? "shadow-[0_0_0_1px,inset_0_0_0_1px] shadow-foreground"
                    : "bg-plus-wash shadow-[0_0_0_1px,inset_0_0_0_1px] shadow-draft-ink",
              )}
            >
              {name}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function PublicFile({
  version,
  lines,
}: {
  version: string;
  lines: readonly FileLine[];
}) {
  return (
    <Sheet
      head={[
        publicFile.name,
        <b key="version" className="font-medium text-foreground">
          {version}
        </b>,
      ]}
      className="mt-3.5 h-40 ring-1 ring-border"
    >
      {/* Nothing to the right of a line, so the longest one gets nearly all of it. */}
      <ul className="overflow-x-auto py-[5px] text-[min(12.5px,calc((100cqw-42px)/22))]">
        {lines.map(({ text, sign, moving }) => (
          <SheetLine
            key={text}
            sign={sign}
            className={cn(
              "w-max min-w-full whitespace-nowrap py-0.5 pl-[13px] pr-0.5 leading-[18.6px]",
              !moving && "text-muted-foreground",
              sign === "+" &&
                "animate-in fade-in-0 duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]",
            )}
          >
            {text}
          </SheetLine>
        ))}
      </ul>
    </Sheet>
  );
}

// Somebody else's website: a serif, its own language, and nothing to press.
function ShopWindow({
  shop: { lang, greeting, item, price, delivery },
  changed,
}: {
  shop: Shop;
  /** It greets people anew: what it says rises into the window. */
  changed: boolean;
}) {
  const rise =
    changed &&
    "animate-in fade-in-0 slide-in-from-bottom-2.5 duration-200 ease-[cubic-bezier(0.2,0,0,1)]";
  // What is for sale and its price share one line and one size, as large as
  // both fit: an average letter of a wide serif is 0.52 of its size.
  const size = `min(25px, calc((100cqw - 44px) / ${(0.52 * (item.length + price.length)).toFixed(2)}))`;
  return (
    <div
      lang={lang}
      className="@container mt-3.5 h-40 overflow-hidden rounded-lg ring-1 ring-foreground/25"
    >
      <p className="flex h-9 items-center justify-between gap-2.5 whitespace-nowrap border-b border-border px-[13px] text-[12px] leading-none text-muted-foreground">
        <span>{shopAddress}</span>{" "}
        <span key={greeting} className={cn(rise)}>
          {greeting}
        </span>
      </p>
      <div
        key={greeting}
        className={cn(
          "flex h-[123px] flex-col justify-center whitespace-nowrap px-4 font-serif",
          rise,
        )}
      >
        <p
          className="flex items-baseline justify-between gap-3 leading-[1.3]"
          style={{ fontSize: size }}
        >
          <span>{item}</span> <span>{price}</span>
        </p>
        <p className="mt-1.5 text-[15px] leading-[1.3] text-muted-foreground">
          {delivery}
        </p>
      </div>
    </div>
  );
}

const actionRow = "mt-3 flex h-12 items-center md:h-11";

/** As tall as the button that takes its place once there is a script for it. */
function InPlaceOfButton({ children }: { children: string }) {
  return (
    <p
      className={cn(
        actionRow,
        "text-[14px] leading-[1.5] text-muted-foreground",
      )}
    >
      <span className="text-pretty">{children}</span>
    </p>
  );
}

function Actions({ children }: { children: ReactNode }) {
  return (
    <div onMouseDown={keepFocus} className={cn(actionRow, "gap-4")}>
      {children}
    </div>
  );
}

/** One of the two buttons: the page's main button, blue when it is the next. */
function Action({
  ref,
  label,
  press,
  blue,
  onPress,
  children,
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  press: Press;
  blue: boolean;
  onPress: () => void;
  /** A mark in front of the label. */
  children?: ReactNode;
}) {
  return (
    <Button
      ref={ref}
      variant={blue ? "default" : "outline"}
      {...unavailable(press)}
      {...pressOnce(onPress)}
      className={cn(
        // As wide as the longest label, so nothing beside it moves.
        "h-12 min-w-[152px] scroll-my-6 px-5 text-[16px] has-[>svg]:px-5 md:h-11",
        // It keeps the focus, whose ring would pale with the button.
        press === "busy" && "text-muted-foreground data-disabled:opacity-100",
      )}
    >
      {children}
      {/* In an element of its own for the reason given in `Say`. */}
      <span>{label}</span>
    </Button>
  );
}

/** The week that is skipped, a square a day: one after the other they fill. */
function Week({ phase }: { phase: DemoState["phase"] }) {
  const gone = phase === "waiting" || phase === "read";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex gap-[3px]",
        !gone && phase !== "live" && "opacity-50",
      )}
    >
      {Array.from({ length: 7 }, (_, day) => (
        <span
          key={day}
          className="relative h-[18px] w-[9px] rounded-[2px] border border-block-edge"
        >
          <span
            className={cn(
              "absolute -inset-px rounded-[2px] bg-geo-1 transition-opacity duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]",
              !gone && "opacity-0",
            )}
            style={
              phase === "waiting"
                ? { transitionDelay: `${day * 120}ms` }
                : undefined
            }
          />
        </span>
      ))}
    </span>
  );
}
