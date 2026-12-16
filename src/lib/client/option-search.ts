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
const MARK_WEIGHT = 0.95;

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

/** How well `query` matches `text`; 0 when it does not. */
export function searchScore(text: string, query: string): number {
  const normalized = query.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) return text.length === 0 ? 1 : NOT_WHOLE;

  const { written: row, compared: rowPlain } = letters(text);
  const { written: typed, compared: typedPlain } = letters(normalized);
  // A non-empty query made solely of lone combining marks (`\p{M}`) drops to
  // zero letters and must not act like an empty query matching every option.
  if (typed.length === 0) return 0;

  // Quick reachability pruning: every unique character in `typedPlain` must
  // exist somewhere in `rowPlain` (transposition and double-letter slips only
  // reuse characters already present in `rowPlain`).
  const available = new Set(rowPlain);
  for (let i = 0; i < typedPlain.length; i += 1) {
    if (!available.has(typedPlain[i])) return 0;
  }

  // Precompute prefix sums for punctuation and spaces so jump penalties are O(1)
  // instead of slicing and filtering inside the DP loop.
  const rowLen = row.length;
  const typedLen = typed.length;
  const punctBefore = new Int32Array(rowLen + 1);
  const spaceBefore = new Int32Array(rowLen + 1);
  for (let i = 0; i < rowLen; i += 1) {
    punctBefore[i + 1] = punctBefore[i] + (punctuation.test(row[i]) ? 1 : 0);
    spaceBefore[i + 1] = spaceBefore[i] + (space.test(row[i]) ? 1 : 0);
  }

  const stride = typedLen + 1;
  const known = new Float64Array((rowLen + 1) * stride);
  known.fill(-1);

  const score = (from: number, at: number): number => {
    if (at === typedLen) return from === rowLen ? 1 : NOT_WHOLE;
    const cell = from * stride + at;
    const seen = known[cell];
    if (seen >= 0) return seen;

    const letter = typedPlain[at];
    let best = 0;
    let index = rowPlain.indexOf(letter, from);
    while (index >= 0) {
      let here = score(index + 1, at + 1);
      if (here > best) {
        const before = row[index - 1] ?? "";
        const jumpEnd = Math.max(from, index - 1);
        let steps = 0;
        if (index === from) here *= CONTINUES;
        else if (punctuation.test(before)) {
          here *= STARTS_PART;
          steps = punctBefore[jumpEnd] - punctBefore[from];
        } else if (space.test(before)) {
          here *= STARTS_WORD;
          steps = spaceBefore[jumpEnd] - spaceBefore[from];
        } else {
          here *= INSIDE_WORD;
          steps = index - from;
        }
        if (from > 0) here *= SKIPPED ** steps;
        if (row[index] !== typed[at]) here *= OTHER_FORM;
      }
      // Two letters typed the wrong way round, or one typed twice. Three in a
      // row is no slip: "zzz" finds nothing rather than Zambia. Transposition
      // requires `index > from` so an already-consumed character (`rowPlain[from - 1]`)
      // is never reused to match trailing extra letters (e.g. "HKH" on "HK").
      const next = typedPlain[at + 1];
      const previous = rowPlain[index - 1];
      const twice =
        next === letter &&
        previous !== letter &&
        typedPlain[at - 1] !== letter &&
        typedPlain[at + 2] !== letter;
      if ((here < TRANSPOSED && index > from && previous === next) || twice) {
        const swapped = score(index + 1, at + 2) * TRANSPOSED;
        if (swapped > here) here = swapped;
      }
      if (here > best) best = here;
      index = rowPlain.indexOf(letter, index + 1);
    }
    known[cell] = best;
    return best;
  };

  return score(0, 0);
}

/**
 * Scores a select option against its user-facing label, explicit keywords
 * (such as ISO country or subdivision codes), and optional status mark — never
 * its internal `value` (UUIDs or the empty-choice sentinel). Scoring the label
 * and keywords separately keeps exact name matches ("Samoa") ahead of longer
 * names that merely contain them ("American Samoa").
 */
export function optionMatchScore(
  option: {
    label: string;
    keywords?: readonly string[];
    mark?: string;
  },
  query: string,
): number {
  let best = searchScore(option.label, query);
  if (option.keywords) {
    for (const keyword of option.keywords) {
      const score = searchScore(keyword, query);
      if (score > best) best = score;
    }
  }
  if (option.mark) {
    const score = searchScore(option.mark, query) * MARK_WEIGHT;
    if (score > best) best = score;
  }
  return best;
}
