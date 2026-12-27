import { Fragment } from "react";
import { cn } from "@/lib/utils";

// The two fonts sit differently on a line. With the text's line height the
// sentence would grow by a pixel with Windows' or a Mac's fonts, so what is
// under it would no longer start level with its neighbours.
const look = "font-mono leading-none tabular-nums tracking-normal";

/**
 * Where long data may go on in the next line: after a comma or a slash, and
 * before a URL rather than inside its `https://`. The "…" for the rest of a URL
 * stays with it.
 */
const pieces = (data: string) =>
  data.split(/(?<=,|[^:/]\/)(?=[^\d,/…])|(?<= )(?=https:)/);

/** An address block or another piece of data in a sentence, never broken. */
export function Data({ children }: { children: string }) {
  return pieces(children).length > 1 ? (
    <span className={look}>
      <Breakable>{children}</Breakable>
    </span>
  ) : (
    <span className={cn("whitespace-nowrap", look)}>{children}</span>
  );
}

/** Data too long for a phone, broken only where one of its parts ends. */
export function Breakable({ children }: { children: string }) {
  return pieces(children).map((piece, i) => (
    <Fragment key={i}>
      {i > 0 ? <wbr /> : null}
      <span className="whitespace-nowrap">{piece}</span>
    </Fragment>
  ));
}
