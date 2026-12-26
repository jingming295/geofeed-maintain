import { ChevronRight } from "lucide-react";
import type { OperatorLogEvent } from "@/infra/db/overview";
import { OperatorLogFresh } from "@/components/app/operator-log-fresh";
import { Name, Words } from "@/components/ui/words";

/*
 * Operator log (story 8.8; EXPERIENCE · Component Patterns · Operator log,
 * DESIGN.md "Components · Operator log"). The Overview right column's plain
 * ledger: three borderless mono columns — UTC time, verb (publish carries the
 * accent blue, the one colour action gets), object plus note. Every entry is
 * server-computed from a real row (a succeeded job's version, or the actor's
 * own `mfa_login` audit row); syncs and edits never appear, because no event
 * row exists for them. An honest "No events yet." answers an empty account,
 * and a failed read degrades to a sanitized line, never to invented events.
 *
 * Time and note wear ink-secondary rather than the mock's tertiary: the
 * accessibility floor reserves ink-tertiary for decoration, and both carry
 * readable facts (the timestamp, the version's line count).
 */

// The 44px time column fits minutes and short days, never a full stamp.
const logTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
});
const logDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});
// The full UTC timestamp rides along as the traceable fact behind the column.
const logFull = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

// About the Pending diff card's height: the log sits beside the card, and more
// rows would run past it and make the page scroll for the log alone.
const foldAfter = 5;

const utcDay = (value: Date): string => value.toISOString().slice(0, 10);

const number = (value: number): string => value.toLocaleString("en-US");

/** One entry: time, verb, then object over note (DESIGN.md · Operator log). */
function LogRow({ event, today }: { event: OperatorLogEvent; today: string }) {
  const what = event.kind === "publish" ? `AS${event.asNumber}` : "";
  // The publish note is the real version and its real line count; a sign-in
  // note names the one finish every sign-in shares: two-step.
  const note =
    event.kind === "publish" &&
    event.version !== null &&
    event.lineCount !== null
      ? `v${number(event.version)} · ${number(event.lineCount)} ${
          event.lineCount === 1 ? "line" : "lines"
        }`
      : event.kind === "signin" && event.method !== null
        ? event.method
        : null;
  const when = (utcDay(event.at) === today ? logTime : logDay).format(event.at);
  return (
    <li
      data-log-id={event.id}
      className="relative grid grid-cols-[44px_64px_1fr] gap-x-3 border-t border-border/60 py-2.5 first:border-t-0 first:pt-1"
    >
      {/* Drawn anew when the day is over, and its `title` with it. */}
      <time
        key={when}
        dateTime={event.at.toISOString()}
        title={`${logFull.format(event.at)} UTC`}
        className="tabular-nums text-muted-foreground"
      >
        {when}
      </time>
      <span className={event.kind === "publish" ? "text-primary" : ""}>
        {event.kind === "publish" ? "publish" : "sign-in"}
      </span>
      <span className="min-w-0">
        <span className="block truncate">{what}</span>
        {note ? (
          <span className="block truncate font-sans text-[11.5px] text-muted-foreground">
            {note}
          </span>
        ) : null}
      </span>
    </li>
  );
}

export function OperatorLog({
  events,
  failed,
}: {
  /** The authorized read's rows, newest first, already capped at 20. */
  events: OperatorLogEvent[];
  /** The log read itself failed: a sanitized line, never a fake quiet list. */
  failed: boolean;
}) {
  const today = utcDay(new Date());
  return (
    <section aria-labelledby="log-name" className="min-w-0">
      <Name id="log-name">Operator log</Name>
      <h2 className="text-[13px] font-semibold">Log</h2>
      {failed ? (
        <p className="mt-3 text-[12.5px] text-muted-foreground">
          The log could not be loaded. Try again in a moment.
        </p>
      ) : events.length === 0 ? (
        <p className="mt-3 text-[12.5px] text-muted-foreground">
          No events yet.
        </p>
      ) : (
        <>
          <div data-operator-log="" className="mt-3 font-mono text-[12px]">
            <ol>
              {events.slice(0, foldAfter).map((event) => (
                <LogRow key={event.id} event={event} today={today} />
              ))}
            </ol>
            {events.length > foldAfter ? (
              // A native disclosure, by hand on purpose: the older rows stay
              // in the page's own server output and open without script.
              <details className="group border-t border-border/60">
                <summary className="mt-2 inline-flex cursor-pointer list-none items-center gap-1 rounded-md py-0.5 font-sans text-[12px] text-muted-foreground transition-colors duration-[120ms] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3.5 group-open:rotate-90"
                  />
                  <Words className="group-open:hidden">
                    Show {events.length - foldAfter} earlier
                  </Words>
                  <span className="hidden group-open:inline">Show fewer</span>
                </summary>
                <ol start={foldAfter + 1} className="mt-2">
                  {events.slice(foldAfter).map((event) => (
                    <LogRow key={event.id} event={event} today={today} />
                  ))}
                </ol>
              </details>
            ) : null}
          </div>
          {/* The id prop re-runs the freshness note on `router.refresh()` too,
              so a publish that just landed flashes without a manual reload. */}
          <OperatorLogFresh topId={events[0].id} />
        </>
      )}
    </section>
  );
}
