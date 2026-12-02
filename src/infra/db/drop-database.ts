/*
 * Dropping a database this process created: a test's owned database, or the
 * backup drill's scratch copy. `WITH (FORCE)` ends the creator's own leftover
 * connections, but PostgreSQL refuses it outright (42501 from
 * `TerminateOtherDBBackends`, "permission denied to terminate process") while an
 * autovacuum worker is on the database: the worker belongs to the superuser, and
 * a freshly migrated database often has one. A plain `DROP DATABASE` cancels
 * autovacuum itself but fails (55006) while any other session is still
 * connected. So the drop alternates the two until a deadline (10 s by default;
 * one attempt can itself block about 5 s on the server) and throws any other
 * error at once, including a 42501 that is not that refusal ("must be owner").
 */

type Queryable = { query(text: string): Promise<unknown> };

function retriable(error: unknown): boolean {
  const { code, routine } = (error ?? {}) as {
    code?: unknown;
    routine?: unknown;
  };
  return (
    code === "55006" ||
    (code === "42501" && routine === "TerminateOtherDBBackends")
  );
}

export async function dropDatabase(
  client: Queryable,
  name: string,
  {
    budgetMs = 10_000,
    delayMs = 250,
    now = () => Date.now(),
    sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    budgetMs?: number;
    delayMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const quoted = `"${name.replaceAll('"', '""')}"`;
  const deadline = now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(
        attempt % 2 === 1
          ? `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`
          : `DROP DATABASE IF EXISTS ${quoted}`,
      );
      return;
    } catch (error) {
      if (!retriable(error) || now() + delayMs >= deadline) throw error;
      await sleep(delayMs);
    }
  }
}
