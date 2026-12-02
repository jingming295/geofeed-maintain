import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PostgresConfig } from "../db/config";

// The PostgreSQL client tools, invoked the way the rest of this codebase invokes
// an external program: no shell, no credentials on the command line, and a
// failure message that never repeats their stderr (it can name the host, the role
// or the database). The connection comes from `PG*` variables built from the same
// parsed config the pool uses, so a URL is never visible in `ps`.

const exec = promisify(execFile);

export class PostgresToolError extends Error {
  constructor(
    readonly tool: string,
    readonly reason: "missing" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "PostgresToolError";
  }
}

/**
 * The environment the client tools read. Names that would redirect the
 * connection elsewhere are dropped rather than inherited: one stray `PGSERVICE`
 * or `PGOPTIONS` must not decide which database a backup reads, and `PGHOSTADDR`
 * in particular outranks `PGHOST` in libpq, so a leftover value would send
 * `pg_dump`/`pg_restore` to a different server than the parsed config names. The
 * SSL file inputs (`PGSSLROOTCERT`, `PGSSLCERT`, `PGSSLKEY`, …) stay: a
 * `verify-full` connection legitimately reads them.
 */
export function toolEnvironment(config: PostgresConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
    "PGPASSFILE",
    "PGTARGETSESSIONATTRS",
    "PGREQUIRESSL",
    "PGHOSTADDR",
  ])
    delete env[name];
  return {
    ...env,
    PGHOST: config.host,
    PGPORT: String(config.port),
    PGUSER: config.user,
    PGPASSWORD: config.password,
    PGDATABASE: config.database,
    PGSSLMODE: config.ssl ? "verify-full" : "disable",
    PGCONNECT_TIMEOUT: "15",
    PGTZ: "UTC",
  };
}

/**
 * Runs `pg_dump`/`pg_restore` with no password prompt: a tool that would wait
 * for input fails instead of wedging a cron job behind an invisible question.
 */
export async function runPostgresTool(
  tool: "pg_dump" | "pg_restore",
  args: string[],
  env: NodeJS.ProcessEnv,
  failureMessage: string,
): Promise<void> {
  try {
    await exec(tool, [...args, "--no-password"], {
      env,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT")
      throw new PostgresToolError(
        tool,
        "missing",
        `${tool} was not found on PATH; install the PostgreSQL client tools that match the server's major version.`,
      );
    throw new PostgresToolError(tool, "failed", failureMessage);
  }
}
