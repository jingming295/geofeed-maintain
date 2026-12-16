/*
 * How a select's search box picks and orders its rows: a score from 0 (no
 * match) to 1, best first. The letters typed must appear in order, not
 * necessarily together, and a row scores higher the closer they sit and the
 * more of them start a word. It is the ranking cmdk gave this list (the
 * `command-score` algorithm, MIT), kept so the same letters still land on the
 * same row. On top of it an accent is like a capital: "cote" finds "Côte", and
 * a row written just as typed comes first.
 */

const CONTINUES = 1;
const STARTS_WORD = 0.9; // after a space or a hyphen
const STARTS_PART = 0.8; // after other punctuation
const INSIDE_WORD = 0.17;
const TRANSPOSED = 0.1;
const SKIPPED = 0.999; // for each character or word jumped over
const OTHER_FORM = 0.9999; // another case or accent
const NOT_WHOLE = 0.99;

const punctuation = /[\\/_+.#"@[({&]/;
const space = /[\s-]/;

// The text letter by letter, an accent staying with its letter: as written, and
// as compared (lower case, no accents, every space or hyphen a space).
function letters(text: string) {
  const written = text.normalize("NFC").match(/\P{M}\p{M}*/gu) ?? [];
  const compared = written.map((letter) =>
    space.test(letter)
      ? " "
      : letter.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(),
  );
  return { written, compared };
}

const count = (part: string[], what: RegExp) =>
  part.filter((letter) => what.test(letter)).length;

/** How well `query` matches `text`; 0 when it does not. */
export function searchScore(text: string, query: string): number {
  const { written: row, compared: rowPlain } = letters(text);
  const { written: typed, compared: typedPlain } = letters(query);
  const known = new Map<string, number>();

  const score = (from: number, at: number): number => {
    if (at === typed.length) return from === row.length ? 1 : NOT_WHOLE;
    const key = `${from},${at}`;
    const seen = known.get(key);
    if (seen !== undefined) return seen;

    const letter = typedPlain[at];
    let best = 0;
    let index = rowPlain.indexOf(letter, from);
    while (index >= 0) {
      let here = score(index + 1, at + 1);
      if (here > best) {
        const before = row[index - 1] ?? "";
        const jumped = row.slice(from, Math.max(from, index - 1));
        let steps = 0;
        if (index === from) here *= CONTINUES;
        else if (punctuation.test(before)) {
          here *= STARTS_PART;
          steps = count(jumped, punctuation);
        } else if (space.test(before)) {
          here *= STARTS_WORD;
          steps = count(jumped, space);
        } else {
          here *= INSIDE_WORD;
          steps = index - from;
        }
        if (from > 0) here *= SKIPPED ** steps;
        if (row[index] !== typed[at]) here *= OTHER_FORM;
      }
      // Two letters typed the wrong way round, or one typed twice. Three in a
      // row is no slip: "zzz" finds nothing rather than Zambia.
      const next = typedPlain[at + 1];
      const previous = rowPlain[index - 1];
      const twice =
        next === letter &&
        previous !== letter &&
        typedPlain[at - 1] !== letter &&
        typedPlain[at + 2] !== letter;
      if ((here < TRANSPOSED && previous === next) || twice) {
        const swapped = score(index + 1, at + 2) * TRANSPOSED;
        if (swapped > here) here = swapped;
      }
      if (here > best) best = here;
      index = rowPlain.indexOf(letter, index + 1);
    }
    known.set(key, best);
    return best;
  };

  return score(0, 0);
}
