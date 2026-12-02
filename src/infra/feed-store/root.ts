// Both feed trees are derived from `DATA_DIR` and must be derived by the same
// code. The worker writes a version file into the immutable root and the public
// read path reads it back out of the same root; the two used to compute it
// separately, and nothing but luck kept them equal — a drift on either side makes
// every published link answer 503 while the worker happily writes elsewhere.
//
// This module has no `server-only` marker on purpose: `scripts/feed-worker.ts`
// cannot import `@/server/config`, so the rule lives here and both sides call it.

const defaultDataDir = "./data";

/** `<DATA_DIR>` with trailing slashes removed; `./data` when it is unset. */
export function dataDirectory(
  env: Record<string, string | undefined> = process.env,
): string {
  return (env.DATA_DIR ?? defaultDataDir).replace(/\/+$/, "");
}

/**
 * Immutable published versions: `FEED_STORAGE_DIR` when set, else
 * `<DATA_DIR>/feeds`. An empty or whitespace value means "unset".
 */
export function feedStorageRoot(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.FEED_STORAGE_DIR?.trim() || `${dataDirectory(env)}/feeds`;
}

/**
 * `<DATA_DIR>/geofeed`: the SQLite-era tree. The app no longer serves it
 * (retired 2026-11-21); the migration tooling and the cutover check still read
 * it. Separate from the immutable root so nothing written there touches it.
 */
export function legacyGeofeedRoot(
  env: Record<string, string | undefined> = process.env,
): string {
  return `${dataDirectory(env)}/geofeed`;
}
