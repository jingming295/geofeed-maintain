import type { CSSProperties } from "react";
import type { Moving } from "@/components/public/demo-state";
import { stripRuns, type City, type Tone } from "@/content/demo";
import { cn } from "@/lib/utils";

/*
 * The address strip as the public pages draw it (DESIGN.md "公开页 · Public
 * address strip"): 28 blocks from one side of the window to the other, half a
 * block past each edge, so the row plainly goes on. Decoration to a screen
 * reader: the legend and the sentences say all of it.
 */
const row = "-mx-[7px] flex gap-[3px] md:-mx-4 md:gap-1";
const block = "relative min-w-0 flex-1 rounded-[2px] border";

export const toneFill: Record<Tone, string> = {
  1: "bg-geo-1",
  2: "bg-geo-2",
  3: "bg-geo-3",
};

// What lies over the block that has moved while its place is wrong or about to
// change: an outline until somebody says where it is, then stripes, and a line
// to the first step, past the ruler and down to that step's top edge. Only these
// fade; the block under them takes its new gray at once.
const outline =
  "before:absolute before:-inset-px before:rounded-[2px] before:border before:border-draft-ink before:bg-geo-3 before:shadow-[0_0_0_2px_var(--draft-ink)] before:transition-opacity before:duration-200 before:ease-[cubic-bezier(0.2,0,0,1)]";
const line =
  "after:absolute after:left-1/2 after:top-full after:-ml-px after:mt-0.5 after:h-[42px] after:w-0.5 after:bg-draft-ink after:transition-opacity after:duration-200 after:ease-[cubic-bezier(0.2,0,0,1)] md:after:h-[46px]";
const stripes =
  "absolute -inset-px rounded-[2px] border border-draft-ink bg-[repeating-linear-gradient(135deg,var(--draft)_0_4px,var(--draft-wash)_4px_8px)] transition-opacity duration-200 ease-[cubic-bezier(0.2,0,0,1)]";

function MovingBlock({ look }: { look: Moving }) {
  const settled = look !== "asked" && look !== "changing";
  return (
    <span
      className={cn(
        block,
        // Rounder while a layer covers it, or its corners would show through.
        settled
          ? ["border-block-edge", toneFill[look]]
          : "rounded-[6px] border-draft-ink bg-geo-3",
        outline,
        look !== "asked" && "before:opacity-0",
        line,
        settled && "after:opacity-0",
      )}
    >
      <span className={cn(stripes, look !== "changing" && "opacity-0")} />
    </span>
  );
}

// A run is as wide as its share of the 28. That alone keeps the moving block
// over the first step up to a window of about 2100px. From there on the blocks
// before it take half the window, less what the steps take of their half, and
// it stays over the step on a screen of any width.
const before = stripRuns.slice(
  0,
  stripRuns.findIndex((run) => run.moving),
);
const blocksBefore = before.reduce((sum, run) => sum + run.blocks, 0);
const share = (run: (typeof stripRuns)[number]): CSSProperties => ({
  flex: `${run.blocks} 1 0`,
  minWidth: before.includes(run)
    ? `calc((50vw - 520px) * ${run.blocks} / ${blocksBefore})`
    : 0,
});

/** The demonstration's strip, or the one the page ends on: every block empty. */
export function PublicStrip({
  moving = "asked",
  blank = false,
}: {
  /** What the block that has moved looks like now. */
  moving?: Moving;
  blank?: boolean;
}) {
  return (
    <div aria-hidden="true" className={cn(row, "h-[46px] md:h-[58px]")}>
      {stripRuns.map((run, index) => (
        <span
          key={index}
          className="flex gap-px md:gap-0.5"
          style={
            blank ? { flex: `${run.blocks} 1 0`, minWidth: 0 } : share(run)
          }
        >
          {run.moving && !blank ? (
            <MovingBlock look={moving} />
          ) : (
            Array.from({ length: run.blocks }, (_, at) => (
              <span
                key={at}
                className={cn(
                  block,
                  "border-block-edge",
                  !blank && toneFill[run.tone],
                )}
              />
            ))
          )}
        </span>
      ))}
    </div>
  );
}

/** The names under the strip, each under its own run of blocks. */
export function PublicRuler({ cities }: { cities: Record<City, string> }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        row,
        "mt-1.5 text-[11.5px] leading-4 text-muted-foreground md:mt-[7px] md:text-[12px]",
      )}
    >
      {stripRuns.map((run, index) => (
        // The line and the space after it are inside, so that every run here is
        // exactly as wide as the one it stands under.
        <span key={index} style={share(run)}>
          <span
            className={cn(
              "block h-4 overflow-hidden border-l pl-1.5",
              run.city ? "border-foreground/25" : "border-border",
            )}
          >
            {run.city ? (
              // A name that does not fit goes to a second line, which this box
              // cuts off whole: never half a name. The empty box before it is
              // what lets it go there.
              <>
                <span className="inline-block w-0" />
                <span className="inline-block whitespace-nowrap">
                  {cities[run.city]}
                </span>
              </>
            ) : null}
          </span>
        </span>
      ))}
    </div>
  );
}
