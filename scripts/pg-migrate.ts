import { readPostgresConfig } from "../src/infra/db/config";
import {
  migrationErrorMessage,
  runPostgresMigrations,
} from "../src/infra/db/migrate";

async function main() {
  try {
    await runPostgresMigrations(readPostgresConfig());
    console.log("PostgreSQL migrations applied successfully.");
  } catch (error) {
    console.error(migrationErrorMessage(error));
    process.exitCode = 1;
  }
}

void main();
