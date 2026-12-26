import { isValidElement, type ReactElement, type ReactNode } from "react";

/*
 * Words that hold on a page the reader's browser has translated (DESIGN.md
 * "Components · Changing words"). The browser takes every text off the page and
 * puts its own elements there, while React still holds the old text: writing to
 * that one shows nothing, and putting something in front of it, or taking it
 * away, loses the page. So a text that changes, or beside which something comes
 * and goes, is alone in its element, and a sentence in pieces is drawn anew.
 * Alone is not enough where words change twice in a row, "Saving…" and at once
 * "Saved": the second goes into the text whose translation is still on its way,
 * and that one then puts the first back for good. Drawn anew, both hold.
 *
 * A page as it was sent looks, reads and sounds the same with or without these.
 * No "use client": the pages drawn on the server write their sentences with them.
 */

/** What a reader gets from these pieces, as one text to compare. */
function said(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(said).join("|");
  if (isValidElement<Record<string, unknown>>(node)) {
    const { type, props } = node;
    const inside = said(props.children as ReactNode);
    if (typeof type === "string") return `<${type}>${inside}`;
    // A component's words arrive as plain props; its look and its link change in
    // place. Its name is never read: on the server a client component is a
    // stand-in that refuses to be looked into.
    const told = Object.entries(props).filter(
      ([name, value]) =>
        !["children", "className", "href"].includes(name) &&
        ["string", "number", "boolean"].includes(typeof value),
    );
    return `<${told.join("|")}>${inside}`;
  }
  return node === null || node === undefined || typeof node === "boolean"
    ? ""
    : String(node);
}

/**
 * A status line, or a sentence in pieces ("9 of 10 left", the 9 in the data
 * font), drawn anew as a whole when anything in it changes. It holds the line's
 * whole run of words, and only components that take plain props. Buttons and
 * inputs stay outside: drawn anew, they would lose the focus. With nothing to
 * say it draws nothing, so an `:empty` line stays empty. Pieces that are texts
 * alone keep their places in Chrome as they are; put together into one string
 * they move by parts of a pixel, and a line may break elsewhere.
 *
 * It is the paragraph itself (`as="p"`), or stands in one that has to stay, a
 * live region or another component's heading. A sentence in pieces is a box of
 * its own there, `block`, `cellWords`, or an item of a flex row: as a plain
 * inline span it would keep its old language, because once the browser has
 * turned the sentence round, it may take the paragraph for done and look at
 * nothing new in it.
 */
export function Words({
  as: Box = "span",
  id,
  className,
  children,
}: {
  as?: "span" | "p" | "h1" | "dd";
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const words = said(children);
  // Nothing but the marks between the pieces is nothing said.
  return /[^|]/.test(words) ? (
    <Box key={words} id={id} className={className}>
      {children}
    </Box>
  ) : null;
}

/**
 * The box of a sentence in a table cell. As a `block` it would end the line in
 * a copied row, where a tab belongs.
 */
export const cellWords = "inline-block max-w-full";

/**
 * The name of an area whose words change, for its `aria-labelledby`: under an
 * `aria-label` or a `title` the browser translates what is there once and never
 * again. Not seen, and not read where it stands, but translated like any other
 * text, and drawn anew like `Words`. It goes first in its area, or just in front
 * of it. Never `visibility: hidden`: with a screen reader on, Safari takes no
 * name from such a text when it comes later than the page around it. `inert`
 * keeps it out of the page search and of what is copied.
 */
export function Name({ id, children }: { id: string; children: string }) {
  return (
    <span
      key={children}
      id={id}
      aria-hidden="true"
      inert
      className="heard-only"
    >
      {children}
    </span>
  );
}

/** What is drawn beside other content: elements, or nothing, but no bare text. */
export type Blocks =
  ReactElement | readonly Blocks[] | false | null | undefined;
