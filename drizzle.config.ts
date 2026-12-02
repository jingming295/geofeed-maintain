import { defineConfig } from "drizzle-kit";

// Offline generation only. Migrations use the explicit, serialized CLI runner.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/infra/db/schema.ts",
  out: "./drizzle",
  strict: true,
});
