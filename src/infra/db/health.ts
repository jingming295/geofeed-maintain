import type { PoolClient } from "pg";
// Bundled at build time: the standalone build has no `drizzle/` folder, so the
// journal this build was built with travels inside it rather than being read
// from disk.
import journal from "../../../drizzle/meta/_journal.json";

type Queryable = Pick<PoolClient, "query">;

/**
 * The newest migration this build was built with, as the journal's `when`
 * (`folderMillis`). `migrateConnection` writes the same number into
 * `__drizzle_migrations.created_at`, so the two compare directly.
 */
export const buildNewestMigration: number =
  journal.entries[journal.entries.length - 1].when;

export type SchemaStatus = "current" | "behind";

/**
 * Whether the database's applied migrations are at least as new as `expected`.
 * A newer schema is current too: a rollback runs the previous build on it, and
 * every migration keeps the previous build working. A journal table that is
 * missing (never migrated) or empty is behind; any other failure — the server
 * is down, the query timed out — propagates for the caller to report as down.
 *
 * The table is named without a schema so it resolves through `search_path`:
 * `public` in production, a scratch schema in the tests.
 */
export async function schemaStatus(
  client: Queryable,
  expected: number = buildNewestMigration,
): Promise<SchemaStatus> {
  let newest: string | number | null;
  try {
    const result = await client.query<{ newest: string | number | null }>(
      'SELECT max(created_at) AS newest FROM "__drizzle_migrations"',
    );
    newest = result.rows[0]?.newest ?? null;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "42P01") return "behind";
    throw error;
  }
  if (newest === null) return "behind";
  return Number(newest) >= expected ? "current" : "behind";
}

export type HealthBody =
  | { ok: true; db: "up"; schema: "current"; uptime: number }
  | { ok: false; db: "up"; schema: "behind"; uptime: number }
  | { ok: false; db: "down"; uptime: number }
  | { ok: false; config: "invalid"; uptime: number };

/** What `/api/health` answers, and what it logs when it isn't up. */
export type HealthReport =
  | { status: 200; body: HealthBody; event?: undefined }
  | { status: 503; body: HealthBody; event: "config_invalid" }
  | { status: 503; body: HealthBody; event: "schema_behind" }
  | { status: 503; body: HealthBody; event: "db_check_failed"; error: unknown };

/**
 * The route's answer for one probe, kept free of the Next runtime so the
 * mapping is testable.
 *
 * `config` runs first and throws when the server config is invalid (a missing
 * or short `SESSION_SECRET`): that is `config: "invalid"`, and the probe is
 * not run. `register()` throws on the same config, and Next 16 then answers
 * 500 before this route runs; this check keeps the deploy gate closed should
 * Next ever let the request through instead. Its error text is dropped:
 * neither the body nor the event carries it.
 *
 * Anything the probe throws — including the pool failing to come up on bad
 * database config — is `db: "down"`; the error is handed back only for the
 * caller's scrubbed log line, never put in the body. `uptime` is read after
 * the probe settles.
 */
export async function healthReport(
  probe: () => Promise<SchemaStatus>,
  uptime: () => number,
  config: () => void,
): Promise<HealthReport> {
  try {
    config();
  } catch {
    return {
      status: 503,
      body: { ok: false, config: "invalid", uptime: uptime() },
      event: "config_invalid",
    };
  }
  let schema: SchemaStatus;
  try {
    schema = await probe();
  } catch (error) {
    return {
      status: 503,
      body: { ok: false, db: "down", uptime: uptime() },
      event: "db_check_failed",
      error,
    };
  }
  if (schema === "behind")
    return {
      status: 503,
      body: { ok: false, db: "up", schema, uptime: uptime() },
      event: "schema_behind",
    };
  return { status: 200, body: { ok: true, db: "up", schema, uptime: uptime() } };
}
