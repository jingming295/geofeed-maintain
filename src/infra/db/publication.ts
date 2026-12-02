import type { Pool } from "pg";
import type {
  LegacyFeedAddress,
  PublishedFeed,
} from "../../modules/publication/domain/feed";
import type { PublicationStore } from "../../modules/publication/ports/store";
import { recordAuthority } from "./feed-access";

// Every visibility predicate is in the WHERE clause on purpose: one statement,
// so a later reader cannot apply three of the four and forget the fourth. A
// missing row is the only signal the caller gets, and it covers an unknown
// public id and every kind of takedown alike (AD-8). An empty artefact is not a
// publication either, so the size must be positive before a record is servable.
// The record-level half of the gate is `recordAuthority`, shared with the
// enqueue, the publish finish and the restore so no path can honour a takedown
// and another ignore it.
const currentFeed = `
  SELECT v.id, v.content_sha256, v.byte_size, v.line_count
    FROM user_asns a
    JOIN users u ON u.id = a.user_id
    JOIN feed_pointers p ON p.user_asn_id = a.id
    JOIN feed_versions v ON v.id = p.version_id AND v.user_asn_id = a.id
   WHERE a.public_id = $1
     AND ${recordAuthority}
     AND v.state = 'successful'
     AND v.byte_size > 0`;

type Row = {
  id: string;
  content_sha256: string;
  byte_size: number;
  line_count: number;
};

// The legacy digit address names an AS number, not an owner, so it cannot use
// `currentFeed`'s public-id lookup. Four questions answer it, in one statement
// so they cannot disagree:
//
//  - `retired`: an owner hard-deleted the last record of this number. The answer
//    is the legacy reader's own 404, permanently — before the alias and before
//    `known`. Re-adding the number later changes nothing here: it
//    gets a new `f_` address and the digit address stays dark.
//  - `aliased`: a migrated feed claims this number (FR22). From then on only the
//    aliased record may answer, so `feed` resolves that record's current
//    servable version through exactly the conditions of `currentFeed` — a
//    deleted, disabled or blocked record yields no row, and a same-number record
//    another account added later is never consulted.
//  - `known`: no alias, but PostgreSQL manages the number. Deliberately ignores
//    `deleted_at` — a soft-deleted record means the number is managed.
//  - `visible`: no alias, and at least one record of the number still passes
//    `recordAuthority`.
//
// `known` and `visible` only tell the unaliased answers apart (`unknown`,
// `file`, `hidden`); since 2026-11-21 the reader answers all three with its 404
// and never reads the old file tree.
const legacyAddress = `
  SELECT
    EXISTS (SELECT 1 FROM retired_as_numbers r WHERE r.as_number = $1) AS retired,
    EXISTS (SELECT 1 FROM legacy_feed_aliases g WHERE g.as_number = $1) AS aliased,
    EXISTS (SELECT 1 FROM user_asns a WHERE a.as_number = $1) AS known,
    EXISTS (
      SELECT 1
        FROM user_asns a
        JOIN users u ON u.id = a.user_id
       WHERE a.as_number = $1
         AND ${recordAuthority}
    ) AS visible,
    feed.id, feed.content_sha256, feed.byte_size, feed.line_count
    FROM (SELECT 1) AS one
    LEFT JOIN LATERAL (
      SELECT v.id, v.content_sha256, v.byte_size, v.line_count
        FROM legacy_feed_aliases g
        JOIN user_asns a ON a.id = g.user_asn_id
        JOIN users u ON u.id = a.user_id
        JOIN feed_pointers p ON p.user_asn_id = a.id
        JOIN feed_versions v ON v.id = p.version_id AND v.user_asn_id = a.id
       WHERE g.as_number = $1
         AND ${recordAuthority}
         AND v.state = 'successful'
         AND v.byte_size > 0
    ) AS feed ON true`;

type LegacyRow = {
  retired: boolean;
  aliased: boolean;
  known: boolean;
  visible: boolean;
  id: string | null;
  content_sha256: string | null;
  byte_size: number | null;
  line_count: number | null;
};

function record(row: Row): PublishedFeed {
  return {
    versionId: row.id,
    contentSha256: row.content_sha256,
    byteSize: Number(row.byte_size),
    lineCount: Number(row.line_count),
  };
}

/**
 * Session-free publication read. It takes the pool directly because the public
 * feed has no actor to authorize: the reader is anonymous, and the only
 * authority is whether the rows still allow the feed to be visible.
 */
export class PostgresPublication implements PublicationStore {
  constructor(private readonly pool: Pool) {}

  async currentFeed(publicId: string): Promise<PublishedFeed | null> {
    const result = await this.pool.query<Row>(currentFeed, [publicId]);
    const row = result.rows[0];
    return row ? record(row) : null;
  }

  async legacyAddress(asNumber: number): Promise<LegacyFeedAddress> {
    const result = await this.pool.query<LegacyRow>(legacyAddress, [asNumber]);
    const row = result.rows[0];
    // A statement with scalar subqueries always returns one row; the guard keeps
    // an unexpected empty result fail-closed rather than a TypeError.
    if (!row) return { kind: "hidden" };
    // A retired number answers the legacy 404 whatever else is true of it: a
    // re-added record, an old alias, or nothing at all. The file is never read.
    if (row.retired) return { kind: "hidden" };
    if (row.aliased)
      return row.id === null
        ? // The alias names a record that is taken down or has nothing servable:
          // the legacy reader's own 404, never the file and never a sibling's.
          { kind: "hidden" }
        : {
            kind: "version",
            versionId: row.id,
            byteSize: Number(row.byte_size),
          };
    if (!row.known) return { kind: "unknown" };
    return row.visible ? { kind: "file" } : { kind: "hidden" };
  }
}
