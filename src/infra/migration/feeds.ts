// The legacy published feeds, imported byte for byte (FR21/FR22, AD-17).
//
// The old app published each AS number as a file, never as a row, and its digit
// URL still decides per *number* whether anything may be served. An import that
// only replayed the accounts and records would therefore either lose the
// published artefact or hand the address to whatever a same-number record added
// later happens to publish. So every published file becomes an ordinary
// successful version of the record the import created, that record's pointer, and
// a permanent alias from the AS number to the record. Once the alias exists the
// digit URL reads the record's pointer, so the migrated owner's later publishes
// reach the old address exactly as they reach the `f_` link.
//
// One file is one unit. Its alias, version row, pointer move, retention and map
// row commit together inside the account's transaction, and a file that cannot be
// imported takes nothing else with it. Nothing is regenerated, reformatted or
// invented: the version's bytes, `content_sha256` and `byte_size` describe the
// file as it is on disk. A record with no servable file publishes nothing — but
// the alias is still recorded, because the number now belongs to that record and
// an empty or missing artefact must not keep answering the digit address.

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PoolClient } from "pg";
import type { FeedVersionWriter } from "../../modules/publication/ports/store";
import { applyFeedRetention, switchFeedPointer } from "../db/feed-access";
import { FileFeedStore } from "../feed-store/file-store";
import { feedStorageRoot, legacyGeofeedRoot } from "../feed-store/root";

/**
 * What one legacy file became. `published` wrote a version and moved the record's
 * pointer; `missing` and `invalid` published nothing but still aliased the
 * number; `unchanged` is a reconciliation that found the pointer already serving
 * these exact bytes, so nothing was written at all; `conflict` means another
 * record already owns this number's alias, so the address was left exactly as it
 * was. `alias` says whether this call wrote the number's alias (`written`) or
 * found the one an earlier run wrote (`kept`).
 */
export type LegacyFeedOutcome =
  | {
      outcome: "published";
      versionId: string;
      alias: "written" | "kept";
      /** Whether the pointer already served a different version. */
      replaced: boolean;
    }
  | { outcome: "unchanged"; alias: "kept" }
  | {
      outcome: "missing" | "invalid";
      alias: "written" | "kept";
      /** Whether the record already had a pointer when the file was read. */
      serving: boolean;
    }
  | { outcome: "conflict" }
  /**
   * The target permanently retired this number (an owner hard-deleted its last
   * record), so no alias is written and no version is imported. The copy can
   * never bring the number back, whatever file it still holds.
   */
  | { outcome: "retired" };

export type LegacyFeedRequest = {
  /** The account's transaction: the file is one unit inside it. */
  tx: PoolClient;
  runId: string;
  /** The account the record belongs to, i.e. the owner of the alias and map row. */
  userId: string;
  userAsnId: string;
  /** The legacy `ASNs.id` the file belonged to: the key of the feed map row. */
  legacyAsnId: number;
  asNumber: number;
  /** The legacy `ASNs.as_number` text, which is the directory the old writer used. */
  asNumberText: string;
};

/** A file that is there, a file that is not, and a file that cannot be published. */
export type LegacyFeedFile =
  | { state: "bytes"; bytes: Buffer; sha256: string }
  | { state: "missing" }
  | { state: "invalid" };

/** Informational only: the legacy files are CRLF CSV, one prefix per line. */
function countLines(bytes: Buffer): number {
  return bytes
    .toString("utf8")
    .split(/\r\n|\n|\r/)
    .filter((line) => line !== "").length;
}

/**
 * The path the old writer published to. `as_number` is TEXT in the legacy schema,
 * so the directory is the column's own value — including a zero-padded one — as
 * long as it is digits; anything else could not be a directory this code is
 * allowed to join, so the normalized number it stands for is used instead.
 */
export function legacyFeedPath(
  root: string,
  asNumberText: string,
  asNumber: number,
): string {
  const directory = /^\d+$/.test(asNumberText)
    ? asNumberText
    : String(asNumber);
  return join(root, directory, "geofeed.csv");
}

/**
 * The legacy file for one number as it is on disk, with the digest a
 * reconciliation compares against the record's pointer. Read-only: the old tree
 * is never moved, rewritten or deleted by this module.
 */
export async function readLegacyFeed(
  root: string,
  asNumberText: string,
  asNumber: number,
): Promise<LegacyFeedFile> {
  let bytes: Buffer;
  try {
    bytes = await readFile(legacyFeedPath(root, asNumberText, asNumber));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // No file at all is `missing`: reported, and the alias still names the
    // record. Anything else — permissions, a directory, an I/O error — is
    // `invalid`: the copy holds something this run cannot publish, and the report
    // says so instead of quietly treating it as absent.
    return code === "ENOENT" || code === "ENOTDIR"
      ? { state: "missing" }
      : { state: "invalid" };
  }
  // An empty artefact is not a publication — the public gate refuses a version
  // with `byte_size = 0` for exactly this reason — so it is refused here rather
  // than imported as a version nothing would ever serve.
  if (bytes.byteLength === 0) return { state: "invalid" };
  return {
    state: "bytes",
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * Whether the target has permanently retired this number. The import reads this
 * before writing an alias or a version, so a frozen copy that still holds a feed
 * for a deleted number cannot resurrect its digit address.
 */
async function retired(tx: PoolClient, asNumber: number): Promise<boolean> {
  const row = await tx.query(
    "SELECT 1 FROM retired_as_numbers WHERE as_number = $1",
    [asNumber],
  );
  return (row.rowCount ?? 0) > 0;
}

export class FeedImporter {
  constructor(
    private readonly store: FeedVersionWriter,
    private readonly legacyRoot: string,
  ) {}

  /**
   * Imports one legacy file for the record this import created. Everything it
   * writes belongs to the caller's transaction; the only thing outside it is the
   * immutable file, which `discard` removes when the transaction does not land.
   */
  async import(request: LegacyFeedRequest): Promise<LegacyFeedOutcome> {
    const { tx } = request;
    // A retired number is terminal: the digit address must stay dark, so neither
    // the alias nor a version for it may exist. Checked before the savepoint so
    // there is nothing to roll back.
    if (await retired(tx, request.asNumber)) return { outcome: "retired" };
    await tx.query("SAVEPOINT legacy_feed");
    try {
      // The alias is the mapping itself, so it is written whether or not there is
      // a file. The conflict branch is the only way the insert can do nothing:
      // the number already names a record, and that mapping is never taken over.
      const alias = await tx.query(
        `INSERT INTO legacy_feed_aliases (as_number, user_asn_id, run_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (as_number) DO NOTHING`,
        [request.asNumber, request.userAsnId, request.runId],
      );
      if (alias.rowCount !== 1) {
        await this.rollback(tx);
        return { outcome: "conflict" };
      }

      const file = await readLegacyFeed(
        this.legacyRoot,
        request.asNumberText,
        request.asNumber,
      );
      if (file.state !== "bytes") {
        // Even with no alias, the record may already serve a version (a record
        // this run adopted, or one whose alias is gone): that is exactly the case
        // the caller has to report as a lost feed rather than a plain miss. The
        // read takes the record's lock, so the answer cannot straddle a publish.
        const current = await this.currentVersion(tx, request.userAsnId);
        await this.release(tx);
        return {
          outcome: file.state,
          alias: "written",
          serving: current !== null,
        };
      }

      const published = await this.publish(request, file);
      await this.release(tx);
      return { ...published, alias: "written", replaced: false };
    } catch (error) {
      // The unit is gone; the file `publish` may already have written was removed
      // by it, and the next attempt never collides with an id no row names.
      await this.rollback(tx);
      throw error;
    }
  }

  /**
   * Brings one number of an already-imported account up to date with the copy.
   * The alias is the fixed mapping and is never moved: when it names this record
   * the file is compared with the pointer's version by digest, and only a
   * different file becomes a new successful version. An alias that names another
   * record is a conflict — the address is that record's and stays untouched.
   */
  async reconcile(request: LegacyFeedRequest): Promise<LegacyFeedOutcome> {
    const { tx } = request;
    if (await retired(tx, request.asNumber)) return { outcome: "retired" };
    const alias = (
      await tx.query<{ user_asn_id: string }>(
        "SELECT user_asn_id FROM legacy_feed_aliases WHERE as_number = $1",
        [request.asNumber],
      )
    ).rows[0];
    // A number that appeared after the first import has no alias yet, so it is
    // imported exactly as the first run would have imported it.
    if (!alias) return this.import(request);
    if (alias.user_asn_id !== request.userAsnId) return { outcome: "conflict" };

    const file = await readLegacyFeed(
      this.legacyRoot,
      request.asNumberText,
      request.asNumber,
    );
    await tx.query("SAVEPOINT legacy_feed");
    try {
      const current = await this.currentVersion(tx, request.userAsnId);
      if (file.state !== "bytes") {
        await this.release(tx);
        return {
          outcome: file.state,
          alias: "kept",
          serving: current !== null,
        };
      }
      // The same bytes are already the published version: a rerun on a frozen
      // copy adds no version and moves no pointer.
      if (current !== null && current.contentSha256 === file.sha256) {
        await this.release(tx);
        return { outcome: "unchanged", alias: "kept" };
      }
      const published = await this.publish(request, file);
      await this.release(tx);
      return { ...published, alias: "kept", replaced: current !== null };
    } catch (error) {
      await this.rollback(tx);
      throw error;
    }
  }

  /**
   * The pointed version's digest, read under the record's own lock. Taking the
   * lock here is what keeps the comparison below from racing a publish that
   * moves the pointer between the digest read and the version this call writes.
   */
  private async currentVersion(
    tx: PoolClient,
    userAsnId: string,
  ): Promise<{ versionId: string; contentSha256: string } | null> {
    const locked = await tx.query(
      "SELECT id FROM user_asns WHERE id = $1 FOR UPDATE",
      [userAsnId],
    );
    if (locked.rowCount !== 1)
      throw new Error(
        "The reconciled record disappeared under the feed import.",
      );
    const row = (
      await tx.query<{ version_id: string; content_sha256: string }>(
        `SELECT p.version_id, v.content_sha256
           FROM feed_pointers p JOIN feed_versions v ON v.id = p.version_id
          WHERE p.user_asn_id = $1`,
        [userAsnId],
      )
    ).rows[0];
    return row
      ? { versionId: row.version_id, contentSha256: row.content_sha256 }
      : null;
  }

  /**
   * Writes the bytes as a new successful version, moves the pointer and applies
   * retention, inside the caller's savepoint. Both the first import and a
   * reconciliation go through this one sequence.
   */
  private async publish(
    request: LegacyFeedRequest,
    file: { bytes: Buffer; sha256: string },
  ): Promise<{ outcome: "published"; versionId: string }> {
    const { tx } = request;
    const bytes = file.bytes;
    // The record's own lock, the same one the publish, the restore and the
    // prefix sync take, so version numbering and the pointer move cannot
    // interleave with any of them.
    const locked = await tx.query(
      "SELECT id FROM user_asns WHERE id = $1 FOR UPDATE",
      [request.userAsnId],
    );
    if (locked.rowCount !== 1)
      throw new Error("The imported record disappeared under the feed import.");
    const pointer = await tx.query<{ version_id: string }>(
      "SELECT version_id FROM feed_pointers WHERE user_asn_id = $1",
      [request.userAsnId],
    );

    const versionId = randomUUID();
    try {
      // The file first, then its row: a row may never name bytes that are not on
      // disk, and a failed write leaves no row behind.
      await this.store.writeFeedVersion(versionId, bytes);
      // The same sequence the publish transaction uses: register `staged`, make
      // it `successful`, move the pointer, apply retention. All of it commits with
      // the account, so no reader sees a version nothing points at.
      await tx.query(
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
         SELECT $1, $2, coalesce(max(version), 0) + 1, 'staged', $3, $4, $5
           FROM feed_versions WHERE user_asn_id = $2`,
        [
          versionId,
          request.userAsnId,
          file.sha256,
          bytes.byteLength,
          countLines(bytes),
        ],
      );
      const servable = await tx.query(
        "UPDATE feed_versions SET state = 'successful' WHERE id = $1 AND user_asn_id = $2",
        [versionId, request.userAsnId],
      );
      if (servable.rowCount !== 1)
        throw new Error("The imported feed version could not be published.");
      await switchFeedPointer(
        tx,
        request.userAsnId,
        versionId,
        pointer.rows[0]?.version_id ?? null,
      );
      await applyFeedRetention(tx, request.userAsnId, versionId);
      // The map row is what makes the rerun find its own work. It names the
      // version, which only exists when a file was published; a `missing` or
      // `invalid` file is recorded by its alias row alone. A reconciled number
      // already has the row the first run wrote, and it is never rewritten.
      await tx.query(
        `INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id)
         VALUES ('Feeds', $1, $2, $3, $4)
         ON CONFLICT (legacy_table, legacy_id, user_id) DO NOTHING`,
        [request.legacyAsnId, request.userId, versionId, request.runId],
      );
      return { outcome: "published", versionId };
    } catch (error) {
      // The savepoint rolls the rows back; the file cannot join it, so it is
      // removed here — a version id no row names would only be garbage.
      await this.discard([versionId]);
      throw error;
    }
  }

  /** Best effort: a file whose account transaction did not land is garbage. */
  async discard(versionIds: string[]): Promise<void> {
    for (const versionId of versionIds)
      await this.store.discardFeedVersion(versionId).catch(() => undefined);
  }

  private async release(tx: PoolClient): Promise<void> {
    await tx.query("RELEASE SAVEPOINT legacy_feed");
  }

  private async rollback(tx: PoolClient): Promise<void> {
    await tx.query("ROLLBACK TO SAVEPOINT legacy_feed");
    await tx.query("RELEASE SAVEPOINT legacy_feed");
  }
}

/** The importer for one run: both trees are configuration, never request input. */
export function legacyFeedImporter(
  env: Record<string, string | undefined> = process.env,
): FeedImporter {
  return new FeedImporter(
    new FileFeedStore(feedStorageRoot(env)),
    legacyGeofeedRoot(env),
  );
}
