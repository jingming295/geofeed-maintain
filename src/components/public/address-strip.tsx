import type { CSSProperties } from "react";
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

// The block that has moved, and the line that leads from it to the first step:
// past the ruler, down to that step's top edge.
const moving =
  "border-draft-ink bg-geo-3 shadow-[0_0_0_2px_var(--draft-ink)] after:absolute after:left-1/2 after:top-full after:-ml-px after:mt-0.5 after:h-[42px] after:w-0.5 after:bg-draft-ink md:after:h-[46px]";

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
export function PublicStrip({ blank = false }: { blank?: boolean }) {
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
          {Array.from({ length: run.blocks }, (_, at) => (
            <span
              key={at}
              className={cn(
                block,
                run.moving && !blank ? moving : "border-block-edge",
                !run.moving && !blank && toneFill[run.tone],
              )}
            />
          ))}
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
