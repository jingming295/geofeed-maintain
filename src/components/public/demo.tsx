import type { ReactNode } from "react";
import {
  PublicRuler,
  PublicStrip,
  toneFill,
} from "@/components/public/address-strip";
import { wide } from "@/components/public/frame";
import { Sheet, SheetLine } from "@/components/public/sheet";
import {
  demoNetwork,
  legend,
  movingBlock,
  places,
  publicFile,
  shop,
} from "@/content/demo";
import type { HomeWords } from "@/content/words";
import { cn } from "@/lib/utils";

/*
 * The demonstration on the landing page (DESIGN.md "公开页 · Demo band"), as it
 * stands before anything is chosen: one block has moved, the public file still
 * has it in the old place, and a shop still greets its people in the wrong
 * language. This is all a visitor without scripts ever sees, so nothing here
 * looks as if it could be pressed: the places are plain text, and where a button
 * will be, a sentence says what it would do. The script that ticket 2 adds takes
 * over in the same boxes, so nothing moves when it arrives.
 */
export function DemoBand({ words }: { words: HomeWords["demo"] }) {
  return (
    <section aria-labelledby="try" className="border-y border-border bg-card">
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
          {legend.map(({ country, tone, blocks }) => (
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
      <PublicStrip />
      <PublicRuler cities={words.cities} />
      <div className={wide}>
        <ol className="mt-5 border-t border-border max-lg:-mx-5 md:mt-6 md:max-lg:-mx-12 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.26fr)_minmax(0,1fr)]">
          <Step number={1} title={words.step1.title} active>
            <Say>{words.step1.ask}</Say>
            <Places words={words} />
          </Step>
          <Step number={2} title={words.step2.title}>
            <Say changes>{words.step2.idle}</Say>
            <PublicFile />
            <InPlaceOfButton>{words.publish}</InPlaceOfButton>
          </Step>
          <Step number={3} title={words.step3.title}>
            <Say changes>{words.step3.idle}</Say>
            <Shop />
            <InPlaceOfButton>{words.wait}</InPlaceOfButton>
          </Step>
        </ol>
      </div>
    </section>
  );
}

function Step({
  number,
  title,
  active = false,
  children,
}: {
  number: number;
  title: string;
  /** The step it is the visitor's turn to take. */
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "relative flex min-w-0 flex-col px-5 pb-6 pt-[18px] md:px-12 lg:px-7 lg:pb-8 lg:pt-5 lg:first:pl-0 lg:last:pr-0",
        number > 1 && "border-border max-lg:border-t lg:border-l",
        active &&
          "before:absolute before:inset-x-0 before:-top-0.5 before:h-[3px] before:bg-foreground",
      )}
    >
      <h3
        className={cn(
          "flex items-baseline gap-[9px] text-[17px] font-semibold leading-[26px] tracking-[-0.01em]",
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
// and the shop start level. Stacked, only the two that change later keep room for
// the longest thing they will say.
function Say({
  changes = false,
  children,
}: {
  changes?: boolean;
  children: ReactNode;
}) {
  return (
    <p
      className={cn(
        "mt-1.5 text-pretty text-[16px] leading-[1.5] lg:min-h-[3em]",
        changes && "max-md:min-h-[3em] max-md:[&:lang(zh)]:min-h-[1.5em]",
      )}
    >
      {children}
    </p>
  );
}

function Places({ words }: { words: HomeWords["demo"] }) {
  return (
    <ul className="mt-3.5 grid grid-cols-2 gap-2 md:max-lg:grid-cols-4 lg:grid-cols-1">
      {places.map(({ city, country }) => (
        <li
          key={city}
          className="flex h-[60px] flex-col justify-center px-[13px] leading-[1.35] lg:h-12 lg:flex-row lg:items-center lg:justify-between lg:gap-2.5 lg:px-4"
        >
          <span className="text-[16px] font-medium">{words.cities[city]}</span>
          {/* A city that is its own country is named once. */}
          {words.cities[city] === words.countries[country] ? null : (
            <span className="text-[13px] text-muted-foreground lg:text-[14px]">
              {words.countries[country]}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function PublicFile() {
  return (
    <Sheet
      head={[
        publicFile.name,
        <b key="version" className="font-medium text-foreground">
          {publicFile.version}
        </b>,
      ]}
      className="mt-3.5 h-40 ring-1 ring-border"
    >
      <ul className="overflow-x-auto py-[5px] text-[min(12.5px,calc((100cqw-42px)/22))]">
        {publicFile.lines.map((line) => {
          const marked = line.startsWith(`${movingBlock},`);
          return (
            <SheetLine
              key={line}
              sign={marked ? "›" : undefined}
              className={cn(
                "w-max min-w-full whitespace-nowrap px-[13px] py-0.5 leading-[18.6px]",
                !marked && "text-muted-foreground",
              )}
            >
              {line}
            </SheetLine>
          );
        })}
      </ul>
    </Sheet>
  );
}

// Somebody else's website: a serif, its own language, and nothing to press.
function Shop() {
  return (
    <div
      lang={shop.lang}
      className="mt-3.5 h-40 overflow-hidden rounded-lg ring-1 ring-foreground/25"
    >
      <p className="flex h-9 items-center justify-between gap-2.5 whitespace-nowrap border-b border-border px-[13px] text-[12px] leading-none text-muted-foreground">
        <span>{shop.address}</span> <span>{shop.greeting}</span>
      </p>
      <div className="flex h-[123px] flex-col justify-center whitespace-nowrap px-4 font-serif">
        <p className="flex items-baseline justify-between gap-3 text-[25px] leading-[1.3]">
          <span>{shop.item}</span> <span>{shop.price}</span>
        </p>
        <p className="mt-1.5 text-[15px] leading-[1.3] text-muted-foreground">
          {shop.delivery}
        </p>
      </div>
    </div>
  );
}

/** As tall as the button that takes its place once there is a script for it. */
function InPlaceOfButton({ children }: { children: string }) {
  return (
    <p className="mt-3 flex h-12 items-center text-[14px] leading-[1.5] text-muted-foreground md:h-11">
      <span className="text-pretty">{children}</span>
    </p>
  );
}
