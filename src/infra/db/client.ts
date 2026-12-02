import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import type { PostgresConfig } from "./config";
import * as schema from "./schema";

/** No connection at import time. Callers own and must end the pool. */
export function createPostgresPool(
  config: PostgresConfig,
  { max = 4 }: { max?: number } = {},
): Pool {
  const pool = new Pool({
    host: config.host,
    port: config.port,
    user: config.user,
    database: config.database,
    // A callback is truthy even for an empty password, preventing PGPASSWORD
    // and .pgpass fallback in pg's connection parameter handling.
    password: () => config.password,
    ssl: config.ssl,
    sslnegotiation: "postgres",
    application_name: "geofeed",
    client_encoding: "UTF8",
    max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    lock_timeout: 10_000,
    idle_in_transaction_session_timeout: 30_000,
    // `searchPath` is set only by in-process test callers; the identifier is
    // validated in readPostgresConfig and cannot come from an environment value.
    options: config.searchPath
      ? `-c timezone=UTC -c search_path=${config.searchPath}`
      : "-c timezone=UTC",
  });
  // Keep a handler for the full client lifetime, including while checked out.
  // Active queries still reject on transport errors; callers handle/report them.
  pool.on("connect", (client) => client.on("error", () => {}));
  // pg removes a failed idle client; don't let an unhandled event print secrets.
  pool.on("error", () => {});
  return pool;
}

export function createPostgresDatabase(client: Pool | PoolClient) {
  return drizzle(client, { schema });
}
