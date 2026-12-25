/**
 * An address block or another piece of data in a sentence, never broken. Its own
 * line height is 1: the two fonts sit differently on a line, and with the text's
 * line height the sentence would grow by a pixel with Windows' or a Mac's fonts,
 * so what is under it would no longer start level with its neighbours.
 */
export function Data({ children }: { children: string }) {
  return (
    <span className="whitespace-nowrap font-mono leading-none tabular-nums tracking-normal">
      {children}
    </span>
  );
}
