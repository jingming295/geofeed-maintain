import {
  postgresErrorMessage,
  readPostgresConfig,
} from "../src/infra/db/config";
import { createPostgresPool } from "../src/infra/db/client";
import {
  DictionaryAlreadySyncedError,
  seedLocations,
} from "../src/infra/db/location-seed";

// Idempotent public dictionary seed for an explicitly configured database. The
// command loads no .env file, exactly like pg:migrate.
async function main() {
  const pool = createPostgresPool(readPostgresConfig());
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE",
      );
      const counts = await seedLocations(client);
      await client.query("COMMIT");
      console.log(
        `Location seed applied: ${counts.countries} countries and ${counts.subdivisions} subdivisions inserted; existing rows untouched.`,
      );
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // PostgreSQL rolls back when the connection closes; keep the cause.
      }
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof DictionaryAlreadySyncedError
      ? error.message
      : postgresErrorMessage(error),
  );
  process.exitCode = 1;
});
