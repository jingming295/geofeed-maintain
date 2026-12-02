export class PostgresConfigError extends Error {}

export type PostgresConfig = {
  connectionString: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: false | { rejectUnauthorized: true };
  /** In-process test schema only; never read from the environment. */
  searchPath: string | null;
};

/**
 * Explicit environment only: never load Next/.env or fall back to libpq defaults.
 * `searchPath` is an in-process test hook: it is not parsed from the URL and an
 * environment variable of the same shape cannot reach it.
 */
export function readPostgresConfig(
  env: Record<string, string | undefined> = process.env,
  purpose: "migration" | "test" = "migration",
  options: { searchPath?: string } = {},
): PostgresConfig {
  const searchPath = options.searchPath;
  if (searchPath !== undefined && !/^[a-z][a-z0-9_]{0,62}$/.test(searchPath))
    throw new PostgresConfigError(
      "The test search path is not a valid schema.",
    );
  const key = purpose === "test" ? "PG_TEST_DATABASE_URL" : "PG_DATABASE_URL";
  const value = env[key];
  if (!value)
    throw new PostgresConfigError(
      `${key} is required; set it explicitly before running this command.`,
    );
  let url: URL;
  try {
    url = new URL(value);
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);
  } catch {
    throw new PostgresConfigError(
      `${key} must be a valid PostgreSQL URL (credentials must be URL-encoded).`,
    );
  }
  // Disallow query overrides (host/database/options/SSL files) that could bypass
  // the dedicated-test database guard or change the configured search_path.
  const supported = new Set(["sslmode"]);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !/^\/[^/]+$/.test(url.pathname) ||
    url.hash ||
    [...url.searchParams.keys()].some((name) => !supported.has(name)) ||
    url.searchParams.getAll("sslmode").length > 1 ||
    (url.port !== "" && (Number(url.port) < 1 || Number(url.port) > 65535)) ||
    (url.searchParams.has("sslmode") &&
      !["disable", "verify-full"].includes(url.searchParams.get("sslmode")!))
  ) {
    throw new PostgresConfigError(
      `${key} needs a PostgreSQL host, user and database; only sslmode=disable or verify-full is supported as a query parameter.`,
    );
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (purpose === "test" && !/^geofeed_test_[a-z0-9_]+$/.test(database)) {
    throw new PostgresConfigError(
      "PG_TEST_DATABASE_URL must name a dedicated geofeed_test_* database (lowercase letters, digits, underscores). No writes were attempted.",
    );
  }
  return {
    connectionString: value,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    ssl:
      url.searchParams.get("sslmode") === "verify-full"
        ? { rejectUnauthorized: true }
        : false,
    searchPath: searchPath ?? null,
  };
}

/** Never expose driver messages, SQL, URLs, usernames or server error details. */
export function postgresErrorMessage(error: unknown): string {
  if (error instanceof PostgresConfigError) return error.message;
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  const known: Record<string, string> = {
    ECONNREFUSED:
      "PostgreSQL refused the connection; check the server and port.",
    ENOTFOUND:
      "PostgreSQL host could not be resolved; check the host configuration.",
    ETIMEDOUT: "PostgreSQL connection timed out; check reachability.",
    "28P01":
      "PostgreSQL authentication failed; check the configured credentials.",
    "3D000":
      "PostgreSQL database does not exist; create the intended database first.",
    "42501":
      "PostgreSQL permission denied; check the migration role's privileges.",
    "42P01":
      "Required tables are missing; run npm run pg:migrate before this command.",
    "55P03":
      "PostgreSQL lock timeout; another migration may be running. Retry when it finishes.",
  };
  return (
    known[code] ??
    "PostgreSQL operation failed; check connectivity, permissions and reviewed migrations. Connection details were suppressed."
  );
}
