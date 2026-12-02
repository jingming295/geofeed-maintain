import { readMigrationFiles } from "drizzle-orm/migrator";
import { resolve } from "node:path";
import type { PoolClient } from "pg";
import { createPostgresPool } from "./client";
import { postgresErrorMessage, type PostgresConfig } from "./config";

export const migrationsFolder = resolve(process.cwd(), "drizzle");

export function quoteSchema(schema: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema))
    throw new Error("Invalid migration schema identifier");
  return `"${schema}"`;
}

/** A reserved connection keeps the transaction, lock, search_path and journal together. */
export async function migrateConnection(
  client: PoolClient,
  schema = "public",
  folder = migrationsFolder,
): Promise<void> {
  const target = quoteSchema(schema);
  const migrations = readMigrationFiles({ migrationsFolder: folder });
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query(
      "SELECT pg_advisory_xact_lock(194734, hashtext(current_database() || ':' || $1))",
      [schema],
    );
    await client.query(`SET LOCAL search_path TO ${target}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${target}."__drizzle_migrations" (
      id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE
    )`);
    const applied = await client.query<{ hash: string; created_at: string }>(
      `SELECT hash, created_at FROM ${target}."__drizzle_migrations" ORDER BY created_at`,
    );
    if (applied.rows.length > migrations.length)
      throw new Error("Database migration history is ahead of this checkout");
    for (const [i, migration] of migrations.entries()) {
      const previous = applied.rows[i];
      if (previous) {
        if (
          previous.hash !== migration.hash ||
          Number(previous.created_at) !== migration.folderMillis
        ) {
          throw new Error(
            "Applied migration differs from the reviewed migration history",
          );
        }
        continue;
      }
      for (const statement of migration.sql) {
        // Kit emits public-qualified FK targets. Relocate those identifiers only
        // for isolated test schemas; production executes the generated SQL as-is.
        await client.query(
          schema === "public"
            ? statement
            : statement.replaceAll('"public".', `${target}.`),
        );
      }
      await client.query(
        `INSERT INTO ${target}."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)`,
        [migration.hash, migration.folderMillis],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    // A dead connection cannot roll back; preserve the original migration error.
    try {
      await client.query("ROLLBACK");
    } catch {
      // PostgreSQL rolls back the transaction when the connection closes.
    }
    throw error;
  }
}

/**
 * How each reviewed refusal's sentence starts. A migration that refuses to run
 * raises its own sentence (`RAISE EXCEPTION`, SQLSTATE P0001), such as 0024's
 * count of duplicate cities and zipcodes. A future migration that refuses adds
 * its own prefix here, once its sentence is reviewed to carry only counts and
 * instructions, never row data.
 */
export const migrationRefusalPrefixes: readonly string[] = [
  "Duplicate locations: ",
];

/**
 * What `npm run pg:migrate` prints for a failure. A P0001 whose sentence starts
 * with a reviewed refusal prefix is ours and carries no connection detail or
 * row data, so it is printed. Any other P0001 (a `RAISE` that interpolates a
 * value, a function body's own exception) and every other failure keep the
 * sanitized wording, so nothing unreviewed reaches the deploy log.
 */
export function migrationErrorMessage(error: unknown): string {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "P0001" &&
    migrationRefusalPrefixes.some((prefix) => error.message.startsWith(prefix))
  )
    return `Migration refused: ${error.message}`;
  return postgresErrorMessage(error);
}

export async function runPostgresMigrations(
  config: PostgresConfig,
): Promise<void> {
  const pool = createPostgresPool(config);
  try {
    const client = await pool.connect();
    try {
      await migrateConnection(client);
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}
