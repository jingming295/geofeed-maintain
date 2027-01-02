import type { Pool } from "pg";
import { PostgresFeedSource } from "./feed-source";
import type { PostgresIdentityStore } from "./identity-store";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import {
  buildFeedLines,
  networkBits,
  parseCidr,
} from "../../modules/publication/application/generate";
import type { FeedContentStore } from "../../modules/publication/ports/store";
import { STRIP_DENSE_AT } from "./overview";
import { PostgresPrefixOverviews } from "./prefix-overviews";

/*
 * Story 8.6: the precise half of draft detection (draft-detection.md). The
 * cheap mark (the 8.3 aggregate) answers *whether* a record drifted from its
 * published version; this read answers *what* the next publish will change —
 * and only for records the cheap mark hit. The recomputed CSV uses the real
 * generator's own source rows (`PostgresFeedSource`) and the one line-building
 * implementation (`buildFeedLines`), so the preview can never disagree with a
 * real generation about expansion, ordering or cleaning (AR-L2).
 *
 * A sync asks the same question after it stored its rows, to settle the mark
 * itself (`draft-mark.ts`): it works out and compares with `nextFeedLines`,
 * `toLines` and `diffLines` from here, so the mark and the card cannot disagree.
 *
 * The page-render path never calls RIPE: it reads the registry's last answers
 * (`prefix_overviews`, written by publishes and syncs) to leave out the /24s
 * another AS announces. Those answers can be out of date and only the real job's
 * own lookups decide what is published, so the card's status bar says "preview".
 * The public side is the bytes the pointer serves today, split into lines —
 * CRLF, LF or CR each end one, so migration-imported LF bytes split the same
 * way a generated CRLF file does instead of arriving as one giant line — and
 * compared line by line with multiset semantics: equal lines cancel, and a
 * duplicate line cancels one duplicate at a time.
 */

/** How many `+`/`−` rows travel to the page per side (payload guard). */
export const maxDiffPreviewLines = 50;
/** The no-change card previews the served file's first rows. */
export const publishedPreviewLines = 6;

/** How a strip block wears the draft: new or changed lines, or withdrawn ones. */
export type StripChange = "added" | "removed";

/** What the Pending diff card and the strip render. Counts are diff-derived. */
export type PendingDiffView = {
  asNumber: number;
  /** The version the pointer serves; `null` when nothing was ever published. */
  currentVersion: number | null;
  /** Display-only (`current + 1`, or 1); the real number is assigned at finish. */
  nextVersion: number;
  /** Never published: nothing to compare against, so every line is new. */
  firstPublish: boolean;
  /** Truncated to `maxDiffPreviewLines`; the totals carry the real count. */
  additions: string[];
  removals: string[];
  totalAdded: number;
  totalRemoved: number;
  /** Draft marks by strip block cidr, from the untruncated diff. */
  stripMarks: Record<string, StripChange>;
  /** The served version's `line_count` row, when a version exists. */
  currentLineCount: number | null;
  /** First rows of the served file: the quiet card, and the vacuum diff. */
  publishedPreview: string[] | null;
  /** The pointer names a version whose file cannot be read: no diff, no fake. */
  fileMissing: boolean;
};

// The same provenance join the overview aggregate uses: the pointer's version
// (successful only) plus the input revision it was built from. Ownership, soft-deletion and the moderation block are re-checked here —
// the page passes an asnId it picked from its own read, but the read must stand
// on its own like every other owner-scoped query.
const recordSql = `
  SELECT a.as_number::text AS as_number, a.input_revision,
         fp.version_id, fv.version AS current_version,
         fv.line_count AS current_line_count,
         fv.input_revision AS version_input_revision
    FROM user_asns a
    LEFT JOIN feed_pointers fp ON fp.user_asn_id = a.id
    LEFT JOIN feed_versions fv
           ON fv.user_asn_id = a.id AND fv.id = fp.version_id
          AND fv.state = 'successful'
   WHERE a.user_id = $1 AND a.id = $2 AND a.deleted_at IS NULL
     AND NOT a.moderation_block`;

type RecordRow = {
  as_number: string;
  input_revision: number;
  version_id: string | null;
  current_version: number | null;
  current_line_count: number | null;
  version_input_revision: number | null;
};

type Resolved = {
  asNumber: number;
  /** The cheap mark, re-derived under this read's own snapshot. */
  pending: boolean;
  versionId: string | null;
  currentVersion: number | null;
  currentLineCount: number | null;
};

/**
 * The lines a publish of this record would write now: the generator's own source
 * rows and line building, with the registry's stored answers in place of live
 * ones. `blockCidrs` are the prefixes those rows are of.
 */
export async function nextFeedLines(
  pool: Pool,
  asnId: string,
): Promise<{
  lines: string[];
  blockCidrs: string[];
  ownIpv4: string[];
  wideCidrs: string[];
  unresolvedRelated: boolean;
  overviewFingerprint: string;
}> {
  const record = await new PostgresFeedSource(pool).load(asnId);
  // The source rows and the strip's blocks share one filter, so these are the
  // cidrs the strip draws.
  const blockCidrs = record.rows.map((row) => row.cidr);
  const snapshot = await new PostgresPrefixOverviews(pool).snapshot(blockCidrs);
  const lines = await buildFeedLines(
    record,
    snapshot.lookup,
    new AbortController().signal,
  );
  return {
    lines,
    blockCidrs,
    ownIpv4: snapshot.ownIpv4,
    wideCidrs: snapshot.wideCidrs,
    unresolvedRelated: snapshot.unresolvedRelated,
    overviewFingerprint: snapshot.fingerprint,
  };
}

/**
 * File bytes to lines — the one split point of every comparison. Any of CRLF, LF
 * or CR ends a line (generated files are CRLF, migration-imported bytes can
 * be LF, and a lone CR would otherwise glue the whole file into one line),
 * and one trailing terminator drops.
 */
export function toLines(bytes: Uint8Array): string[] {
  const text = Buffer.from(bytes).toString("utf8");
  if (text.length === 0) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Multiset line diff: a line cancels exactly one equal line, so a duplicated
 * row counts once per copy (draft-detection.md). Additions keep the computed
 * feed's order and removals the served file's — the order each will publish
 * or unpublish in.
 */
export function diffLines(
  next: string[],
  current: string[],
): { additions: string[]; removals: string[] } {
  const nextLeft = new Map<string, number>();
  for (const line of next) nextLeft.set(line, (nextLeft.get(line) ?? 0) + 1);
  const removals: string[] = [];
  for (const line of current) {
    const left = nextLeft.get(line) ?? 0;
    if (left > 0) nextLeft.set(line, left - 1);
    else removals.push(line);
  }
  const currentLeft = new Map<string, number>();
  for (const line of current)
    currentLeft.set(line, (currentLeft.get(line) ?? 0) + 1);
  const additions: string[] = [];
  for (const line of next) {
    const left = currentLeft.get(line) ?? 0;
    if (left > 0) currentLeft.set(line, left - 1);
    else additions.push(line);
  }
  return { additions, removals };
}

/**
 * Which strip blocks a diff touches. Lines are published `/24`s while blocks are
 * the annotated prefixes, so a line marks the most specific block that covers
 * it: the same block whose location the line prints, and never a parent whose
 * children own the range. A block with both kinds of line reads as added, and a
 * line no block covers marks nothing (its prefix is gone from the strip).
 * Dense records draw no blocks, so they carry no marks.
 */
export function stripMarksFor(
  additions: string[],
  removals: string[],
  blockCidrs: string[],
): Record<string, StripChange> {
  const marks: Record<string, StripChange> = {};
  if (blockCidrs.length > STRIP_DENSE_AT) return marks;

  const levels = new Map<
    string,
    { ipv6: boolean; mask: number; blocks: Map<bigint, string> }
  >();
  for (const cidr of blockCidrs) {
    const parsed = parseCidr(cidr);
    if (!parsed) continue;
    const key = `${parsed.ipv6}/${parsed.mask}`;
    const level = levels.get(key) ?? {
      ipv6: parsed.ipv6,
      mask: parsed.mask,
      blocks: new Map(),
    };
    level.blocks.set(networkBits(parsed.bits, parsed.mask, parsed.ipv6), cidr);
    levels.set(key, level);
  }
  const longestFirst = [...levels.values()].sort((a, b) => b.mask - a.mask);

  const mark = (lines: string[], change: StripChange) => {
    for (const line of lines) {
      const parsed = parseCidr(line.split(",", 1)[0]);
      if (!parsed) continue;
      for (const level of longestFirst) {
        if (level.ipv6 !== parsed.ipv6 || level.mask > parsed.mask) continue;
        const block = level.blocks.get(
          networkBits(parsed.bits, level.mask, parsed.ipv6),
        );
        if (block === undefined) continue;
        marks[block] = change;
        break;
      }
    }
  };
  mark(removals, "removed");
  mark(additions, "added");
  return marks;
}

/**
 * The Pending diff card's server read. Two phases on purpose: the authorized
 * transaction only resolves the record and its pointer (it is also where
 * ownership, soft-deletion and the takedown are re-checked), and the heavier
 * work — the source rows and the published bytes — happens after it, on the
 * pool and the file tree, exactly like the generation worker's own reads.
 */
export class PostgresPendingDiff {
  constructor(
    private readonly identity: PostgresIdentityStore,
    private readonly pool: Pool,
    private readonly files: FeedContentStore,
  ) {}

  async get(token: string, asnId: string): Promise<PendingDiffView> {
    const resolved = await this.identity.authorizedRead(
      token,
      {},
      async (tx, actor) => {
        const result = await tx.query<RecordRow>(recordSql, [
          actor.user.id,
          asnId,
        ]);
        const row = result.rows[0];
        // No row covers every miss — foreign or unknown asnId, a soft-deleted
        // record and a blocked one — so all of them answer identically.
        if (!row) throw new CatalogFailure("not_found");
        const asNumber = Number(row.as_number);
        if (!Number.isSafeInteger(asNumber))
          throw new Error("Stored ASN is outside the safe integer range.");
        const published =
          row.version_id !== null && row.current_version !== null;
        const resolved: Resolved = {
          asNumber,
          // The same cheap mark as the aggregate: never published, an
          // imported version (no input revision), or a moved input revision.
          pending:
            !published || row.version_input_revision !== row.input_revision,
          versionId: published ? row.version_id : null,
          currentVersion: published ? row.current_version : null,
          currentLineCount: published ? row.current_line_count : null,
        };
        return resolved;
      },
    );

    const nextVersion =
      resolved.currentVersion === null ? 1 : resolved.currentVersion + 1;

    // Quiet record: the cheap mark says nothing drifted, so nothing is
    // recomputed — the card previews the bytes the link serves today.
    if (!resolved.pending)
      return this.publishedView(resolved, nextVersion, false);

    // First publish: no pointer, nothing to compare against. The line count
    // is the whole message; the rows are the preview of what v1 will hold.
    if (resolved.versionId === null) {
      const { lines, blockCidrs } = await nextFeedLines(this.pool, asnId);
      return {
        asNumber: resolved.asNumber,
        currentVersion: null,
        nextVersion,
        firstPublish: true,
        additions: lines.slice(0, maxDiffPreviewLines),
        removals: [],
        totalAdded: lines.length,
        totalRemoved: 0,
        stripMarks: stripMarksFor(lines, [], blockCidrs),
        currentLineCount: null,
        publishedPreview: null,
        fileMissing: false,
      };
    }

    // A draft against a published version: the served bytes are one half of
    // the comparison, so a file that cannot be read ends the read honestly —
    // no diff, and never a guess dressed up as one.
    const bytes = await this.files.readFeedVersion(resolved.versionId);
    if (bytes === null) return this.publishedView(resolved, nextVersion, true);

    const current = toLines(bytes);
    const { lines, blockCidrs } = await nextFeedLines(this.pool, asnId);
    const { additions, removals } = diffLines(lines, current);
    // A vacuum diff — the cheap mark hit (typically a migration provenance
    // record whose producing job carries no revision) but the recomputed
    // bytes equal the served ones — is not a "+0 −0" diff. It previews the
    // served file like a quiet record, so the card can say "nothing to
    // publish" instead of dressing a no-op up as a change.
    if (additions.length === 0 && removals.length === 0)
      return this.publishedView(resolved, nextVersion, false);
    return {
      asNumber: resolved.asNumber,
      currentVersion: resolved.currentVersion,
      nextVersion,
      firstPublish: false,
      additions: additions.slice(0, maxDiffPreviewLines),
      removals: removals.slice(0, maxDiffPreviewLines),
      totalAdded: additions.length,
      totalRemoved: removals.length,
      stripMarks: stripMarksFor(additions, removals, blockCidrs),
      currentLineCount: resolved.currentLineCount,
      publishedPreview: null,
      fileMissing: false,
    };
  }

  /** The not-pending (or degraded) view: preview the served file, diff nothing. */
  private async publishedView(
    resolved: Resolved,
    nextVersion: number,
    fileMissing: boolean,
  ): Promise<PendingDiffView> {
    let preview: string[] | null = null;
    if (!fileMissing && resolved.versionId !== null) {
      const bytes = await this.files.readFeedVersion(resolved.versionId);
      preview =
        bytes === null ? null : toLines(bytes).slice(0, publishedPreviewLines);
      if (bytes === null) fileMissing = true;
    }
    return {
      asNumber: resolved.asNumber,
      currentVersion: resolved.currentVersion,
      nextVersion,
      firstPublish: false,
      additions: [],
      removals: [],
      totalAdded: 0,
      totalRemoved: 0,
      stripMarks: {},
      currentLineCount: resolved.currentLineCount,
      publishedPreview: preview,
      fileMissing,
    };
  }
}
