/*
 * The hints a record carries in words: the Overview's line under its strip,
 * the "have no location" clause of the record page's sentence, and the retired
 * count at the top of its prefix list. Pure on purpose (no React), so the
 * client tests pin the copy without a browser.
 *
 * Both counts are of the prefixes a feed would print from: `unlocated` the
 * active ones with no country yet, `retired` the located ones on a country or
 * region or subdivision an ISO 3166 sync retired (epic 10, story 3). Each hint
 * is gone at zero.
 */

const count = (value: number): string => value.toLocaleString("en-US");

/** "1 prefix has no location" or "12 prefixes have no location". */
export function unlocatedHint(unlocated: number): string | null {
  if (unlocated <= 0) return null;
  return unlocated === 1
    ? "1 prefix has no location"
    : `${count(unlocated)} prefixes have no location`;
}

/**
 * "1 prefix uses a retired code" or "9 prefixes use a retired code": the
 * Overview's second fact, and the record page's line above the marked rows.
 */
export function retiredHint(retired: number): string | null {
  if (retired <= 0) return null;
  return retired === 1
    ? "1 prefix uses a retired code"
    : `${count(retired)} prefixes use a retired code`;
}

/** The Overview's line under a record's strip: each fact there is, by " · ". */
export function overviewHint(record: {
  unlocated: number;
  retired: number;
}): string | null {
  const facts = [unlocatedHint(record.unlocated), retiredHint(record.retired)];
  const line = facts.filter((fact) => fact !== null).join(" · ");
  return line || null;
}

/**
 * The record sentence's quiet clause, after "AS64500 announces 22 prefixes.":
 * "1 has no location." or "12 have no location.". The retired count is not in
 * the sentence (owner's decision, 2026-11-19): beside it and the draft tail it
 * could push the masthead to a third line, so it heads the prefix list instead.
 */
export function unlocatedClause(unlocated: number): string | null {
  if (unlocated <= 0) return null;
  return unlocated === 1
    ? "1 has no location."
    : `${count(unlocated)} have no location.`;
}
